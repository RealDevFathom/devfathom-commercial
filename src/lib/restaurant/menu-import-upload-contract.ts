/** Shared by the browser, the multipart route, and the menu ingestion boundary. */
export const MENU_IMPORT_UPLOAD_URL = '/api/restaurant/menu-import/upload';
export const MENU_IMPORT_MAX_MB = 25;
export const MAX_UPLOAD_BYTES = MENU_IMPORT_MAX_MB * 1024 * 1024;
export const MENU_IMPORT_SIZE_MESSAGE = `The maximum upload size is ${MENU_IMPORT_MAX_MB} MB.`;
