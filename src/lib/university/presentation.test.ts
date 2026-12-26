// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { moneyLabel } from '@/lib/finance/currency';
import { columnLabel, displayValue, fieldValue, paisaLabel, visibleColumn } from './presentation';

describe('university money presentation', () => {
  it('exposes bank references and issued charge codes while masking internal keys', () => {
    const uuid = '1881b17a-69ea-4a43-8182-53266158db16';
    expect(visibleColumn('transaction_id')).toBe(true);
    expect(visibleColumn('person_id')).toBe(false);
    expect(visibleColumn('previewToken')).toBe(false);
    expect(fieldValue('transaction_id', 'TX_ID')).toBe('TX_ID');
    for (const code of ['SERVICE-' + uuid, 'DINING-' + uuid]) {
      expect(fieldValue('reference', code)).toBe(code);
      expect(fieldValue('record', 'charge/' + code)).toBe('charge/' + code);
      expect(fieldValue('details', code)).toBe('—');
      expect(fieldValue('record', code + ' private')).toBe('—');
    }
    expect(fieldValue('record', uuid)).toBe('—');
  });
  it('shows stored paisa in PKR with the shared money formatter', () => {
    expect(fieldValue('allocation_fee_paisa', '500000')).toBe(moneyLabel(5000, 'PKR'));
    expect(fieldValue('amount_paisa', 123456)).toBe(moneyLabel(1234.56, 'PKR'));
    expect(fieldValue('amountPaisa', BigInt(250000))).toBe(moneyLabel(2500, 'PKR'));
    expect(fieldValue('budget_minor', '700000')).toBe(moneyLabel(7000, 'PKR'));
    expect(fieldValue('balancePaisa', -50)).toBe(moneyLabel(-0.5, 'PKR'));
    expect(paisaLabel('500000')).toBe(moneyLabel(5000, 'PKR'));
    expect(fieldValue('fee_paisa', '500000')).not.toContain('500,000');
  });

  it('shows a rupee column in PKR without dividing it again', () => {
    expect(fieldValue('pkr', 5000)).toBe(moneyLabel(5000, 'PKR'));
  });

  it('drops the storage unit from money labels', () => {
    expect(columnLabel('allocation_fee_paisa')).toBe('Allocation fee');
    expect(columnLabel('amountPaisa')).toBe('Amount');
    expect(columnLabel('budget_minor')).toBe('Budget');
    expect(columnLabel('pkr')).toBe('Amount');
    expect(columnLabel('paisa')).toBe('Amount');
    expect(columnLabel('due_date')).toBe('Due date');
  });

  it('formats money inside nested results and leaves other values alone', () => {
    expect(displayValue({ reference: 'CH-1', amountPaisa: 500000 })).toBe(
      'Reference CH-1 · Amount ' + moneyLabel(5000, 'PKR')
    );
    expect(fieldValue('capacity', 250)).toBe('250');
    expect(fieldValue('amount_paisa', null)).toBe('—');
  });
});
