import { z } from 'zod';

export const payeeCharacterMessage = 'Remove invisible or control characters from the payee name.';
// A join control belongs inside an Arabic-script word. Combining vowel marks may
// sit between it and either letter. Keep the submitted spelling for display.
const arabicJoinControl =
  /(?<=(?=\p{L})\p{Script_Extensions=Arabic}\p{M}*)[\u200c\u200d](?=\p{M}*(?=\p{L})\p{Script_Extensions=Arabic})/gu;
export const validPayeeCharacters = (name: string) =>
  !/[\p{Cf}\p{Cc}]/u.test(name.replace(arabicJoinControl, ''));
export const paymentPayeeName = z
  .string()
  .refine(validPayeeCharacters, payeeCharacterMessage)
  .trim()
  .max(160);
