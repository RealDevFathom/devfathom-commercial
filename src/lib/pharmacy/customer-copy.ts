/** Shared checks for generic customer-facing drafts and reviewed marketing templates. */
function plainText(value: string) {
  return value
    .normalize('NFKC')
    .replace(/[\p{Cf}*_`~]/gu, '')
    .replace(/\s+/gu, ' ');
}

export function hasUnfilledPlaceholder(value: string) {
  return /[{}[\]]|<[^>\n]+>/u.test(value.normalize('NFKC'));
}

const PRICE =
  /\p{Sc}\s*\p{N}|\b(?:rs\.?|pkr|usd)\s*\p{N}|\p{N}\s*(?:\p{Sc}|rupees?\b|rupay\b|dollars?\b|rs\b|pkr\b|usd\b|روپے|روپیہ)/iu;
const DISCOUNT =
  /[%٪]|\b(?:percent(?:age)?|per cent|discounts?|cash ?back|bogo|half[- ]price|free|buy (?:one|\d+) get|\d+ off)\b|فیصد|رعایت|ڈسکاؤنٹ|مفت/iu;
const COMPENSATION =
  /\b(?:refund\w*|reimburs\w*|compensat\w*|money back|store credit|repay you|pay you back|return(?:ing|ed)? (?:(?:the|your|full|entire) )*(?:payment|money|amount|every penny))\b|رقم واپس/iu;

/** Neither a generic campaign nor a public reply has a verified price or discount. */
export function hasUnsupportedOffer(value: string) {
  const text = plainText(value);
  return (
    PRICE.test(text) ||
    COMPENSATION.test(text) ||
    DISCOUNT.test(text.replace(/\bfeel free to\b/gi, ''))
  );
}

const CLINICAL =
  /prescri|condition|allerg|medic|diagnos|patient|drug|pill|tablet|dose|treat|symptom|illness|diabet|asthma|cancer|hypertension|pregnan|\b(?:rx|health|disease|infection|pain|fever|blood pressure|hiv|hepatitis)\b|بیماری|مریض|صحت|ذیابیطس/iu;
const CUSTOMER_STATUS =
  /\b(?:customers?|clients?)\b(?! (?:service|support|care)\b)|\byour (?:order|purchase|records?|history|account|payment)\b|\byou (?:have |previously )?(?:shopped|purchased|bought|ordered|placed an order|made a purchase)\b|\bour records (?:confirm|show)\b/iu;

/** Public copy must not disclose customer relationships or health information. */
export function hasSensitiveClaim(value: string) {
  const text = plainText(value);
  return CLINICAL.test(text) || CUSTOMER_STATUS.test(text);
}
