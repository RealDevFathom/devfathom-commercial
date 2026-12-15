import { describe, expect, it } from 'vitest';

import {
  SUPPLIER_CHECKS_DISABLED_LABEL,
  SUPPLIER_COMPLIANCE_OPERATIONS,
  SUPPLIER_COMPLIANCE_WARNING,
  SUPPLIER_NOT_CHECKED_LABEL,
  supplierComplianceAcknowledgementRecord,
} from './supplier-compliance';

describe('shared supplier compliance contract', () => {
  it('stores the immutable, exact versioned acknowledgement, including its punctuation', () => {
    const sentence =
      'I understand that turning off these checks does not remove supplier-licensing obligations, and that the pharmacy remains responsible for sourcing and compliance.';
    expect(SUPPLIER_COMPLIANCE_WARNING.version).toBe('supplier-compliance-off@1');
    expect(SUPPLIER_COMPLIANCE_WARNING.acknowledgement).toBe(sentence);
    expect(supplierComplianceAcknowledgementRecord()).toBe(
      `supplier-compliance-off@1: ${sentence}`
    );
    expect(Object.isFrozen(SUPPLIER_COMPLIANCE_WARNING)).toBe(true);
    expect(Object.isFrozen(SUPPLIER_COMPLIANCE_WARNING.paragraphs)).toBe(true);
  });

  it('names what stops being checked and what remains in place', () => {
    const { title, paragraphs } = SUPPLIER_COMPLIANCE_WARNING;
    expect(title).toBe('Turn off supplier licence and authorization checks?');
    expect(paragraphs).toHaveLength(4);
    expect(paragraphs[0]).toMatch(
      /licence evidence.*trade authorization.*purchase orders and goods receipts/
    );
    expect(paragraphs[1]).toMatch(/does not remove any legal obligation.*licensed suppliers/);
    expect(paragraphs[2]).toMatch(
      /controlled medicines included.*not checked either.*witness PIN.*still apply/
    );
    expect(paragraphs[3]).toMatch(
      /approvals and PINs.*branch access.*Licences already on file stay on file/
    );
  });

  it('keeps the policy-off label separate from an unchecked supplier result', () => {
    expect(SUPPLIER_CHECKS_DISABLED_LABEL).toBe('Checks disabled');
    expect(SUPPLIER_NOT_CHECKED_LABEL).toBe('Not checked');
  });

  it('lists exactly the purchasing and receiving writes that can leave skip evidence', () => {
    expect(SUPPLIER_COMPLIANCE_OPERATIONS).toEqual([
      'PURCHASE_ORDER_CREATE',
      'PURCHASE_ORDER_APPROVE',
      'PURCHASE_ORDER_SEND',
      'GOODS_RECEIPT_CREATE',
      'GOODS_RECEIPT_POST',
      'CENTRAL_PURCHASE_ORDER_CREATE',
    ]);
  });
});
