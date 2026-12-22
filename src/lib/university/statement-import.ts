/** Bank identifiers stay strings, including leading zeros. An embedded newline is
 * invalid in every field, so physical line numbers also identify rejected rows. */
function cells(line: string, index: number) {
  const result: string[] = [];
  const token = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/gy;
  do {
    const match = token.exec(line);
    if (!match || result.length === 4) break;
    result.push(match[1] !== undefined ? match[1].replaceAll('""', '"') : match[2].trim());
    if (!match[3]) {
      if (result.length === 4) return result;
      break;
    }
  } while (token.lastIndex <= line.length);
  throw new Error(`Expected four CSV fields on line ${index}.`);
}

export function parseStatement(raw: string) {
  if (!raw || raw.length > 150_000) throw new Error('Supply up to 200 statement lines.');
  const content = raw.trim();
  let rows: unknown;
  if (content.startsWith('[')) {
    try {
      rows = JSON.parse(content);
    } catch {
      throw new Error('Invalid statement JSON. Use the statement CSV template or a JSON array.');
    }
  } else {
    const [header, ...lines] = content.split(/\r?\n/);
    if (cells(header, 1).join(',') !== 'transactionId,reference,amount,valueDate')
      throw new Error('Use the CSV header transactionId,reference,amount,valueDate.');
    rows = lines.map((line, i) => {
      const [transactionId, reference, amount, valueDate] = cells(line, i + 2);
      return { transactionId, reference, amount, valueDate };
    });
  }
  if (!Array.isArray(rows) || !rows.length || rows.length > 200)
    throw new Error('Import between 1 and 200 statement lines.');
  const transactions = new Set<string>();
  return rows.map((row, i) => {
    if (typeof row?.transactionId !== 'string')
      throw new Error(`Missing bank transaction reference on row ${i + 1}.`);
    const transaction = row.transactionId.trim();
    if (transactions.has(transaction))
      throw new Error(`Duplicate bank transaction reference on row ${i + 1}.`);
    transactions.add(transaction);
    return row as Record<string, unknown>;
  });
}
