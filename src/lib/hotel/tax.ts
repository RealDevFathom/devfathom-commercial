import { Prisma } from '@/generated/prisma/client';
import { calculateTaxAmount, TaxConfigurationError } from '@/lib/tax/calculator';

import {
  minorAmountSchema,
  validateHotelTaxProfile,
  type HotelTaxProfileInput,
} from './tax-profile';
export {
  HOTEL_TAX_PROVINCES,
  hotelTaxProfileSchema,
  publishedHotelTaxProfileSchema,
  validateHotelTaxProfile,
  type HotelTaxProfileInput,
} from './tax-profile';

function toMinor(amount: Prisma.Decimal): number {
  const minor = amount.times(100);
  const value = minor.toNumber();
  if (!minor.isInteger() || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Room-night tax result exceeds safe integer minor units');
  }
  return value;
}

/**
 * Quote one room-night using the platform's exact Decimal, ROUND_HALF_UP at 2dp.
 * Explicit zero bps and [] levies are supported; missing decisions fail closed.
 * Levies are supplied final minor-unit amounts, added separately to room services tax.
 * Extras must use their own product-class rules through the existing tax engine.
 */
export function computeRoomNightTax(profile: HotelTaxProfileInput, amountMinor: number) {
  const config = validateHotelTaxProfile(profile);
  minorAmountSchema.parse(amountMinor);
  if (
    config.province == null ||
    config.roomServicesTaxBps == null ||
    config.priceMode == null ||
    config.levies == null
  ) {
    throw new TaxConfigurationError(
      'Room-night tax requires province, roomServicesTaxBps, priceMode and explicit levies'
    );
  }

  const room = calculateTaxAmount({
    consideration: new Prisma.Decimal(String(amountMinor)).div(100),
    rate: new Prisma.Decimal(String(config.roomServicesTaxBps)).div(10_000),
    priceMode: config.priceMode,
  });
  const levyTotal = config.levies
    .reduce((total, levy) => total.plus(String(levy.amountMinor)), new Prisma.Decimal(0))
    .div(100);

  return {
    netMinor: toMinor(room.net),
    servicesTaxMinor: toMinor(room.tax),
    levies: config.levies,
    levyTotalMinor: toMinor(levyTotal),
    taxMinor: toMinor(room.tax.plus(levyTotal)),
    grossMinor: toMinor(room.gross.plus(levyTotal)),
  };
}
