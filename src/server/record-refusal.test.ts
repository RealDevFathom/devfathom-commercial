import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';
import { absentWhenOutOfScope, recordNotFound, RECORD_NOT_FOUND } from './record-refusal';

const forbidden = () =>
  new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });

describe('absentWhenOutOfScope', () => {
  it('answers an out-of-scope refusal exactly as an absent record is answered', async () => {
    const absent = recordNotFound();
    const outOfScope = await absentWhenOutOfScope(async () => {
      throw forbidden();
    }).catch((error: unknown) => error);
    expect(outOfScope).toBeInstanceOf(TRPCError);
    expect((outOfScope as TRPCError).code).toBe(absent.code);
    expect((outOfScope as TRPCError).message).toBe(absent.message);
    expect((outOfScope as TRPCError).message).toBe(RECORD_NOT_FOUND);
  });

  it('passes a successful result through unchanged', async () => {
    await expect(absentWhenOutOfScope(async () => 'scope')).resolves.toBe('scope');
  });

  it('leaves every other failure alone', async () => {
    const other = new TRPCError({ code: 'BAD_REQUEST', message: 'nope' });
    await expect(
      absentWhenOutOfScope(async () => {
        throw other;
      })
    ).rejects.toBe(other);
    const plain = new Error('boom');
    await expect(
      absentWhenOutOfScope(async () => {
        throw plain;
      })
    ).rejects.toBe(plain);
  });

  it('maps only the codes it is given', async () => {
    const badRequest = new TRPCError({ code: 'BAD_REQUEST', message: 'x' });
    await expect(
      absentWhenOutOfScope(
        async () => {
          throw badRequest;
        },
        RECORD_NOT_FOUND,
        ['BAD_REQUEST']
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: RECORD_NOT_FOUND });
  });
});
