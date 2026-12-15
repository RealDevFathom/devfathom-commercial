/**
 * The fixed `error` strings POST /api/assistant sends when it refuses a request. The panel
 * matches on these (and the status) to say why in plain words; it never shows a response body.
 */
export const ASK_FATHOM_DISABLED_ERROR = 'Ask Fathom chat is disabled for your company.';
export const ASK_FATHOM_DEMO_ERROR = 'Not available in demo.';
export const ASK_FATHOM_NOT_CONFIGURED_ERROR = "Ask Fathom isn't set up yet, contact support.";
export const ASK_FATHOM_RATE_LIMITED_ERROR = 'Too many assistant requests.';
