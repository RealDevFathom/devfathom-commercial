import { afterEach, expect, it, vi } from 'vitest';
import { assistantSystemPrompt } from './prompt';

afterEach(() => vi.useRealTimers());
it.each(['2026-11-02T19:00:00Z', '2026-11-02T23:59:59Z', '2026-11-03T00:00:00Z'])(
  'resolves today in PKT across the UTC date boundary: %s',
  (instant) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    expect(assistantSystemPrompt({ vertical: 'PHARMACY', timeZone: 'Asia/Karachi' })).toContain(
      'Today is 2026-11-03 in Asia/Karachi (PKT)'
    );
  }
);

it('resolves today in the workspace zone, not a fixed Pakistan clock (DEV-902)', () => {
  vi.useFakeTimers();
  // 00:30 on 3 Nov in Karachi, but still 2 Nov in Chicago.
  vi.setSystemTime(new Date('2026-11-02T19:30:00Z'));
  const chicago = assistantSystemPrompt({ vertical: 'PHARMACY', timeZone: 'America/Chicago' });
  expect(chicago).toContain('Today is 2026-11-02 in America/Chicago.');
  expect(chicago).not.toContain('Asia/Karachi');
  expect(chicago).not.toContain('PKT');
  // A missing or unusable zone falls back to UTC, as every other workspace screen does.
  expect(assistantSystemPrompt({ vertical: 'PHARMACY', timeZone: 'PKT' })).toContain(
    'Today is 2026-11-02 in UTC.'
  );
});

it('detects Urdu script and instructs an Urdu reply for every tool', async () => {
  const { detectReplyLocale } = await import('./prompt');
  expect(detectReplyLocale('اس مہینے کی فروخت کتنی ہے؟')).toBe('ur');
  expect(detectReplyLocale('is mahine ki sales kitni hai')).toBe('en');
  expect(detectReplyLocale('Show invoices')).toBe('en');
  expect(detectReplyLocale('')).toBe('en');
  const ur = assistantSystemPrompt({ vertical: 'PHARMACY' }, ['createInvoice'], 'ur');
  expect(ur).toContain('Urdu (Nastaliq script');
  expect(ur).toContain('finance, work-pack, marketing and insight');
  expect(assistantSystemPrompt({ vertical: 'PHARMACY' }, [])).not.toContain('Nastaliq');
});

it('defaults the reply language to the workspace locale, normalised, with an explicit-language escape', async () => {
  const { resolveReplyLocale, normalizeStoredLocale } = await import('./prompt');
  expect(normalizeStoredLocale('ur-PK')).toBe('ur');
  expect(normalizeStoredLocale('UR')).toBe('ur');
  expect(normalizeStoredLocale('en-PK')).toBe('en');
  expect(normalizeStoredLocale(null)).toBe('en');
  expect(resolveReplyLocale('فروخت کتنی ہے؟ Reply in English', 'ur-PK').locale).toBe('en');
  expect(resolveReplyLocale('Show invoices in Urdu', 'en').locale).toBe('ur');
  expect(resolveReplyLocale('اردو میں بتائیں', 'en').locale).toBe('ur');
  expect(resolveReplyLocale('Show invoices', 'ur-PK')).toEqual({
    locale: 'ur',
    workspaceDefault: true,
  });
  expect(resolveReplyLocale('اس مہینے کی فروخت', 'en')).toEqual({
    locale: 'ur',
    workspaceDefault: false,
  });
  expect(resolveReplyLocale('Show invoices', 'en')).toEqual({
    locale: 'en',
    workspaceDefault: false,
  });
  const prompt = assistantSystemPrompt({ vertical: 'PHARMACY' }, [], 'ur', true);
  expect(prompt).toContain('workspace’s language is Urdu');
  expect(prompt).toContain('explicitly asks for another language');
});

it('uses Latin script for explicit Roman Urdu requests even in an Urdu workspace', async () => {
  const { resolveReplyLocale } = await import('./prompt');
  for (const text of [
    'Finch pharmacy mein 2026-11-02 ko kitni lost demand darj hui? Roman Urdu mein batayein.',
    'اس مہینے کی فروخت کتنی ہے؟ Reply in Roman Urdu.',
    'Roman Urdu main jawab dein.',
    'Roman Urdu only.',
    'ROMAN URDU please.',
    'آج کی فروخت Roman Urdu میں بتائیں۔',
    'فروخت رومن اردو میں بتائیں۔',
  ]) {
    for (const workspace of ['en', 'ur-PK']) {
      expect(resolveReplyLocale(text, workspace), text).toEqual({
        locale: 'en',
        workspaceDefault: false,
      });
    }
  }
});

it('keeps the workspace language or explicit Urdu request when Roman Urdu is the topic', async () => {
  const { resolveReplyLocale } = await import('./prompt');
  expect(resolveReplyLocale('What is Roman Urdu?', 'ur-PK')).toEqual({
    locale: 'ur',
    workspaceDefault: true,
  });
  for (const text of [
    'Explain Roman Urdu in Urdu.',
    'Urdu mein batayein.',
    'Urdu main jawab dein.',
  ]) {
    expect(resolveReplyLocale(text, 'en')).toEqual({ locale: 'ur', workspaceDefault: false });
  }
});
