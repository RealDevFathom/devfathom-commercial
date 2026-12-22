'use client';

import { useId, useRef, useState } from 'react';

import { useApprovalSecretKind } from '@/components/pharmacy/own-approval-copy';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type {
  CardTerminalCounterView,
  CardTerminalReviewAccess,
} from '@/lib/pharmacy/card-terminal/counter-view';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { rupeesToMinor } from '@/lib/pharmacy/pack-photo-receiving';
import { counterErrorMessage } from '@/lib/pharmacy/counter-messages';
import { trpc } from '@/lib/trpc';

/**
 * DEV-743: a manager or owner resolves a card-terminal payment waiting for review, from the
 * terminal slip, with their own PIN. The server decides who may: a cashier is refused there, and a
 * solo owner approves their own resolution with that PIN. Two outcomes only, the ones the
 * database allows: nothing was charged, or the money was taken and is refunded through the card
 * provider's own process. Either way the bill can then take another payment and the day can close.
 */

type Outcome = 'DECLINED' | 'REVERSED';

type Props = {
  branchId: string;
  view: CardTerminalCounterView;
  /** The person took this charge, and nobody else can resolve it at this branch (solo rule). */
  selfResolve?: boolean;
  mayPostRefund: boolean;
  onResolved: (next: CardTerminalCounterView) => Promise<void> | void;
};

const PIN = /^\d{4,8}$/;
const SLIP_REF = /^[A-Za-z0-9._:/-]{1,64}$/;

export function CounterCardTerminalReview({
  branchId,
  view,
  selfResolve = false,
  mayPostRefund,
  onResolved,
}: Props) {
  const id = useId();
  const secret = useApprovalSecretKind() === 'CODE' ? 'authenticator code' : 'PIN';
  const resolve = trpc.pharmacyCardTerminal.resolveReview.useMutation();
  // The terminal reported a charge: it cannot be recorded as not charged.
  const [outcome, setOutcome] = useState<Outcome | null>(
    view.chargeReported && mayPostRefund ? 'REVERSED' : null
  );
  const [slipRef, setSlipRef] = useState('');
  const [reason, setReason] = useState('');
  const [verifiedAmount, setVerifiedAmount] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  const trimmedReason = reason.trim();
  const verifiedMinor = rupeesToMinor(verifiedAmount);
  const ready =
    outcome !== null &&
    (!view.needsVerifiedAmount || (verifiedMinor !== null && verifiedMinor <= 2147483647)) &&
    (outcome === 'REVERSED' ? mayPostRefund : !view.chargeReported) &&
    SLIP_REF.test(slipRef.trim()) &&
    trimmedReason.length >= 3 &&
    trimmedReason.length <= 200 &&
    (secret === 'PIN' ? PIN.test(pin) : /^\d{6}$/.test(pin)) &&
    !resolve.isPending;

  async function submit() {
    if (!ready || inFlight.current || outcome === null) return;
    inFlight.current = true;
    setError('');
    try {
      const answer = await resolve.mutateAsync({
        branchId,
        attemptKey: view.attemptKey,
        outcome,
        resolutionReason: trimmedReason,
        slipRef: slipRef.trim(),
        managerPin: pin,
        ...(view.needsVerifiedAmount ? { verifiedAmountMinor: verifiedMinor ?? 0 } : {}),
      });
      setPin('');
      if ('blocked' in answer) {
        setError(answer.blocked);
        return;
      }
      await onResolved(answer);
    } catch (failure) {
      setPin('');
      setError(counterErrorMessage(failure));
    } finally {
      inFlight.current = false;
    }
  }

  const options: { value: Outcome; label: string; hint: string; disabled: boolean }[] = [
    {
      value: 'DECLINED',
      label: 'Not charged',
      hint: view.chargeReported
        ? 'Not available: the terminal reported a charge for this payment.'
        : 'The slip shows the payment was declined or never taken. The bill can take another payment.',
      disabled: view.chargeReported,
    },
    {
      value: 'REVERSED',
      label: 'Money taken',
      hint: 'The slip shows the customer was charged. Record it here, refund it through the card provider’s own refund process, then take the payment again.',
      disabled: false,
    },
  ];

  return (
    <form
      aria-labelledby={`${id}-title`}
      className="space-y-3 border-t border-border-subtle pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="space-y-1">
        <h4 id={`${id}-title`} className="text-sm font-semibold text-text-strong">
          Manager review
        </h4>
        <p className="text-sm text-text-muted">
          Only a manager or owner can record this, with their own {secret}. Check the terminal slip
          first.
        </p>
        {!mayPostRefund && (
          <p className="text-sm text-text-body">
            A manager or owner with finance read, finance management and accounts administration
            access can record a card refund.
          </p>
        )}
        {selfResolve ? (
          <p className="text-sm text-text-body">
            You took this payment, and no other manager or owner can resolve it at this branch, so
            you may resolve it yourself with your {secret}. It is recorded as self-approved.
          </p>
        ) : null}
        {view.reviewReason ? (
          <p className="text-sm text-text-body">Why it needs review: {view.reviewReason}</p>
        ) : null}
      </div>
      {view.needsVerifiedAmount && mayPostRefund ? (
        <div className="space-y-2">
          <Label htmlFor={`${id}-amount`}>Amount verified on the statement (PKR)</Label>
          <Input
            id={`${id}-amount`}
            className="h-11"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={verifiedAmount}
            maxLength={13}
            disabled={resolve.isPending}
            aria-describedby={`${id}-amount-hint`}
            onChange={(event) => setVerifiedAmount(event.target.value)}
          />
          <p id={`${id}-amount-hint`} className="text-sm text-text-muted">
            In rupees, as printed on the card provider statement, for example 1250.50.
          </p>
        </div>
      ) : null}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium text-text-strong">
          What does the terminal slip show?
        </legend>
        {options
          .filter((option) => option.value !== 'REVERSED' || mayPostRefund)
          .map((option) => (
            <label
              key={option.value}
              className="flex cursor-pointer items-start gap-3 rounded-md border border-border-subtle p-3 has-[:checked]:border-ring has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60"
            >
              <input
                type="radio"
                name={`${id}-outcome`}
                className="mt-1"
                value={option.value}
                checked={outcome === option.value}
                disabled={option.disabled || resolve.isPending}
                aria-describedby={`${id}-${option.value}-hint`}
                onChange={() => setOutcome(option.value)}
              />
              <span className="text-sm">
                <span className="block text-text-strong">{option.label}</span>
                <span id={`${id}-${option.value}-hint`} className="block text-text-muted">
                  {option.hint}
                </span>
              </span>
            </label>
          ))}
      </fieldset>
      <div className="space-y-2">
        <Label htmlFor={`${id}-slip`}>Reference on the terminal slip</Label>
        <Input
          id={`${id}-slip`}
          className="h-11"
          autoComplete="off"
          maxLength={64}
          disabled={resolve.isPending || (view.chargeReported && !mayPostRefund)}
          aria-describedby={`${id}-slip-hint`}
          value={slipRef}
          onChange={(event) => setSlipRef(event.target.value)}
        />
        <p id={`${id}-slip-hint`} className="text-sm text-text-muted">
          The transaction or reference number printed on the slip. Never the card number.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${id}-reason`}>Reason</Label>
        <Textarea
          id={`${id}-reason`}
          maxLength={200}
          disabled={resolve.isPending || (view.chargeReported && !mayPostRefund)}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${id}-pin`}>Your manager or owner {secret}</Label>
        <Input
          id={`${id}-pin`}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={8}
          className="h-11"
          disabled={resolve.isPending || (view.chargeReported && !mayPostRefund)}
          value={pin}
          onChange={(event) => setPin(event.target.value.replace(/\D/g, ''))}
        />
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" className="h-11" disabled={!ready} aria-busy={resolve.isPending}>
        {resolve.isPending ? 'Recording review…' : 'Record review'}
      </Button>
    </form>
  );
}

export function PendingTerminalReviews({
  branchId,
  reviews,
  onResolved,
}: {
  branchId: string;
  reviews: (CardTerminalCounterView & {
    approvedAmountMinor: number | null;
    reviewAccess: CardTerminalReviewAccess;
  })[];
  onResolved: () => Promise<void>;
}) {
  return reviews.map((review) => (
    <div
      key={review.attemptKey}
      className="space-y-3 border-t border-border-subtle pt-4 first:border-t-0 first:pt-0"
    >
      {review.approvedAmountMinor != null && (
        <p className="text-sm font-medium text-text-strong">
          Terminal approved PKR {formatMinor(review.approvedAmountMinor)}
        </p>
      )}
      {review.reviewAccess.mayResolve ? (
        <CounterCardTerminalReview
          branchId={branchId}
          view={review}
          mayPostRefund={review.reviewAccess.mayPostRefund}
          selfResolve={review.reviewAccess.selfResolve}
          onResolved={onResolved}
        />
      ) : (
        <p role="alert" className="text-sm text-text-body">
          {review.reviewReason}. Ask {review.reviewAccess.askName ?? 'a manager or owner'} to review
          this payment.
        </p>
      )}
    </div>
  ));
}
