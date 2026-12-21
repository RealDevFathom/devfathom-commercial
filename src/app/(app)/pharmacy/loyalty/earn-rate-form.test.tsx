import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./earn-rate-actions', () => ({ saveEarnRate: vi.fn() }));
import { EarnRateForm, type ProgramDefaults } from './earn-rate-form';
import { savedEarnChoice } from './earn-rate-choice';

afterEach(cleanup);

const presetRules = [
  {
    id: 'percent-1',
    label: '1% of spend',
    rule: { earnMode: 'PERCENT_OF_SPEND', earnPoints: 100, perSpendMinor: 1_000_000 },
  },
  {
    id: 'percent-2',
    label: '2% of spend',
    rule: { earnMode: 'PERCENT_OF_SPEND', earnPoints: 200, perSpendMinor: 1_000_000 },
  },
  {
    id: 'step-100',
    label: '1 point for every PKR 100 spent',
    rule: { earnMode: 'POINTS_PER_SPEND_STEP', earnPoints: 1, perSpendMinor: 10_000 },
  },
] as const;
const presets = presetRules.map(({ id, label }) => ({ id, label }));
const program = (earn: ProgramDefaults['earn']): ProgramDefaults => ({
  pointValue: '1',
  expiryDays: 365,
  khataEarns: true,
  managerAdjustLimitPoints: 500,
  earn,
});
const submitted = () => {
  const form = screen.getByRole('button', { name: 'Save earning rate' }).closest('form')!;
  return Object.fromEntries(new FormData(form).entries());
};

describe('P35 the earning-rate form starts from the saved programme', () => {
  it('shows a saved 2.5% and keeps it when the owner saves another setting', () => {
    const saved = savedEarnChoice(
      { earnMode: 'PERCENT_OF_SPEND', earnPoints: 250, perSpendMinor: 1_000_000 },
      presetRules
    );
    render(<EarnRateForm presets={presets} defaults={program(saved)} />);
    expect(screen.getByRole('radio', { name: '1% of spend' })).toHaveProperty('checked', false);
    expect(screen.getByRole('radio', { name: 'A percentage of spend I choose' })).toHaveProperty(
      'checked',
      true
    );
    expect(screen.getByRole('textbox', { name: 'Percentage of spend' })).toHaveProperty(
      'value',
      '2.5'
    );
    // The owner only changes the expiry; the rate sent with it is the saved 2.5%.
    fireEvent.change(screen.getByRole('textbox', { name: 'Points expire after (days)' }), {
      target: { value: '90' },
    });
    expect(submitted()).toMatchObject({
      option: 'custom-percent',
      percent: '2.5',
      expiryDays: '90',
    });
  });

  it('selects the saved preset, not the first one', () => {
    const saved = savedEarnChoice(
      { earnMode: 'PERCENT_OF_SPEND', earnPoints: 200, perSpendMinor: 1_000_000 },
      presetRules
    );
    render(<EarnRateForm presets={presets} defaults={program(saved)} />);
    expect(screen.getByRole('radio', { name: '2% of spend' })).toHaveProperty('checked', true);
    expect(submitted()).toMatchObject({ option: 'percent-2' });
  });

  it('shows a saved percentage at a point value other than PKR 1 as that percentage', () => {
    // 2% at PKR 0.50 a point: percentRule(200, 50).
    const saved = savedEarnChoice(
      {
        earnMode: 'PERCENT_OF_SPEND',
        earnPoints: 200,
        perSpendMinor: 500_000,
        redemptionValueMinor: 50,
      },
      presetRules
    );
    expect(saved).toEqual({ option: 'percent-2' });
  });

  it('shows a saved custom step with its points and rupees', () => {
    const saved = savedEarnChoice(
      { earnMode: 'POINTS_PER_SPEND_STEP', earnPoints: 3, perSpendMinor: 50_000 },
      presetRules
    );
    render(<EarnRateForm presets={presets} defaults={program(saved)} />);
    expect(
      screen.getByRole('radio', { name: 'Points for every spend step I choose' })
    ).toHaveProperty('checked', true);
    expect(submitted()).toMatchObject({
      option: 'custom-step',
      stepPoints: '3',
      stepRupees: '500',
    });
  });

  it('selects the saved step preset', () => {
    expect(
      savedEarnChoice(
        { earnMode: 'POINTS_PER_SPEND_STEP', earnPoints: 1, perSpendMinor: 10_000 },
        presetRules
      )
    ).toEqual({ option: 'step-100' });
  });

  it('starts from the first preset when no rate has been saved yet', () => {
    expect(savedEarnChoice(null, presetRules)).toBeUndefined();
    render(<EarnRateForm presets={presets} defaults={program(undefined)} />);
    expect(screen.getByRole('radio', { name: '1% of spend' })).toHaveProperty('checked', true);
  });
});
