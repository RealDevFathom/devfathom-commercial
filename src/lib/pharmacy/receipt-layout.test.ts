import { describe, expect, it } from 'vitest';
import { receiptClaimIssues } from './receipt-layout';

describe('receiptClaimIssues', () => {
  const branding = {
    businessText: 'Chief Brand Pharmacy',
    headerText: 'خوش آمدید',
    footerText: 'Government Hospital Road, Lahore',
  };

  it('allows ordinary branding and Urdu text', () => {
    expect(receiptClaimIssues(branding)).toEqual([]);
  });

  it.each([
    'F B R',
    'f.b.r',
    'Tax  Invoice',
    'DRAP Approved',
    'Govt. Approved',
    'F\u0412R',
    'F\u0392R',
  ])('flags %s on the edited field', (headerText) => {
    expect(receiptClaimIssues({ ...branding, headerText })).toEqual([
      { field: 'headerText', message: expect.any(String) },
    ]);
  });
});
