/** Lots per page on the inventory screen. */
export const INVENTORY_LOT_PAGE_SIZE = 50;
/** No caller may ask the server for more than this many lots at once. */
export const INVENTORY_LOT_PAGE_MAX = 100;
/** Deepest page number accepted; bounds the offset a request can force. */
export const INVENTORY_LOT_MAX_PAGE = 10_000;

export const INVENTORY_LOT_STATUSES = [
  'all',
  'sellable',
  'expired',
  'quarantined',
  'damaged',
  'held',
  // Picker lookups: any lot holding available stock (expired or not), and any lot holding stock
  // that a write-off can take (available, quarantined or damaged).
  'available',
  'stocked',
] as const;
export type InventoryLotStatus = (typeof INVENTORY_LOT_STATUSES)[number];

export const INVENTORY_LOT_SORTS = ['expiry', 'medicine', 'received'] as const;
export type InventoryLotSort = (typeof INVENTORY_LOT_SORTS)[number];

export type InventoryLotPageInput = {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: InventoryLotStatus;
  sort?: InventoryLotSort;
  locationId?: string | null;
  medicineId?: string | null;
};
