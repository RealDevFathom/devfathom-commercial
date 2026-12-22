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

  it('preserves claim priority and field order across repeated edits', () => {
    const edited = {
      ...branding,
      businessText: 'Approved by Government',
      footerText: 'F.B.R.',
    };
    const issues = [
      {
        field: 'businessText',
        message: 'Remove “approved by government” from the receipt text before saving.',
      },
      { field: 'footerText', message: 'Remove “FBR” from the receipt text before saving.' },
    ];
    expect(receiptClaimIssues(edited)).toEqual(issues);
    expect(receiptClaimIssues(branding)).toEqual([]);
    expect(receiptClaimIssues(edited)).toEqual(issues);
  });
});
