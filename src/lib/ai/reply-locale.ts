export type AssistantReplyLocale = 'en' | 'ur';

const URDU_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;

/** Urdu when the user's own text is mostly Arabic-script; English otherwise. */
export function detectReplyLocale(text: string | null | undefined): AssistantReplyLocale {
  const letters = (text ?? '').replace(/[^\p{L}]/gu, '');
  if (!letters) return 'en';
  const urdu = letters.match(URDU_SCRIPT)?.length ?? 0;
  return urdu / letters.length >= 0.3 ? 'ur' : 'en';
}

/** Language subtag of a stored locale: `ur-PK` and `UR` are Urdu, anything else English. */
export function normalizeStoredLocale(locale: string | null | undefined): AssistantReplyLocale {
  return locale?.trim().toLowerCase().split(/[-_]/)[0] === 'ur' ? 'ur' : 'en';
}

/**
 * Explicit English/Urdu requests win over script and then the stored default.
 * A Latin-script message can also be Roman Urdu.
 */
export function resolveReplyLocale(
  latestUserText: string | null | undefined,
  storedLocale: string | null | undefined
): { locale: AssistantReplyLocale; workspaceDefault: boolean } {
  const text = latestUserText?.trim() ?? '';
  if (/\b(?:in english|english (?:please|only))\b|انگریزی میں|انگلش میں/iu.test(text))
    return { locale: 'en', workspaceDefault: false };
  // The Latin mode covers Roman Urdu. Match a language instruction before
  // the shorter "Urdu mein" rule, leaving bare mentions to the usual fallback.
  if (
    /\b(?:in\s+roman\s+urdu|roman\s+urdu\s+(?:please|only|mein|main))\b/iu.test(text) ||
    /(?:\broman\s+urdu|رومن\s+اردو)\s+میں/iu.test(text)
  )
    return { locale: 'en', workspaceDefault: false };
  if (/\b(?:in urdu|urdu (?:please|only|mein|main))\b|اردو میں/iu.test(text))
    return { locale: 'ur', workspaceDefault: false };
  if (detectReplyLocale(latestUserText) === 'ur') return { locale: 'ur', workspaceDefault: false };
  return normalizeStoredLocale(storedLocale) === 'ur'
    ? { locale: 'ur', workspaceDefault: true }
    : { locale: 'en', workspaceDefault: false };
}

/** A script check, not a translation service. Keep the original block intact for
 * the safety and evidence checks. Links, identifiers, dates and currency codes
 * must not turn short Urdu answers into English or vice versa. */
export function matchesReplyLocale(text: string, locale: AssistantReplyLocale) {
  const prose = text
    .replace(/(?:https?:\/\/|(?:^|[\s(])\/)[^\s)]*/giu, ' ')
    .replace(/\b(?:PKR|USD|GBP|EUR|AED|SAR|Rs|AM|PM|PKT|UTC)\b/giu, ' ')
    .replace(/\b[A-Za-z]+[-_]\w*[\d_]\w*\b/gu, ' ');
  if (!/\p{L}/u.test(prose)) return true;
  if (locale === 'ur') return detectReplyLocale(prose) === 'ur';
  return /\p{Script=Latin}/u.test(prose) && detectReplyLocale(prose) === 'en';
}
