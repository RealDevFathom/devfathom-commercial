import type {
  GROWTH_ACTIONS,
  GROWTH_HYPOTHESES,
  GROWTH_LIMITATIONS,
  GROWTH_METRICS,
} from './growth-recommendations';

// The model returns bounded references. Translations stay server-owned, including on old cards.
export const urduMetrics = {
  settled_sales_minor: [
    'واپسی کے بعد فروخت',
    'درج شدہ واپسی منہا کرنے کے بعد مکمل فروخت۔ تخمینے اور پیشگی رقوم شامل نہیں۔',
  ],
  posted_margin_minor: [
    'درج شدہ مارجن',
    'واپسی کے بعد خالص فروخت میں سے درج شدہ اصل لاگت منہا کی گئی ہے۔',
  ],
  receipt_count: [
    'شناخت شدہ گاہکوں کی رسیدیں',
    'مدت کے اختتام تک شناخت شدہ گاہکوں کی مکمل، نمبر والی رسیدیں۔ گمنام رسیدیں شامل نہیں۔',
  ],
  consent_eligible_retail_count: [
    'پیغامات کی اجازت دینے والے گاہک',
    'اس مدت میں خریداری کرنے والوں کی موجودہ اجازت شمار ہوئی ہے۔ فہرست بناتے وقت پھر تصدیق کریں۔',
  ],
  repeat_visit_count: [
    'دوبارہ آمد',
    'دوبارہ آنے والوں کی مجموعی تعداد۔ اشیا اور طبی تفصیلات شامل نہیں۔',
  ],
  meta_delivered_count: [
    'پہنچنے والے پیغامات',
    'صرف میٹا کی تصدیق شدہ حقیقی ترسیل۔ آزمائشی اور متضاد نتائج شامل نہیں۔',
  ],
  meta_attributed_sales_minor: [
    'پیغامات سے منسلک فروخت',
    'میٹا کے حقیقی پیغامات سے منسلک رسیدوں کی رقم۔ اضافی فروخت ثابت نہیں ہوتی۔',
  ],
  refunds_minor: ['واپس کی گئی رقم', 'مدت کے اختتام تک درج شدہ واپسی۔'],
  comps_minor: ['مفت اشیا', 'مکمل رسیدوں پر مفت دی گئی اشیا کی رقم۔'],
  discounts_minor: ['رعایت', 'مکمل رسیدوں پر دی گئی رعایت۔'],
  daypart_sales_minor: ['وقت کے لحاظ سے فروخت', 'دن کے مخصوص حصے کی مجموعی فروخت۔'],
  family_sales_minor: ['مینو کے لحاظ سے فروخت', 'مینو کے ایک گروپ کی مجموعی فروخت۔'],
  recipe_cost_coverage_count: [
    'معلوم لاگت والی رسیدیں',
    'ایسی رسیدیں جن کی ترکیب کی لاگت معلوم ہے۔',
  ],
  wastage_minor: ['ضائع شدہ اسٹاک', 'ضائع ہونے والے اسٹاک کی درج شدہ لاگت۔'],
  inventory_value_minor: ['اسٹاک کی مالیت', 'مدت کے اختتام پر اسٹاک کی درج شدہ مالیت۔'],
  loyalty_eligible_count: [
    'اہل وفادار گاہک',
    'اہل ارکان کی مجموعی تعداد۔ افراد کی شناخت ظاہر نہیں کی گئی۔',
  ],
  catering_quote_count: ['کیٹرنگ کے تخمینے', 'یہ تخمینے ہیں، مکمل فروخت نہیں۔'],
  catering_confirmed_count: ['تصدیق شدہ بکنگ', 'کیٹرنگ کی تصدیق شدہ بکنگ۔ مکمل فروخت نہیں۔'],
  catering_fulfilled_count: ['مکمل بکنگ', 'کیٹرنگ کی مکمل کی گئی بکنگ۔'],
  catering_headcount: ['مہمان', 'کیٹرنگ کے مہمانوں کی کل تعداد۔'],
  catering_capacity_count: ['گنجائش', 'دستیاب گنجائش کا اندازہ ہے۔ ضمانت نہیں۔'],
  catering_estimated_margin_minor: [
    'تخمینی مارجن',
    'کیٹرنگ کا تخمینی مارجن ہے۔ مالی ریکارڈ کا حتمی مارجن نہیں۔',
  ],
} satisfies Record<keyof typeof GROWTH_METRICS, [string, string]>;

export const urduActions = {
  RETAIL_REVIEW: 'عام مہم کا مسودہ جائزے کے لیے کھولیں۔ کسی وصول کنندہ کا انتخاب نہیں ہو گا۔',
  LOYALTY_REVIEW:
    'وفاداری پروگرام کا جائزہ لیں۔ اجازت اور اہلیت کی تصدیق نظام کرے گا۔ وصول کنندگان، پوائنٹس یا پیغامات نہیں بدلیں گے۔',
  INVENTORY_COST_REVIEW:
    'ضائع شدہ اسٹاک اور مالیت کا جائزہ لیں۔ اسٹاک یا قیمتیں خود بخود نہیں بدلیں گی۔',
  CATERING_REVIEW: 'کیٹرنگ کے تخمینے، مینو یا گنجائش کا جائزہ لیں۔ کوئی مالی تبدیلی نہیں ہو گی۔',
} satisfies Record<keyof typeof GROWTH_ACTIONS, string>;
export const urduHypotheses = {
  REVIEW_RETAIL: 'عام مہم کو آزمانے سے پہلے اس کا جائزہ لینا مفید ہو سکتا ہے۔',
  REVIEW_RETENTION: 'اجازت دینے والے گاہکوں کو دوبارہ بلانے کی تجویز کا جائزہ لیں۔',
  REVIEW_INVENTORY_COST: 'ضائع شدہ اسٹاک اور مالیت کا مزید جائزہ مفید ہو سکتا ہے۔',
  REVIEW_CATERING: 'کیٹرنگ کی طلب اور گنجائش کا مزید جائزہ مفید ہو سکتا ہے۔',
} satisfies Record<keyof typeof GROWTH_HYPOTHESES, string>;
export const urduLimitations = {
  OBSERVATIONAL: 'یہ صرف مشاہدہ ہے۔ مہم کی وجہ سے فروخت یا منافع میں اضافہ ثابت نہیں ہوتا۔',
  COST_UNKNOWN: 'پیغامات کی لاگت اور مہم کا خالص منافع معلوم نہیں۔',
  INCOMPLETE: 'ریکارڈ نامکمل ہے۔',
  ESTIMATED: 'بعض اعداد تخمینے ہیں، حتمی مالی نتائج نہیں۔',
} satisfies Record<keyof typeof GROWTH_LIMITATIONS, string>;
