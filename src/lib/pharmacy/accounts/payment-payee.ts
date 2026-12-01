import { z } from 'zod';

export const payeeCharacterMessage = 'Remove invisible or control characters from the payee name.';
export const validPayeeCharacters = (name: string) => !/[\p{Cf}\p{Cc}]/u.test(name);
export const paymentPayeeName = z
  .string()
  .refine(validPayeeCharacters, payeeCharacterMessage)
  .trim()
  .max(160);
