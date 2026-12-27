import 'server-only';

import { execFile } from 'node:child_process';

import { parsePrintedExpiry, parsePrintedPrice, printedBatch } from './pack-label-ocr';

type StockLabel = {
  batch: string | null;
  expiry: string | null;
  price: string | null;
  gtin: string | null;
  serialPrinted: boolean;
};

// Split combined lines at field labels, including the manufacturing date and
// trade price that often sit immediately beside the expiry and MRP.
const batchLabel = /(?:batch|lot)(?:\s*(?:no|number))?|b\.?\s*no/i;
const expiryLabel = /exp(?:iry|ires|iration)?|use\s+(?:by|before)|best\s+before/i;
const priceLabel = /m\.?\s?r\.?\s?p|(?:(?:max(?:imum)?\.?)\s+)?retail\s+price/i;
const codeLabel = /(?:gti?n|ean)(?:-(?:8|12|13|14))?|bar\s*code|upc/i;
const serialLabel = /s(?:\s*[/.-])?\s*no?|serial(?:\s*(?:no|number))?/i;
const ignoredLabel = /mfgd?|mfd|manufactured|packed|t\.?\s?p|trade\s+price|cost|discount/i;
const labels = [batchLabel, expiryLabel, priceLabel, codeLabel, serialLabel, ignoredLabel]
  .map((pattern) => pattern.source)
  .join('|');
const field = new RegExp(`(?<![^\\s,])(?:${labels})(?=[\\s:.#]|$)|\\(\\d{2,4}\\)`, 'gi');

function sole(values: Set<string | null>) {
  return values.size === 1 ? [...values][0] : null;
}

function barcodeDigits(text: string) {
  const digits = text.replace(/\s/g, '');
  return /^(?:\d{8}|\d{12,14})$/.test(digits) ? digits : null;
}

function readFields(text: string): StockLabel {
  const batches = new Set<string | null>();
  const expiries = new Set<string | null>();
  const prices = new Set<string | null>();
  const codes = new Set<string | null>();
  const captions = new Set<string>();
  let serialPrinted = false;

  for (const line of text.split(/[\n|;]/)) {
    const markers = [...line.matchAll(field)];
    const caption = barcodeDigits(line);
    if (caption) captions.add(caption);
    for (const [index, marker] of markers.entries()) {
      const label = marker[0];
      const next = markers[index + 1]?.index;
      const segment = line.slice(marker.index, next).trim();
      const printed = next === undefined ? segment : segment.replace(/,$/, '').trimEnd();
      const value = printed.slice(label.length).replace(/^[\s:.#]+/, '');

      if (label === '(21)' || serialLabel.test(label)) {
        serialPrinted = true;
      } else if (label === '(01)' || codeLabel.test(label)) {
        codes.add(barcodeDigits(value));
      } else if (label === '(10)' || batchLabel.test(label)) {
        batches.add(printedBatch(value));
      } else if (expiryLabel.test(label)) {
        expiries.add(
          printed.length <= 60 && parsePrintedExpiry(printed).kind === 'read' ? printed : null
        );
      } else if (priceLabel.test(label)) {
        const prefix = line.slice(Math.max(0, marker.index - 32), marker.index).trim();
        if (/\b(?:old|new|previous|discount(?:ed)?)$/i.test(prefix)) {
          prices.add(null);
          continue;
        }
        prices.add(
          printed.length <= 80 && parsePrintedPrice(printed).kind === 'read' ? printed : null
        );
      }
    }
  }

  // A standalone row of digits can be a barcode caption, but also the next
  // line of a serial or patient identifier. Never use it in those contexts.
  if (!serialPrinted && !/\b(?:patient|phone|tel|cnic|mrn|id)\b/i.test(text)) {
    for (const caption of captions) codes.add(caption);
  }
  return {
    batch: sole(batches),
    expiry: sole(expiries),
    price: sole(prices),
    gtin: sole(codes),
    serialPrinted,
  };
}

let activeReaders = 0;

/** Input is the receiver's bounded, re-encoded JPEG. Keep photos and OCR text in memory only. */
export async function readStockLabel(content: Buffer): Promise<StockLabel> {
  if (activeReaders >= 2) throw new Error('The stock label reader is busy.');
  activeReaders++;
  try {
    const text = await new Promise<string>((resolve, reject) => {
      let inputFailed = false;
      const child = execFile(
        'tesseract',
        ['stdin', 'stdout', '-l', 'eng', '--psm', '6'],
        {
          env: { NODE_ENV: process.env.NODE_ENV, OMP_THREAD_LIMIT: '1' },
          timeout: 10_000,
          killSignal: 'SIGKILL',
          maxBuffer: 32 * 1024,
          encoding: 'utf8',
        },
        (error, stdout) => (error || inputFailed ? reject() : resolve(stdout))
      );
      // If the engine exits while the photo is still being written, wait
      // for the process callback before releasing the concurrency slot.
      child.stdin!.once('error', () => {
        inputFailed = true;
        child.kill('SIGKILL');
      });
      child.stdin!.end(content);
    });
    return readFields(text);
  } catch {
    // execFile errors may contain stderr. Never propagate diagnostics.
    throw new Error('Could not read the stock label.');
  } finally {
    activeReaders--;
  }
}
