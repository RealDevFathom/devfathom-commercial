'use client';

import { PinAwareMessage } from '@/components/pharmacy/pin-aware-message';
import { COUNTER_COPY as copy } from '@/lib/pharmacy/counter-copy';
import {
  forwardRef,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Check, TriangleAlert } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  ApprovalFallback,
  ApprovalNames,
  useApprovalEntry,
  UnavailableCounterApprover,
  type ApprovalEntry,
  type ApprovalMatches,
} from './counter-approval-entry';
import { useCounterApprovalCopy } from './counter-approval-copy';
import { Textarea } from '@/components/ui/textarea';
import { CounterChangeDue } from './counter-change-due';
import { SelectField } from '@/components/ui/select-field';
import { KhataLimitMeter } from './counter-khata-limit';
import { CounterTenderDiscard, type CounterTenderDiscardInput } from './counter-tender-discard';
import { StatusPill } from '@/components/ui/status-pill';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { amountInputError, amountInputToMinor } from '@/lib/money-input';
import type { TenderDraft } from './tender-attempt-storage';
import {
  isManualTender,
  BANK_TRANSFER_REFERENCE_MAX_LENGTH,
  bankTransferCaptureSchema,
  looksLikeCardNumber,
  MANUAL_CARD_APPROVAL_CODE,
  MANUAL_CARD_REFERENCE,
  manualCardCaptureSchema,
  optionalCardCaptureSchema,
  optionalTransferCaptureSchema,
  manualTenderCaptureSchema,
  type ManualPaymentSettings,
} from '@/lib/pharmacy/manual-payments';
import { COUNTER_CASH_DRAWER_CLOSED_MESSAGE } from '@/lib/pharmacy/counter-messages';
import type { CounterCartTender } from '@/lib/pharmacy/counter';

/**
 * The tenders POS-05 recognises, in button order. `offer` decides which
 * buttons the counter shows: the four core tenders always, a manual wallet
 * only once loaded branch settings show it is enabled. DEV-713: Card is a
 * payment received on the shop's standalone terminal, so it needs no provider.
 * Wallet and legacy Credit are no longer offered; they stay here so a restored
 * attempt of either type still renders and can be resolved.
 */
/**
 * DEV-977 phase 2B (Counter v2): the one-line note under each payment method card. Plain
 * facts about how the method is taken today; none promises a check the counter does not make.
 */
const TENDER_NOTES: Record<string, string> = {
  CASH: 'Change worked out',
  CARD: 'On the shop’s terminal',
  BANK_TRANSFER: 'Reference from the bank',
  KHATA: 'Customer credit',
  JAZZCASH: 'Manual · check it arrived',
  EASYPAISA: 'Manual · check it arrived',
  RAAST: 'Manual · check it arrived',
  WALLET: 'Prepaid balance',
  CREDIT: 'Earlier khata payment',
};

const TENDER_TYPES = [
  { value: 'CASH', label: 'Cash', requiresAdapter: false, offer: 'always' },
  { value: 'CARD', label: 'Card', requiresAdapter: false, offer: 'always' },
  { value: 'BANK_TRANSFER', label: 'Bank transfer', requiresAdapter: false, offer: 'always' },
  { value: 'KHATA', label: 'Khata', requiresAdapter: false, offer: 'always' },
  { value: 'JAZZCASH', label: 'JazzCash', requiresAdapter: false, offer: 'configured' },
  { value: 'EASYPAISA', label: 'Easypaisa', requiresAdapter: false, offer: 'configured' },
  { value: 'RAAST', label: 'Raast', requiresAdapter: false, offer: 'configured' },
  { value: 'WALLET', label: 'Wallet', requiresAdapter: true, offer: 'restore' },
  { value: 'CREDIT', label: 'Credit (legacy)', requiresAdapter: false, offer: 'restore' },
] as const;

export type CounterTenderType = (typeof TENDER_TYPES)[number]['value'];

export type CounterTenderResult = {
  approvalMatches?: ApprovalMatches;
  status: 'accepted' | 'rejected' | 'unknown';
  message: string;
  /** The console announces this pre-payment refusal through the live bill balance. */
  billChanged?: true;
  /** Change from the accepted saved tender, independent of the current bill balance. */
  changeMinor?: number;
};

export type CounterTenderBillState =
  'idle' | 'loading' | 'error' | 'stale' | 'unavailable' | 'ready' | 'settled';

export type KhataAccount = {
  maskedPhone?: string;
  linkedPayer?: boolean;
  id: string;
  displayName: string;
  creditLimitMinor: number;
  balanceMinor: number;
};
/** Only the identities and masked phone numbers returned by counterPatients. */
export type KhataCustomer = { patientId: string; displayName: string; phone: string | null };
export type KhataSignupInput =
  | { patientId: string; displayName: string; consentGranted: true }
  | { displayName: string; phone: string; consentGranted: true };
export type CounterTenderPanelProps = {
  /** DEV-863: the linked customer's prepaid balance, spent through the Wallet tender. */
  prepaidBalanceMinor?: number;
  /** #722: payments already recorded on this bill, in the order taken. */
  tenders?: readonly CounterCartTender[];
  /** Receipt total retained after the parent has verified this bill's settlement. */
  confirmedChangeMinor?: number;
  requirePaymentDetails?: boolean;
  manualSettings?: ManualPaymentSettings;
  /**
   * This counter's cash drawer: `false` once the server reports none open,
   * `undefined` while unknown. Only cash needs the drawer, so a closed drawer
   * flags the Cash button and leaves every other tender usable.
   */
  drawerOpen?: boolean;
  manualSettingsLoading?: boolean;
  manualSettingsError?: boolean;
  onReloadManualSettings?: () => void;
  loadKhataAccounts?: (query?: string) => Promise<KhataAccount[]>;
  khataCustomerId?: string | null;
  searchKhataCustomers?: (query: string) => Promise<KhataCustomer[]>;
  linkKhataCustomer?: (customer: KhataCustomer) => Promise<string>;
  reauthenticateOwner?: (password: string, totp: string) => Promise<void>;
  /** DEV-290: managers or owners who may approve an over-limit Khata charge with their PIN. */
  loadKhataApprovers?: () => Promise<KhataApprover[]>;
  printKhataStatement?: (familyAccountId: string) => Promise<void>;
  /** DEV-716: find or create the patient, record consent, link and open a 0-limit account. */
  signUpKhata?: (input: KhataSignupInput) => Promise<void>;
  /** The counter's selected patient, offered as the Khata payer. */
  khataSignupPatient?: { patientId: string; displayName: string } | null;
  /**
   * #708: the branch prints the Sindh r.18 cash memo, so the buyer can be named
   * here. Optional for walk-ins; the selected patient's name is offered first.
   */
  cashMemo?: boolean;
  /** Only a known, current bill has a balance; zero alone is not settlement. */
  balanceMinor: number | null;
  state: CounterTenderBillState;
  blocked: boolean;
  blockedReason?: string;
  pending?: boolean;
  /** The payment request is held until the connection returns; it has not been sent. */
  queued?: boolean;
  disabled?: boolean;
  allowKhataSignupDuringCheck?: boolean;
  error?: string | null;
  balanceAnnouncement?: string;
  initialDraft?: TenderDraft & {
    type: CounterTenderType;
    payerName?: string;
    providerRef?: string;
    referenceSkipped?: boolean;
    approvalCode?: string;
    buyerName?: string;
  };
  recoveryOutcome?: CounterTenderResult | null;
  checkingOutcome?: boolean;
  onCheckOutcome?: () => Promise<CounterTenderResult>;
  /** DEV-712: a manager or owner discards the unknown attempt with their PIN and a reason. */
  onDiscardAttempt?: (input: CounterTenderDiscardInput) => Promise<CounterTenderResult>;
  loadDiscardApprovers?: () => Promise<KhataApprover[]>;
  onRetry: () => void;
  onTender: (
    input: {
      type: CounterTenderType;
      amountMinor: number;
      cashReceivedMinor?: number;
      familyAccountId?: string;
      ownerOverride?: boolean;
      overrideReason?: string;
      overLimitApproval?: ApprovalEntry;
      /** DEV-863: the customer's own prepaid PIN, for this request only. */
      prepaidPin?: string;
      providerRef?: string;
      payerName?: string;
      referenceSkipped?: boolean;
      approvalCode?: string;
      buyerName?: string;
    },
    draft: TenderDraft
  ) => Promise<CounterTenderResult>;
  /**
   * DEV-977 phase 2B: the counter's own controls for this payment (auto-print, back to the
   * bill), drawn at the foot of the payment summary column as Counter v2 places them.
   */
  summaryExtra?: ReactNode;
};

/** DEV-290: a manager or owner the till may ask for an over-limit Khata PIN approval. */
export type KhataApprover = { id: string; name: string; self: boolean };
const APPROVER_PIN = /^\d{4,8}$/;

/**
 * POS-05 tenders, from the counter.
 *
 * Two refusals are enforced here rather than left to the server round trip, so
 * the operator is told before they take money:
 *
 * - A bill carrying an unresolved SAFETY_BLOCK cannot be tendered at all.
 * - Cash tendered below the amount due is not change, it is a short payment.
 *
 * The server still enforces both. This only shortens the feedback loop; it is
 * not the authority.
 */
export const CounterTenderPanel = forwardRef<HTMLDivElement, CounterTenderPanelProps>(
  function CounterTenderPanel(
    {
      balanceMinor,
      prepaidBalanceMinor = 0,
      tenders = [],
      confirmedChangeMinor,
      state,
      blocked,
      blockedReason = 'Resolve the safety block in the prescription panel before taking payment.',
      pending = false,
      queued = false,
      disabled = false,
      allowKhataSignupDuringCheck = false,
      error,
      balanceAnnouncement,
      onRetry,
      onTender,
      initialDraft,
      recoveryOutcome,
      checkingOutcome = false,
      onCheckOutcome,
      onDiscardAttempt,
      loadDiscardApprovers,
      loadKhataAccounts,
      khataCustomerId,
      searchKhataCustomers,
      linkKhataCustomer,
      reauthenticateOwner,
      loadKhataApprovers,
      printKhataStatement,
      signUpKhata,
      khataSignupPatient,
      cashMemo = false,
      requirePaymentDetails = false,
      manualSettings,
      manualSettingsLoading = false,
      manualSettingsError = false,
      onReloadManualSettings,
      drawerOpen,
      summaryExtra,
    },
    ref
  ) {
    const approvalCopy = useCounterApprovalCopy();
    const [accounts, setAccounts] = useState<KhataAccount[]>([]);
    const [accountSearch, setAccountSearch] = useState('');
    const [accountId, setAccountId] = useState('');
    const [customers, setCustomers] = useState<KhataCustomer[]>([]);
    const [customerChoice, setCustomerChoice] = useState('');
    const [linkedCustomer, setLinkedCustomer] = useState<{
      id: string;
      payer: KhataCustomer;
    } | null>(null);
    const [needsConsent, setNeedsConsent] = useState(false);
    const accountField = useRef<HTMLSelectElement>(null);
    const [linkPending, setLinkPending] = useState(false);
    const [linkError, setLinkError] = useState('');
    const [khataLoading, setKhataLoading] = useState(false);
    const [khataError, setKhataError] = useState('');
    const [ownerOverride, setOwnerOverride] = useState(false);
    const [overrideReason, setOverrideReason] = useState('');
    const [password, setPassword] = useState('');
    // DEV-290: approve at this till with a manager's or owner's PIN, or re-enter my password.
    const [approvalMethod, setApprovalMethod] = useState<'PIN' | 'PASSWORD'>('PIN');
    const [approvers, setApprovers] = useState<KhataApprover[] | null>(null);
    const [approversError, setApproversError] = useState(false);
    const form = useApprovalEntry();
    const {
      profile: approverId,
      setProfile: setApproverId,
      pin: approverPin,
      setPin: setApproverPin,
    } = form;
    const [totp, setTotp] = useState('');
    const [statementPending, setStatementPending] = useState(false);
    const [statementFailedFor, setStatementFailedFor] = useState<string | null>(null);
    const [khataReload, setKhataReload] = useState(0);
    const [signupName, setSignupName] = useState('');
    const [signupPhone, setSignupPhone] = useState('');
    const [signupConsent, setSignupConsent] = useState(false);
    const [signupPending, setSignupPending] = useState(false);
    const [signupError, setSignupError] = useState('');
    const [providerRef, setProviderRef] = useState(initialDraft?.providerRef ?? '');
    const [payerName, setPayerName] = useState(initialDraft?.payerName ?? '');
    // Null until edited, so the selected patient's name fills it without an effect.
    const [buyerDraft, setBuyerDraft] = useState<string | null>(initialDraft?.buyerName ?? null);
    // Match the existing patient-name limit throughout tender and recovery.
    const buyerName = (buyerDraft ?? khataSignupPatient?.displayName ?? '').slice(0, 200);
    const buyerInvalid =
      cashMemo && /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069<>]/u.test(buyerName);
    const [referenceSkipped, setReferenceSkipped] = useState(
      initialDraft?.referenceSkipped ?? false
    );
    const [approvalCode, setApprovalCode] = useState(initialDraft?.approvalCode ?? '');
    // DEV-863: typed by the customer; single-use, never kept in a draft or recovery attempt.
    const [prepaidPin, setPrepaidPin] = useState('');
    const [type, setType] = useState<CounterTenderType>(initialDraft?.type ?? 'CASH');
    const [amount, setAmount] = useState(initialDraft?.amount ?? '');
    // DEV-499: null means the cashier has not typed Cash received, so it follows
    // the amount being tendered (exact cash). Typing or a quick-cash button sets it.
    const [cashReceived, setCashReceived] = useState<string | null>(
      initialDraft?.cashReceived ? initialDraft.cashReceived : null
    );
    const [submitting, setSubmitting] = useState(false);
    const [outcome, setOutcome] = useState<CounterTenderResult | null>(null);
    // An accepted callback may acknowledge a replay. Never sum acknowledgements;
    // the verified receipt supplies the authoritative total across split tenders.
    const [recordedChangeMinor, setRecordedChangeMinor] = useState<number | null>(null);
    const submissionRef = useRef(false);
    const checkRef = useRef(false);
    const statusRef = useRef<HTMLParagraphElement>(null);
    const payerNameRef = useRef<HTMLInputElement>(null);
    const providerRefInput = useRef<HTMLInputElement>(null);
    // Set when a wallet button is pressed, so its first empty field takes focus.
    const focusCaptureRef = useRef<'payer' | 'reference' | null>(null);
    const takingPayment = pending || submitting;
    const displayedOutcome = recoveryOutcome ?? outcome;
    const balanceInStatus = state === 'ready' && !checkingOutcome && !displayedOutcome;
    const outcomeMessage =
      displayedOutcome?.status === 'rejected' ? (
        <PinAwareMessage message={displayedOutcome.message} prefix="Payment was not accepted. " />
      ) : (
        displayedOutcome?.message
      );
    const unknown = displayedOutcome?.status === 'unknown';
    const balanceKnown =
      balanceMinor !== null && Number.isSafeInteger(balanceMinor) && balanceMinor >= 0;
    const editable = state === 'ready' && balanceKnown && !disabled && !takingPayment && !unknown;

    // Opening an account never commits money. The payment path still requires editable.
    const khataEditable =
      editable ||
      (allowKhataSignupDuringCheck &&
        !takingPayment &&
        !unknown &&
        (state === 'loading' || state === 'stale' || state === 'error'));

    const prepaidWallet = type === 'WALLET' && prepaidBalanceMinor > 0;
    // DEV-863: an untouched prepaid amount is what the balance can cover; never more than it holds.
    // DEV-939: typed amounts go through the shared reader (string and BigInt, no floats).
    const typedAmount = amountInputToMinor(amount);
    const amountMinor =
      typedAmount.status === 'EMPTY'
        ? prepaidWallet && balanceMinor !== null
          ? Math.min(balanceMinor, prepaidBalanceMinor)
          : balanceMinor
        : typedAmount.status === 'OK'
          ? typedAmount.minor
          : null;
    const prepaidShort =
      type === 'WALLET' && amountMinor !== null && amountMinor > prepaidBalanceMinor;
    const amountValid =
      balanceKnown &&
      amountMinor !== null &&
      amountMinor > 0 &&
      amountMinor <= balanceMinor &&
      !prepaidShort;
    const amountError =
      typedAmount.status === 'INVALID'
        ? amountInputError(typedAmount.reason)
        : 'Enter an amount between 0.01 and the balance due.';
    // Prefilled only while the bill can take payment, so a settled or locked
    // panel never shows a cash figure the cashier did not enter.
    const cashText =
      cashReceived ?? (type === 'CASH' && editable && amountValid ? formatMinor(amountMinor!) : '');
    const typedCash = amountInputToMinor(cashText);
    const cashReceivedMinor = typedCash.status === 'OK' ? typedCash.minor : null;
    // An untouched prefill means exact cash. Clearing it requires a new figure or Exact.
    const cashMissing =
      editable && amountValid && cashReceived !== null && typedCash.status === 'EMPTY';
    const cashInvalid = type === 'CASH' && (cashMissing || typedCash.status === 'INVALID');
    const cashError =
      typedCash.status === 'INVALID'
        ? amountInputError(typedCash.reason)
        : 'Enter the cash received or choose Exact.';
    const cashShort =
      type === 'CASH' &&
      cashReceivedMinor !== null &&
      amountMinor !== null &&
      cashReceivedMinor < amountMinor;
    const changeMinor =
      type === 'CASH' && cashReceivedMinor !== null && amountMinor !== null && !cashShort
        ? cashReceivedMinor - amountMinor
        : null;
    const selected = TENDER_TYPES.find((entry) => entry.value === type)!;
    const offered = TENDER_TYPES.filter(
      (entry) =>
        entry.value === type ||
        entry.offer === 'always' ||
        (entry.value === 'WALLET' && prepaidBalanceMinor > 0) ||
        (entry.offer === 'configured' &&
          !manualSettingsLoading &&
          !manualSettingsError &&
          Boolean(manualSettings?.[entry.value]))
    );
    const cashDrawerClosed = drawerOpen === false;
    // DEV-713 (15 Nov decision): Wallet is its own tender, never taken as Card.
    // Each enabled wallet records its provider and transaction reference.
    const walletOptions = offered.filter((entry) => entry.offer === 'configured');
    const isKhata = type === 'KHATA' || type === 'CREDIT';
    const manual = isManualTender(type);
    const bankTransfer = type === 'BANK_TRANSFER';
    const transferCapture = bankTransfer
      ? (requirePaymentDetails
          ? bankTransferCaptureSchema
          : optionalTransferCaptureSchema
        ).safeParse({ ...(providerRef !== '' ? { providerRef } : {}) })
      : null;
    const manualCard = type === 'CARD';
    const cardCapture = manualCard
      ? (requirePaymentDetails ? manualCardCaptureSchema : optionalCardCaptureSchema).safeParse({
          ...(providerRef !== '' ? { providerRef } : {}),
          ...(approvalCode !== '' ? { approvalCode } : {}),
        })
      : null;
    const partialSlip =
      !requirePaymentDetails &&
      cardCapture?.success === false &&
      Boolean(providerRef.trim()) !== Boolean(approvalCode.trim());
    const slipError = partialSlip
      ? providerRef.trim()
        ? 'Enter the approval code or clear the card reference.'
        : 'Enter the card reference or clear the approval code.'
      : null;
    const cardHelp = partialSlip ? 'manual-card-error manual-card-help' : 'manual-card-help';
    const merchant = manual ? manualSettings?.[type] : undefined;
    useEffect(() => {
      if (editable && merchant && !merchant.allowReferenceSkip) setReferenceSkipped(false);
    }, [editable, merchant]);
    useEffect(() => {
      const target = focusCaptureRef.current;
      if (!target) return;
      focusCaptureRef.current = null;
      (target === 'reference' ? providerRefInput : payerNameRef).current?.focus();
    }, [type]);
    const capture = manual
      ? manualTenderCaptureSchema.safeParse({
          type,
          payerName,
          ...(referenceSkipped ? { referenceSkipped: true } : { providerRef }),
        })
      : null;
    const account = accounts.find((row) => row.id === accountId);
    const customer = customers.find((row) => row.patientId === customerChoice);
    const term = accountSearch.trim();
    // Patient search uses a phone suffix. Keep all subscriber digits whether the
    // cashier entered 03…, 923…, +923… or 00923… and keep the original for signup.
    const customerTerm = /^[+\d\s()-]+$/.test(term)
      ? term.replace(/\D/g, '').replace(/^(?:0|(?:00)?92)(?=\d{10}$)/, '')
      : term;
    const walkIn = Boolean(searchKhataCustomers);
    const needsMoreText = walkIn && term && customerTerm.length < 2 && !accounts.length;
    const lockWalkIn = walkIn && !linkKhataCustomer;
    const overLimit = Boolean(
      account &&
      amountMinor !== null &&
      account.balanceMinor + amountMinor > account.creditLimitMinor
    );
    // Approval and consent belong to one payer, including when a search is broadened.
    function clearPayerChoice() {
      setStatementFailedFor(null);
      setCustomers([]);
      setCustomerChoice('');
      setAccountId('');
      setSignupConsent(false);
      setNeedsConsent(false);
      setOwnerOverride(false);
      setOverrideReason('');
      setApprovalMethod('PIN');
      setPassword('');
      setTotp('');
      form.reset();
    }
    function clearPayerSearch() {
      clearPayerChoice();
      setAccountSearch('');
      setSignupName('');
      setSignupPhone('');
    }
    function startPayerSearch(query: string) {
      clearPayerChoice();
      setKhataLoading(Boolean(loadKhataAccounts));
      setAccountSearch(query);
      setAccounts([]);
      setLinkError('');
      setSignupError('');
    }
    const resetPayerDraft = useEffectEvent(clearPayerSearch);
    useEffect(() => {
      resetPayerDraft();
    }, [khataCustomerId, walkIn]);
    useEffect(() => {
      if (linkedCustomer && document.activeElement === document.body) accountField.current?.focus();
    }, [linkedCustomer]);
    useEffect(() => {
      if (!isKhata || !loadKhataAccounts) return;
      let live = true;
      setKhataLoading(true);
      setKhataError('');
      setAccounts([]);
      setCustomers([]);
      setCustomerChoice('');
      setNeedsConsent(false);
      const load = async () => {
        let searchingCustomers = false;
        try {
          const rows = await loadKhataAccounts(term || undefined);
          if (!live) return;
          setAccounts(rows);
          setAccountId((selected) => {
            // A new search or customer already cleared the choice. Only keep a
            // split payment's account if this lookup still authorizes it.
            if (selected) return rows.some((row) => row.id === selected) ? selected : '';
            if (term) return '';
            return (
              rows.find((row) => row.linkedPayer)?.id ?? (rows.length === 1 ? rows[0]!.id : '')
            );
          });
          // An empty account page for a walk-in says nothing about the customer's identity.
          // Check Khata read access first, then use the counter's masked patient search.
          if (!rows.length && searchKhataCustomers && customerTerm.length >= 2) {
            searchingCustomers = true;
            const matches = await searchKhataCustomers(customerTerm);
            if (live) setCustomers(matches);
          }
        } catch (error) {
          if (!live) return;
          const data = (error as { data?: { code?: string; httpStatus?: number } } | null)?.data;
          const denied = data?.code === 'FORBIDDEN' || data?.httpStatus === 403;
          setKhataError(
            searchingCustomers
              ? denied
                ? "You don't have access to customer search. Ask a manager or owner to check your access."
                : 'Customer search failed. Refresh the bill and retry.'
              : denied
                ? "You don't have access to Khata accounts. Ask a manager or owner to check your access."
                : 'Khata accounts could not be loaded. Refresh the bill and retry.'
          );
        } finally {
          if (live) setKhataLoading(false);
        }
      };
      const timer = accountSearch ? window.setTimeout(load, 150) : undefined;
      if (!timer) void load();
      return () => {
        live = false;
        window.clearTimeout(timer);
      };
    }, [
      isKhata,
      loadKhataAccounts,
      khataReload,
      accountSearch,
      term,
      searchKhataCustomers,
      khataCustomerId,
      customerTerm,
    ]);
    const wantsApprovers = isKhata && ownerOverride && Boolean(loadKhataApprovers);
    useEffect(() => {
      if (!wantsApprovers) return;
      let current = true;
      setApprovers(null);
      setApproversError(false);
      void loadKhataApprovers!()
        .then((rows) => {
          if (!current) return;
          setApprovers(rows);
          setApproverId((selected) => (rows.some((row) => row.id === selected) ? selected : ''));
        })
        .catch(() => {
          if (current) setApproversError(true);
        });
      return () => {
        current = false;
      };
    }, [wantsApprovers, loadKhataApprovers, setApproverId]);
    function handleLinkConflict(error: unknown) {
      if (!(error instanceof Error) || error.message !== 'SALE_ALREADY_LINKED') return false;
      clearPayerSearch();
      setLinkError('This bill already has a linked customer. Check the bill before continuing.');
      setKhataReload((value) => value + 1);
      return true;
    }
    async function linkSelectedCustomer() {
      if (!customer || !linkKhataCustomer || !editable || linkPending) return;
      setLinkPending(true);
      setLinkError('');
      try {
        const id = await linkKhataCustomer(customer);
        setLinkedCustomer({ id, payer: customer });
        clearPayerSearch();
      } catch (error) {
        if (handleLinkConflict(error)) return;
        if (error instanceof Error && error.message === 'LOYALTY_CONSENT_REQUIRED') {
          setNeedsConsent(true);
          setSignupConsent(false);
          return;
        }
        setLinkError(
          error instanceof Error ? error.message : 'Check the bill and retry linking the customer.'
        );
      } finally {
        setLinkPending(false);
      }
    }
    const consentCustomer = needsConsent ? customer : undefined;
    // Offer a broader search only on a completed miss for a full Pakistani mobile.
    const retryByLastFour =
      loadKhataAccounts &&
      editable &&
      !blocked &&
      !queued &&
      !checkingOutcome &&
      !linkPending &&
      !signupPending &&
      !customers.length &&
      /^(?:0|(?:00|\+)?92)?3\d{9}$/.test(term.replace(/[\s()-]/g, '')) ? (
        <Button
          type="button"
          variant="outline"
          size="touch"
          className="my-2 flex h-auto min-h-11 whitespace-normal"
          onClick={() => {
            // Keep the full signup phone until the cashier edits the search again.
            startPayerSearch(customerTerm.slice(-4));
            accountField.current?.focus();
          }}
        >
          Search by last 4 digits
        </Button>
      ) : null;
    const linkedPayer =
      linkedCustomer && linkedCustomer.id === khataCustomerId
        ? linkedCustomer.payer
        : khataSignupPatient;
    const signupPatient = consentCustomer ?? (term ? null : (linkedPayer ?? null));
    const signupPatientId = signupPatient?.patientId ?? null;
    // Consent belongs to one person: a different payer must tick it again.
    useEffect(() => {
      setSignupConsent(false);
      setSignupError('');
    }, [signupPatientId]);
    const signupReady =
      khataEditable &&
      !signupPending &&
      signupConsent &&
      (signupPatient !== null ||
        (signupName.trim() !== '' && /^\+?[\d\s-]{7,20}$/.test(signupPhone.trim())));

    async function submitKhataSignup() {
      if (!signUpKhata || !signupReady) return;
      setSignupPending(true);
      setSignupError('');
      try {
        await signUpKhata(
          signupPatient
            ? {
                patientId: signupPatient.patientId,
                displayName: signupPatient.displayName,
                consentGranted: true,
              }
            : { displayName: signupName.trim(), phone: signupPhone.trim(), consentGranted: true }
        );
        clearPayerSearch();
        setKhataReload((value) => value + 1);
      } catch (error) {
        if (handleLinkConflict(error)) return;
        setSignupError(
          error instanceof Error && error.message
            ? error.message
            : 'Khata signup failed. Check the details and retry.'
        );
      } finally {
        setSignupPending(false);
      }
    }
    const submittable =
      editable &&
      !buyerInvalid &&
      !blocked &&
      !(type === 'CASH' && cashDrawerClosed) &&
      amountValid &&
      !cashShort &&
      !cashInvalid &&
      (type !== 'WALLET' || APPROVER_PIN.test(prepaidPin)) &&
      (!manual ||
        (!manualSettingsLoading &&
          !manualSettingsError &&
          Boolean(merchant) &&
          capture?.success === true &&
          (!referenceSkipped || merchant?.allowReferenceSkip === true))) &&
      (!manualCard || cardCapture?.success === true) &&
      (!bankTransfer || transferCapture?.success === true) &&
      (!isKhata ||
        (Boolean(account) &&
          !khataLoading &&
          (!overLimit ||
            (ownerOverride &&
              Boolean(overrideReason.trim()) &&
              (approvalMethod === 'PIN'
                ? Boolean(
                    form.entry && (form.codeOnly || approvers?.some((row) => row.id === approverId))
                  )
                : Boolean(password) && Boolean(reauthenticateOwner))))));

    // DEV-41: a disabled Take payment button always says why, in cashier words.
    const disabledReason = submittable
      ? null
      : buyerInvalid
        ? 'Use a plain buyer name without control or markup characters.'
        : takingPayment
          ? null // The button and the payment status already say a payment is being taken.
          : unknown
            ? 'Check the payment outcome before taking more money.'
            : state === 'idle'
              ? 'Open a bill before taking payment.'
              : state === 'loading'
                ? 'Checking the bill balance…'
                : state === 'settled'
                  ? 'This bill is already paid.'
                  : state === 'stale' || state === 'error' || !balanceKnown
                    ? 'Refresh the bill to check the balance before taking payment.'
                    : state === 'unavailable'
                      ? 'This bill is not available for payment. Add items or resume the bill.'
                      : disabled
                        ? 'Wait for the current counter action to finish before taking payment.'
                        : blocked
                          ? null // The payment lock already describes the remedy to the button.
                          : type === 'CASH' && cashDrawerClosed
                            ? null // The Cash button already shows and describes the drawer reason.
                            : prepaidShort
                              ? 'That is more than the customer’s prepaid balance.'
                              : !amountValid
                                ? amountError
                                : type === 'WALLET' && !APPROVER_PIN.test(prepaidPin)
                                  ? 'Ask the customer to enter their prepaid PIN.'
                                  : cashInvalid
                                    ? null // The cash field and payment button share the inline error.
                                    : cashShort
                                      ? copy.tender.cashShort
                                      : manual && manualSettingsLoading
                                        ? 'Loading merchant details…'
                                        : manual && (manualSettingsError || !merchant)
                                          ? 'Reload merchant details before taking payment.'
                                          : manual &&
                                              (!capture?.success ||
                                                (referenceSkipped && !merchant?.allowReferenceSkip))
                                            ? 'Enter the payer’s name and 4–6 digits of the transaction number, or skip the reference if the shop allows it.'
                                            : bankTransfer && !transferCapture?.success
                                              ? providerRef.trim() !== '' &&
                                                looksLikeCardNumber(providerRef)
                                                ? 'This looks like a card number. Enter the bank’s transfer reference instead.'
                                                : 'Enter the bank transfer reference before taking payment.'
                                              : manualCard && !cardCapture?.success
                                                ? partialSlip
                                                  ? null
                                                  : 'Enter the card reference and approval code from the terminal slip.'
                                                : khataLoading
                                                  ? 'Loading Khata accounts…'
                                                  : isKhata && !account
                                                    ? khataError
                                                      ? null
                                                      : 'Choose a family Khata account before taking payment.'
                                                    : 'A manager or owner must approve the credit limit increase first.';

    const lockReason = editable
      ? null
      : takingPayment
        ? 'Locked while payment is being recorded.'
        : unknown
          ? 'Locked until the payment outcome is confirmed.'
          : state === 'loading' || (state === 'stale' && !error)
            ? 'Locked while the bill balance is being checked.'
            : state === 'stale' || state === 'error'
              ? 'Locked until the bill balance is verified.'
              : state === 'settled'
                ? 'This bill has been paid.'
                : state === 'idle'
                  ? 'Add an item to start a bill.'
                  : state === 'unavailable'
                    ? 'This bill is unavailable for payment.'
                    : 'Locked while the counter finishes its current action.';

    function refreshAcceptedKhata() {
      if (!isKhata) return;
      form.reset();
      setOverrideReason('');
      if (!loadKhataAccounts) return;
      // Refresh through the current search so later lookups supersede this one.
      setKhataLoading(true);
      setKhataReload((value) => value + 1);
    }

    async function submitTender() {
      if (!submittable || amountMinor === null || submissionRef.current) return;
      submissionRef.current = true;
      setSubmitting(true);
      setOutcome(null);
      try {
        const pinApproval =
          isKhata && overLimit && approvalMethod === 'PIN' ? form.entry : undefined;
        // The PIN is single-use evidence for this attempt: clear it whatever the outcome.
        setApproverPin('');
        const customerPin = type === 'WALLET' ? prepaidPin : undefined;
        setPrepaidPin('');
        if (isKhata && overLimit && !pinApproval) {
          try {
            await reauthenticateOwner!(password, totp);
          } catch {
            setOutcome({
              status: 'rejected',
              message:
                'Owner or manager re-authentication failed. Check password and authentication code.',
            });
            return;
          } finally {
            setPassword('');
            setTotp('');
          }
        }
        const result = await onTender(
          {
            type,
            amountMinor,
            ...(isKhata
              ? {
                  familyAccountId: accountId,
                  ownerOverride: overLimit && ownerOverride,
                  ...(overLimit && ownerOverride ? { overrideReason: overrideReason.trim() } : {}),
                  ...(pinApproval ? { overLimitApproval: pinApproval } : {}),
                }
              : {}),
            // An untouched prefill is exact cash, which the server already assumes
            // when Cash received is absent; only a figure the cashier set is sent.
            ...(type === 'CASH' && cashReceived !== null && cashReceivedMinor !== null
              ? { cashReceivedMinor }
              : {}),
            ...(cashMemo && buyerName.trim() ? { buyerName: buyerName.trim() } : {}),
            ...(manual && capture?.success
              ? {
                  payerName: capture.data.payerName,
                  ...(capture.data.referenceSkipped
                    ? { referenceSkipped: true }
                    : { providerRef: capture.data.providerRef }),
                }
              : {}),
            ...(manualCard && cardCapture?.success ? cardCapture.data : {}),
            ...(bankTransfer && transferCapture?.success ? transferCapture.data : {}),
            ...(customerPin ? { prepaidPin: customerPin } : {}),
          },
          { amount, cashReceived: type === 'CASH' ? (cashReceived ?? '') : '' }
        );
        if (result.approvalMatches) form.reset(result.approvalMatches);
        setOutcome(result.status === 'rejected' && result.billChanged ? null : result);
        if (result.status === 'accepted') {
          refreshAcceptedKhata();
          if (changeMinor !== null && changeMinor > 0) setRecordedChangeMinor(changeMinor);
          setAmount('');
          setCashReceived(null);
          setProviderRef('');
          setPayerName('');
          setReferenceSkipped(false);
          setApprovalCode('');
        }
      } catch {
        setOutcome({
          status: 'unknown',
          message:
            'Payment outcome is unknown. Keep this bill open and ask a supervisor to check the payment before taking more money.',
        });
      } finally {
        submissionRef.current = false;
        setSubmitting(false);
      }
    }

    async function checkOutcome() {
      if (!onCheckOutcome || checkRef.current || checkingOutcome || takingPayment) return;
      checkRef.current = true;
      try {
        const result = await onCheckOutcome();
        setOutcome(result);
        if (result.status === 'accepted') {
          refreshAcceptedKhata();
          if (result.changeMinor !== undefined && result.changeMinor > 0)
            setRecordedChangeMinor(result.changeMinor);
          setAmount('');
          setCashReceived(null);
          statusRef.current?.focus();
        }
      } catch {
        setOutcome({
          status: 'unknown',
          message:
            'Payment outcome could not be checked. Keep this bill open and check again before taking more money.',
        });
      } finally {
        checkRef.current = false;
      }
    }

    const renderTenderButton = (entry: (typeof TENDER_TYPES)[number]) => {
      const active = entry.value === type;
      const methodLocked = entry.value === 'KHATA' ? !khataEditable : !editable;
      const drawerNote = entry.value === 'CASH' && cashDrawerClosed;
      return (
        <div key={entry.value} className="min-w-0 space-y-1">
          {/* Counter v2: a method card with its note. The note sits in the card but outside
              the button, so the button's name stays the method alone. */}
          <div className="relative">
            <Button
              type="button"
              variant="outline"
              data-counter-pay-method={entry.value}
              className={`h-auto min-h-14 w-full items-start justify-start gap-2.5 rounded-sm px-3 pt-2.5 pb-6 text-start text-sm font-semibold shadow-none hover:translate-y-0 active:translate-y-0 max-sm:pb-2.5 max-sm:items-center ${active ? 'border-text-strong bg-surface-sunken ring-1 ring-text-strong ring-inset' : 'border-border-default bg-surface-card hover:border-border-strong'}`}
              aria-pressed={active}
              aria-describedby={
                [methodLocked ? 'tender-method-lock' : '', drawerNote ? 'tender-cash-drawer' : '']
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              disabled={methodLocked}
              onClick={() => {
                if (active) return;
                if (isKhata) clearPayerChoice();
                // DEV-499: a wallet payer is usually the bill's patient. Offer that
                // name and send focus to the first empty field, so a wallet payment
                // is the provider button, then the transaction ID and Enter.
                const payer = isManualTender(entry.value)
                  ? (khataSignupPatient?.displayName.trim() ?? '')
                  : '';
                focusCaptureRef.current = isManualTender(entry.value)
                  ? payer
                    ? 'reference'
                    : 'payer'
                  : entry.value === 'BANK_TRANSFER'
                    ? 'reference'
                    : null;
                setType(entry.value);
                setProviderRef('');
                setPayerName(payer);
                setReferenceSkipped(false);
                setApprovalCode('');
              }}
            >
              {active ? <Check data-icon="inline-start" aria-hidden="true" /> : null}
              {entry.label}
            </Button>
            {drawerNote ? null : (
              // The card note is visual only. The button describes any lock or drawer warning.
              <span
                aria-hidden="true"
                data-counter-pay-note=""
                className="pointer-events-none absolute start-3 bottom-2 text-xs text-text-muted max-sm:hidden"
              >
                {TENDER_NOTES[entry.value]}
              </span>
            )}
          </div>
          {drawerNote ? (
            <p id="tender-cash-drawer" className="text-xs text-destructive">
              {COUNTER_CASH_DRAWER_CLOSED_MESSAGE}
            </p>
          ) : null}
        </div>
      );
    };

    // DEV-499: Enter takes payment from the panel itself (focused by F9) or from
    // a text field. Buttons, checkboxes, selects and text areas keep their own Enter.
    function takePaymentOnEnter(event: KeyboardEvent<HTMLDivElement>) {
      if (
        event.key !== 'Enter' ||
        event.nativeEvent.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const target = event.target;
      if (
        event.defaultPrevented ||
        (target instanceof HTMLElement && target.getAttribute('role') === 'combobox')
      )
        return;
      const textField =
        target instanceof HTMLInputElement &&
        !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(target.type);
      if (target !== event.currentTarget && !textField) return;
      event.preventDefault();
      if (submittable) void submitTender();
    }

    const quickCash = [
      { label: 'Exact', minor: amountValid ? amountMinor! : null },
      { label: '500', minor: 50000 },
      { label: '1000', minor: 100000 },
      { label: '5000', minor: 500000 },
    ];

    return (
      <div
        ref={ref}
        tabIndex={-1}
        className="grid min-w-0 gap-4 focus-visible:outline-none lg:grid-cols-[236px_minmax(0,1fr)_272px] lg:items-start"
        onKeyDown={takePaymentOnEnter}
      >
        {/* DEV-977 phase 2B (Counter v2, A2 and C4): methods, then the form, then the summary.
            From 1024px three columns; below, the summary leads and the methods wrap. */}
        <div data-counter-pay-methods="" className="min-w-0 lg:col-start-1 lg:row-start-1">
          <div className="space-y-1.5">
            <p
              id="tender-type-label"
              className="text-sm leading-none font-semibold text-text-strong select-none"
            >
              Payment method
            </p>

            <div
              role="group"
              aria-labelledby="tender-type-label"
              className="grid grid-cols-2 items-start gap-2 sm:grid-cols-4 lg:grid-cols-1"
            >
              {lockReason ? (
                <p className="col-span-full text-sm text-text-muted">
                  <span id="tender-method-lock">{lockReason}</span>
                  {khataEditable
                    ? signUpKhata
                      ? ' You can still select Khata to open an account.'
                      : ' You can still select Khata.'
                    : null}
                </p>
              ) : null}
              {offered.filter((entry) => entry.offer !== 'configured').map(renderTenderButton)}
              {walletOptions.length ? (
                <div
                  role="group"
                  aria-labelledby="tender-wallet-label"
                  className="col-span-full space-y-1.5 border-t border-border-subtle pt-2"
                >
                  <p id="tender-wallet-label" className="text-xs font-medium text-text-muted">
                    Wallet
                  </p>
                  <div className="grid grid-cols-2 items-start gap-2 sm:grid-cols-4 lg:grid-cols-1">
                    {walletOptions.map(renderTenderButton)}
                  </div>
                </div>
              ) : null}
            </div>
            {manualSettingsError && !manual ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-sm text-text-muted">
                  Wallet merchant details could not be loaded, so JazzCash, Easypaisa and Raast are
                  hidden.
                </p>
                {onReloadManualSettings ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 rounded-sm"
                    disabled={takingPayment || manualSettingsLoading}
                    onClick={onReloadManualSettings}
                  >
                    Reload merchant details
                  </Button>
                ) : null}
              </div>
            ) : null}
            {selected.requiresAdapter && !prepaidWallet ? (
              <p className="text-sm text-text-muted">
                A payment provider must be connected before you can use this method. Ask your
                manager if it is unavailable.
              </p>
            ) : null}
          </div>
        </div>
        <div data-counter-pay-form="" className="min-w-0 space-y-5 lg:col-start-2 lg:row-start-1">
          {/* Counter v2 A7: a payment whose outcome is not known locks the panel until it is
              checked or a manager discards it. One status line in either case, so its live
              region is never remounted. */}
          <section
            aria-labelledby={onCheckOutcome ? 'tender-unknown-heading' : undefined}
            data-counter-pay-unknown={onCheckOutcome ? '' : undefined}
            className={onCheckOutcome ? 'space-y-3 rounded-md bg-warning/10 p-4' : 'space-y-3'}
          >
            {onCheckOutcome ? (
              <h3
                id="tender-unknown-heading"
                className="flex items-center gap-2 text-base font-semibold text-text-strong"
              >
                <TriangleAlert aria-hidden="true" className="size-4.5 text-warning" />
                Payment not confirmed
              </h3>
            ) : null}
            <p
              ref={statusRef}
              tabIndex={-1}
              id="tender-status"
              role="status"
              aria-live="polite"
              className="text-sm leading-relaxed text-text-body focus-visible:outline-ring"
            >
              {takingPayment
                ? queued
                  ? 'Offline — this payment will be sent when the connection returns. Keep this bill open and do not take the money again.'
                  : 'Taking payment… Keep this bill open.'
                : checkingOutcome
                  ? 'Checking payment outcome… No payment is being sent.'
                  : (outcomeMessage ??
                    (balanceInStatus ? balanceAnnouncement : undefined) ??
                    (state === 'idle'
                      ? 'Open a bill before taking payment.'
                      : state === 'loading'
                        ? 'Checking the bill balance…'
                        : state === 'stale'
                          ? 'Refresh this bill to verify the balance before taking payment.'
                          : state === 'error'
                            ? 'The bill balance could not be verified. Retry the bill read before taking payment.'
                            : state === 'unavailable'
                              ? 'This bill is not available for payment.'
                              : ''))}
            </p>
            {onCheckOutcome ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 rounded-sm"
                disabled={checkingOutcome || takingPayment}
                aria-describedby="tender-status tender-error"
                onClick={() => void checkOutcome()}
              >
                {checkingOutcome ? 'Checking payment outcome…' : 'Check payment outcome'}
              </Button>
            ) : null}
            {onCheckOutcome && onDiscardAttempt && loadDiscardApprovers ? (
              <CounterTenderDiscard
                disabled={checkingOutcome || takingPayment}
                loadApprovers={loadDiscardApprovers}
                onDiscard={async (input) => {
                  const result = await onDiscardAttempt(input);
                  if (result.status !== 'unknown') {
                    if (result.status === 'accepted') refreshAcceptedKhata();
                    setOutcome(result);
                    setAmount('');
                    setCashReceived(null);
                    statusRef.current?.focus();
                  }
                  return result;
                }}
              />
            ) : null}
          </section>
          {!takingPayment && (state === 'error' || (state === 'stale' && Boolean(error))) ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 rounded-sm"
              onClick={onRetry}
            >
              Refresh bill
            </Button>
          ) : null}

          {balanceAnnouncement && !takingPayment && !balanceInStatus && (
            <p role="status" className="text-sm font-medium text-text-strong">
              {balanceAnnouncement}
            </p>
          )}
          {blocked ? (
            <div
              id="tender-blocked"
              role="alert"
              className="space-y-2 rounded-sm bg-destructive/10 px-3.5 py-3 text-sm text-text-body"
            >
              <StatusPill status="blocked" tone="danger" label="Payment locked" />
              <p>This bill carries an unresolved safety block. {blockedReason}</p>
            </div>
          ) : null}

          {prepaidWallet && (
            <div className="space-y-1.5">
              <p className="text-sm">
                Prepaid balance: PKR {formatMinor(prepaidBalanceMinor)}. Pay the rest with another
                tender.
              </p>

              <Label htmlFor="tender-prepaid-pin">Customer’s prepaid PIN</Label>
              <Input
                id="tender-prepaid-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={8}
                value={prepaidPin}
                onChange={(event) => setPrepaidPin(event.target.value.replace(/\D/g, ''))}
                disabled={!editable}
                className="h-11"
              />
              <p className="text-sm text-text-muted">The customer types their PIN themselves.</p>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="tender-amount">Amount</Label>
            <Input
              id="tender-amount"
              inputMode="decimal"
              autoComplete="off"
              placeholder={
                editable && balanceKnown
                  ? formatMinor(
                      prepaidWallet ? Math.min(balanceMinor, prepaidBalanceMinor) : balanceMinor
                    )
                  : undefined
              }
              value={amount}
              disabled={!editable}
              aria-invalid={state === 'ready' && amount.trim() !== '' && !amountValid}
              aria-describedby="tender-status tender-error tender-amount-help tender-amount-error"
              onChange={(event) => setAmount(event.target.value)}
              className="h-11 rounded-sm font-mono tabular-nums"
            />
            <p id="tender-amount-help" className="text-sm text-text-muted">
              Leave blank to pay the balance due. Enter a smaller amount to split payment across
              payment methods.
            </p>
            {state === 'ready' && amount.trim() !== '' && !amountValid ? (
              <p id="tender-amount-error" className="text-sm text-destructive" role="alert">
                {amountError}
              </p>
            ) : null}
            {editable && amountValid && amountMinor! < balanceMinor! ? (
              <p className="text-sm text-text-body" aria-live="polite">
                {tenders.length > 0 ? `${copy.tender.nextPayment} ${tenders.length + 1}. ` : ''}
                {copy.tender.remaining}{' '}
                <span className="font-mono tabular-nums text-text-strong">
                  {formatMinor(balanceMinor! - amountMinor!)}
                </span>
              </p>
            ) : null}
          </div>

          {cashMemo ? (
            <div className="space-y-1.5">
              <Label htmlFor="tender-buyer-name">Buyer name (cash memo, optional)</Label>
              <Input
                id="tender-buyer-name"
                autoComplete="off"
                maxLength={200}
                value={buyerName}
                aria-invalid={buyerInvalid}
                disabled={!editable}
                aria-describedby="tender-buyer-name-help"
                onChange={(event) => setBuyerDraft(event.target.value)}
                className="h-11 rounded-sm"
              />
              <p id="tender-buyer-name-help" className="text-sm text-text-muted">
                Printed on the Sindh cash memo. Optional for walk-ins.
              </p>
            </div>
          ) : null}

          {bankTransfer ? (
            <div className="space-y-3 rounded-md border border-border-default bg-surface-sunken p-4">
              <div className="flex flex-wrap items-baseline gap-1">
                <Label htmlFor="bank-transfer-reference">Transfer reference</Label>
                {!requirePaymentDetails && (
                  <span id="bank-transfer-reference-optional" className="text-sm text-text-muted">
                    (optional)
                  </span>
                )}
              </div>
              <Input
                id="bank-transfer-reference"
                ref={providerRefInput}
                className="min-h-11 font-mono"
                autoComplete="off"
                value={providerRef}
                maxLength={BANK_TRANSFER_REFERENCE_MAX_LENGTH}
                required={requirePaymentDetails}
                disabled={!editable}
                aria-invalid={providerRef !== '' && !transferCapture?.success}
                aria-describedby={
                  requirePaymentDetails
                    ? 'bank-transfer-help'
                    : 'bank-transfer-help bank-transfer-reference-optional'
                }
                onChange={(event) => setProviderRef(event.target.value)}
              />
              <p id="bank-transfer-help" className="text-sm text-text-muted">
                Enter the reference shown by the bank after confirming the transfer was received.
                You are recorded as the person who confirmed this payment. You can add a photo to
                the receipt before day close.
              </p>
            </div>
          ) : null}

          {manualCard ? (
            <div className="space-y-3 rounded-md border border-border-default bg-surface-sunken p-4">
              <p className="text-sm text-text-muted">
                Take the card on the shop’s terminal first. Enter the details from the approved
                slip; you are recorded as the person who confirmed this payment. Take JazzCash,
                Easypaisa or Raast under Wallet, not Card.
              </p>

              <div className="flex flex-wrap items-baseline gap-1">
                <Label htmlFor="manual-card-reference">
                  Card last 4 digits or terminal reference
                </Label>
                {!requirePaymentDetails && (
                  <span id="manual-card-reference-optional" className="text-sm text-text-muted">
                    (optional)
                  </span>
                )}
              </div>
              <Input
                required={requirePaymentDetails}
                id="manual-card-reference"
                className="min-h-11 font-mono"
                autoComplete="off"
                value={providerRef}
                maxLength={24}
                disabled={!editable}
                aria-invalid={
                  (partialSlip || providerRef !== '') &&
                  !MANUAL_CARD_REFERENCE.test(providerRef.trim())
                }
                aria-describedby={
                  requirePaymentDetails ? cardHelp : `${cardHelp} manual-card-reference-optional`
                }
                onChange={(event) => setProviderRef(event.target.value)}
              />
              <div className="flex flex-wrap items-baseline gap-1">
                <Label htmlFor="manual-card-approval">Approval code</Label>
                {!requirePaymentDetails && (
                  <span id="manual-card-approval-optional" className="text-sm text-text-muted">
                    (optional)
                  </span>
                )}
              </div>
              <Input
                required={requirePaymentDetails}
                id="manual-card-approval"
                className="min-h-11 font-mono"
                autoComplete="off"
                value={approvalCode}
                maxLength={12}
                disabled={!editable}
                aria-invalid={
                  (partialSlip || approvalCode !== '') &&
                  !MANUAL_CARD_APPROVAL_CODE.test(approvalCode.trim())
                }
                aria-describedby={
                  requirePaymentDetails ? cardHelp : `${cardHelp} manual-card-approval-optional`
                }
                onChange={(event) => setApprovalCode(event.target.value)}
              />
              {slipError && (
                <p id="manual-card-error" className="text-sm text-destructive" role="status">
                  {slipError}
                </p>
              )}
              <p id="manual-card-help" className="text-sm text-text-muted">
                {!requirePaymentDetails && 'Enter both slip details or leave both blank. '}
                Letters and digits only: 4–24 for the reference, 2–12 for the approval code. Never
                enter the full card number. Slip details help settle disputes. You can add a photo
                of the slip to the receipt before day close.
              </p>
            </div>
          ) : null}

          {manual ? (
            <div className="space-y-3 rounded-md border border-border-default bg-surface-sunken p-4">
              {manualSettingsLoading ? <p role="status">Loading merchant details…</p> : null}
              {manualSettingsError ? (
                <p role="alert">Merchant details could not be loaded.</p>
              ) : null}
              {!manualSettingsLoading && !manualSettingsError && !merchant ? (
                <p role="alert">
                  {type} is not enabled at this branch. Ask an administrator to enable it in
                  Finance.
                </p>
              ) : null}
              {onReloadManualSettings ? (
                <Button
                  variant="outline"
                  className="min-h-11 rounded-sm"
                  disabled={takingPayment || manualSettingsLoading}
                  onClick={onReloadManualSettings}
                >
                  Reload merchant details
                </Button>
              ) : null}
              {merchant ? (
                <>
                  <p className="font-mono text-lg tabular-nums">
                    {amountMinor === null ? 'Enter amount' : `PKR ${formatMinor(amountMinor)}`}
                  </p>
                  {merchant.destination ? (
                    <p className="break-all text-sm text-text-strong">{merchant.destination}</p>
                  ) : null}
                  {merchant.qrImageDataUrl ? (
                    <>
                      {/* Static embedded raster; no remote image requests or proxy. */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={merchant.qrImageDataUrl}
                        alt={`${type} merchant QR`}
                        className="h-56 w-full rounded-sm bg-surface-card object-contain"
                      />
                    </>
                  ) : null}
                  <p className="text-sm text-text-muted">
                    Confirm receipt in the merchant bank or wallet account before taking payment;
                    you are recorded as the person who confirmed it.
                    {merchant.qrImageDataUrl
                      ? ' This QR is static; the payer enters the amount shown.'
                      : ''}
                  </p>
                  <Label htmlFor="manual-payer-name">Payer’s name</Label>
                  <Input
                    ref={payerNameRef}
                    id="manual-payer-name"
                    className="min-h-11"
                    value={payerName}
                    maxLength={100}
                    disabled={!editable}
                    onChange={(event) => setPayerName(event.target.value)}
                  />
                  <div className="flex flex-wrap items-baseline gap-1">
                    <Label htmlFor="manual-provider-reference">
                      Transaction ID (last 4–6 digits)
                    </Label>
                    {merchant.allowReferenceSkip && (
                      <span
                        id="manual-provider-reference-optional"
                        className="text-sm text-text-muted"
                      >
                        (optional)
                      </span>
                    )}
                  </div>
                  <Input
                    ref={providerRefInput}
                    id="manual-provider-reference"
                    className="min-h-11"
                    inputMode="numeric"
                    value={providerRef}
                    maxLength={6}
                    disabled={!editable || referenceSkipped}
                    aria-invalid={
                      !referenceSkipped && providerRef !== '' && !/^\d{4,6}$/.test(providerRef)
                    }
                    aria-describedby={
                      !merchant.allowReferenceSkip
                        ? 'manual-reference-help'
                        : 'manual-reference-help manual-provider-reference-optional'
                    }
                    onChange={(event) => setProviderRef(event.target.value)}
                  />
                  <p id="manual-reference-help" className="text-sm text-text-muted">
                    {referenceSkipped
                      ? 'Reference explicitly skipped under branch policy.'
                      : 'Enter 4–6 digits from the payer’s transaction ID.'}
                  </p>
                  {merchant.allowReferenceSkip ? (
                    <Label className="flex min-h-11 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={referenceSkipped}
                        disabled={!editable}
                        onChange={(event) => {
                          setReferenceSkipped(event.target.checked);
                          setProviderRef('');
                        }}
                      />{' '}
                      Skip reference under branch policy
                    </Label>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {isKhata ? (
            <div className="space-y-3 rounded-md border border-border-default bg-surface-sunken p-4">
              <Label htmlFor="khata-account">Family Khata account</Label>
              <SelectField
                autoFocus
                ref={accountField}
                search={{
                  value: accountSearch,
                  loading: khataLoading,
                  placeholder: walkIn ? 'Name or last phone digits' : 'Search by name or phone',
                  onChange: (term) => {
                    startPayerSearch(term);
                    const phone = /^[+\d\s()-]+$/.test(term);
                    setSignupName(phone ? '' : term);
                    // Search accepts parentheses. Carry the same digits into the stricter signup field.
                    setSignupPhone(phone ? term.replace(/[()]/g, '') : '');
                  },
                }}
                id="khata-account"
                className="h-11 w-full rounded-sm border border-border-default bg-surface-card px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
                value={customers.length ? customerChoice : accountId}
                disabled={!khataEditable || linkPending || signupPending || lockWalkIn}
                onChange={(event) => {
                  if (customers.length) {
                    setCustomerChoice(event.target.value);
                    setNeedsConsent(false);
                    setSignupConsent(false);
                    setLinkError('');
                  } else {
                    clearPayerChoice();
                    setAccountId(event.target.value);
                  }
                }}
              >
                <option value="">Choose family account</option>
                {customers.map((row) => (
                  <option key={row.patientId} value={row.patientId} aria-label={row.displayName}>
                    {row.displayName}
                    {row.phone && ` · •••• ${row.phone.slice(-4)}`}
                  </option>
                ))}
                {accounts.map((row) => (
                  <option key={row.id} value={row.id} aria-label={row.displayName}>
                    {row.displayName}
                    {row.maskedPhone && ` · ${row.maskedPhone}`} · Rs{' '}
                    {formatMinor(Math.max(0, row.creditLimitMinor - row.balanceMinor))} available
                  </option>
                ))}
              </SelectField>
              {khataLoading ? <p role="status">Loading Khata ledger…</p> : null}
              {khataError ? (
                <p role="alert" id="tender-khata-error">
                  {khataError}
                </p>
              ) : null}
              {linkError ? (
                <p role="alert" className="text-sm text-destructive">
                  {linkError}
                </p>
              ) : null}
              {lockWalkIn ? (
                <p className="text-sm text-text-body">
                  A customer can only be linked before the first payment.
                </p>
              ) : needsMoreText ? (
                <p className="text-sm text-text-body">
                  Enter at least 2 characters of a name or the last digits of a phone number.
                </p>
              ) : customers.length && !consentCustomer ? (
                <>
                  <p className="text-sm text-text-body">
                    Choose a customer and link them to see their Khata accounts.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="touch"
                    disabled={!editable || !customer || linkPending}
                    onClick={() => void linkSelectedCustomer()}
                  >
                    {linkPending ? 'Linking…' : 'Link customer'}
                  </Button>
                </>
              ) : !khataLoading && !khataError && !linkError && !accounts.length ? (
                signUpKhata ? (
                  <div className="space-y-3">
                    <p className="text-sm text-text-body">
                      {consentCustomer
                        ? 'This customer needs to give loyalty consent before you can link them.'
                        : term
                          ? `No account found for '${accountSearch}'.`
                          : walkIn
                            ? 'Search for an existing customer above or sign up a new customer below.'
                            : 'No Khata account on this bill. Sign the customer up to open one.'}
                      {retryByLastFour}
                      {term && !consentCustomer && (
                        <Button
                          type="button"
                          variant="link"
                          onClick={() =>
                            document
                              .getElementById(
                                signupPatient ? 'khata-signup-consent' : 'khata-signup-name'
                              )
                              ?.focus()
                          }
                        >
                          Sign this customer up
                        </Button>
                      )}
                    </p>

                    {signupPatient ? (
                      <p className="text-sm text-text-strong">Payer: {signupPatient.displayName}</p>
                    ) : (
                      <>
                        <Label htmlFor="khata-signup-name">Customer name</Label>
                        <Input
                          id="khata-signup-name"
                          className="h-11 rounded-sm"
                          autoComplete="off"
                          value={signupName}
                          maxLength={200}
                          disabled={!khataEditable || signupPending}
                          onChange={(event) => {
                            setSignupName(event.target.value);
                            setSignupConsent(false);
                          }}
                        />
                        <Label htmlFor="khata-signup-phone">Phone</Label>
                        <Input
                          id="khata-signup-phone"
                          className="h-11 rounded-sm"
                          type="tel"
                          inputMode="tel"
                          autoComplete="off"
                          value={signupPhone}
                          maxLength={20}
                          disabled={!khataEditable || signupPending}
                          onChange={(event) => {
                            setSignupPhone(event.target.value);
                            setSignupConsent(false);
                          }}
                        />
                      </>
                    )}
                    <Label className="flex min-h-11 items-center gap-2">
                      <input
                        type="checkbox"
                        id="khata-signup-consent"
                        checked={signupConsent}
                        disabled={!khataEditable || signupPending}
                        onChange={(event) => setSignupConsent(event.target.checked)}
                      />
                      Customer consents to a Khata account and loyalty record
                    </Label>
                    <p className="text-sm text-text-muted">
                      The credit limit starts at {formatMinor(0)}. An owner must authorize any
                      higher limit.
                    </p>
                    {signupError ? (
                      <p role="alert" className="text-sm text-destructive">
                        {signupError}
                      </p>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 rounded-sm"
                      disabled={!signupReady}
                      onClick={() => void submitKhataSignup()}
                    >
                      {signupPending ? 'Opening Khata…' : 'Open Khata account'}
                    </Button>
                  </div>
                ) : (
                  <>
                    <p>Link a customer with an active family account before using Khata.</p>
                    {retryByLastFour}
                  </>
                )
              ) : null}
              {account ? (
                <div
                  data-counter-khata-limit=""
                  className="space-y-2.5 rounded-sm border border-border-subtle bg-surface-card p-3.5"
                >
                  <p className="text-sm text-text-body">
                    Due on this bill’s business date. Ledger balance{' '}
                    {formatMinor(account.balanceMinor)} · Limit{' '}
                    {formatMinor(account.creditLimitMinor)}
                  </p>
                  {/* Counter v2 B1: the limit, what is used and what is left, read from the same
                      two ledger figures. A picture only: the server still decides the limit. */}
                  <KhataLimitMeter
                    balanceMinor={account.balanceMinor}
                    limitMinor={account.creditLimitMinor}
                    chargeMinor={amountMinor}
                  />
                </div>
              ) : null}
              {overLimit ? (
                <>
                  <p
                    role="alert"
                    className="flex items-start gap-2.5 rounded-sm bg-destructive/10 px-3.5 py-3 text-sm text-destructive"
                  >
                    <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                    This charge exceeds the family credit limit. A manager or owner must give a
                    reason and approve raising the limit to{' '}
                    {formatMinor(account!.balanceMinor + amountMinor!)}.
                  </p>
                  <Label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={ownerOverride}
                      disabled={!editable}
                      onChange={(event) => setOwnerOverride(event.target.checked)}
                    />
                    Owner or manager: authorize limit increase
                  </Label>
                  {ownerOverride ? (
                    <>
                      <Label htmlFor="khata-override-reason">Reason for exceeding the limit</Label>
                      <Textarea
                        id="khata-override-reason"
                        required
                        maxLength={500}
                        value={overrideReason}
                        disabled={!editable}
                        onChange={(event) => setOverrideReason(event.target.value)}
                        className="min-h-11 rounded-sm"
                      />
                      <fieldset className="space-y-2">
                        <legend className="text-sm font-medium text-text-strong">Approval</legend>
                        <Label className="flex min-h-11 items-center gap-2">
                          <input
                            type="radio"
                            name="khata-approval-method"
                            checked={approvalMethod === 'PIN'}
                            disabled={!editable}
                            onChange={() => {
                              form.reset();
                              setApprovalMethod('PIN');
                            }}
                          />
                          Manager or owner {approvalCopy.secretName} at this till
                        </Label>
                        {reauthenticateOwner ? (
                          <Label className="flex min-h-11 items-center gap-2">
                            <input
                              type="radio"
                              name="khata-approval-method"
                              checked={approvalMethod === 'PASSWORD'}
                              disabled={!editable}
                              onChange={() => setApprovalMethod('PASSWORD')}
                            />
                            I am the only owner or manager: re-enter my password
                          </Label>
                        ) : null}
                      </fieldset>
                      {approvalMethod === 'PIN' ? (
                        <>
                          <ApprovalNames form={form}>
                            <Label htmlFor="khata-approver">Approving manager or owner</Label>
                            <select
                              id="khata-approver"
                              className="h-11 w-full rounded-md border border-border-subtle bg-surface-raised px-3 focus-visible:outline-2 focus-visible:outline-ring"
                              disabled={!editable || approvers === null || approversError}
                              value={approverId}
                              onChange={(event) => {
                                setApproverId(event.target.value);
                                setApproverPin('');
                              }}
                            >
                              <option value="">Select manager or owner</option>
                              {form.visible(approvers ?? []).map((approver) => (
                                <option key={approver.id} value={approver.id}>
                                  {approver.self ? `${approver.name} (you)` : approver.name}
                                </option>
                              ))}
                            </select>
                            {approversError ? (
                              <p role="alert" className="text-sm text-destructive">
                                Approvers could not be loaded. Untick and tick the approval box to
                                retry.
                              </p>
                            ) : approvers === null ? (
                              <p role="status">Loading approvers…</p>
                            ) : approvers.length === 0 ? (
                              <p role="status">
                                <UnavailableCounterApprover />
                              </p>
                            ) : null}
                          </ApprovalNames>
                          <Label htmlFor="khata-approver-pin">{approvalCopy.approverLabel}</Label>
                          <Input
                            id="khata-approver-pin"
                            type="password"
                            inputMode="numeric"
                            autoComplete="off"
                            maxLength={8}
                            aria-describedby="khata-approver-pin-hint"
                            value={approverPin}
                            disabled={!editable || (!form.codeOnly && !approverId)}
                            onChange={(event) =>
                              setApproverPin(event.target.value.replace(/\D/g, ''))
                            }
                            className="h-11 rounded-sm"
                          />
                          <p id="khata-approver-pin-hint" className="text-sm text-text-muted">
                            {approvalCopy.hint}
                          </p>
                          <ApprovalFallback form={form} disabled={!editable} />
                        </>
                      ) : (
                        <>
                          <Label htmlFor="khata-password">Your password (current account)</Label>
                          <Input
                            id="khata-password"
                            type="password"
                            autoComplete="current-password"
                            value={password}
                            disabled={!editable}
                            onChange={(event) => setPassword(event.target.value)}
                            className="h-11 rounded-sm"
                          />
                          <Label htmlFor="khata-totp">
                            Authentication or recovery code (if enabled)
                          </Label>
                          <Input
                            id="khata-totp"
                            autoComplete="one-time-code"
                            value={totp}
                            disabled={!editable}
                            onChange={(event) => setTotp(event.target.value)}
                            className="h-11 rounded-sm"
                          />
                        </>
                      )}
                    </>
                  ) : null}
                </>
              ) : null}
              {account && statementFailedFor === account.id ? (
                <p role="alert" className="text-sm text-destructive">
                  Statement unavailable. Allow pop-ups and retry after refreshing the bill.
                </p>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="min-h-11 rounded-sm"
                disabled={
                  !account || statementPending || takingPayment || unknown || !printKhataStatement
                }
                onClick={async () => {
                  if (!account || !printKhataStatement) return;
                  setStatementPending(true);
                  // A late print must never clear or replace a subsequent lookup denial.
                  setStatementFailedFor(null);
                  try {
                    await printKhataStatement(account.id);
                  } catch {
                    setStatementFailedFor(account.id);
                  } finally {
                    setStatementPending(false);
                  }
                }}
              >
                {statementPending ? 'Loading statement…' : 'Print Khata statement'}
              </Button>
            </div>
          ) : null}

          {type === 'CASH' ? (
            <div className="space-y-1.5">
              <Label htmlFor="tender-cash-received">Cash received</Label>
              <Input
                id="tender-cash-received"
                inputMode="decimal"
                autoComplete="off"
                value={cashText}
                disabled={!editable}
                aria-invalid={cashShort || cashInvalid || undefined}
                aria-describedby="tender-status tender-error tender-cash-error"
                onChange={(event) => setCashReceived(event.target.value)}
                className="h-11 rounded-sm font-mono tabular-nums"
              />
              <div role="group" aria-label="Quick cash" className="flex flex-wrap gap-2">
                {quickCash.map((option) => (
                  <Button
                    key={option.label}
                    type="button"
                    variant="outline"
                    className="min-h-11 rounded-full px-3.5 font-semibold tabular-nums shadow-none hover:translate-y-0 active:translate-y-0"
                    disabled={
                      !editable ||
                      !amountValid ||
                      option.minor === null ||
                      option.minor < amountMinor!
                    }
                    onClick={() => setCashReceived(formatMinor(option.minor!))}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
              {cashInvalid ? (
                <p id="tender-cash-error" className="text-sm text-destructive" role="alert">
                  {cashError}
                </p>
              ) : cashShort ? (
                <p id="tender-cash-error" className="text-sm text-destructive" role="alert">
                  {copy.tender.cashShort}
                </p>
              ) : changeMinor !== null ? (
                <p
                  data-counter-change=""
                  className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-md bg-success/10 px-4 py-3.5 text-sm font-semibold text-success"
                  aria-live="polite"
                >
                  <span>Change</span>
                  <span className="text-[32px] leading-tight font-semibold tracking-[-0.02em] tabular-nums">
                    {formatMinor(changeMinor)}
                  </span>
                </p>
              ) : null}
            </div>
          ) : null}

          <p
            id="tender-error"
            className="text-sm text-destructive empty:hidden"
            role={error ? 'alert' : undefined}
          >
            {error && !displayedOutcome?.message.includes(error) ? error : null}
          </p>

          {disabledReason ? (
            <p id="tender-disabled-reason" className="text-sm text-text-muted">
              {disabledReason}
            </p>
          ) : null}
          <Button
            type="button"
            className="min-h-12 w-full rounded-sm"
            disabled={!submittable}
            aria-describedby={[
              'tender-status tender-error',
              blocked ? 'tender-blocked' : '',
              type === 'CASH' && cashDrawerClosed ? 'tender-cash-drawer' : '',
              cashInvalid ? 'tender-cash-error' : '',
              partialSlip ? 'manual-card-error' : '',
              isKhata && !account && khataError ? 'tender-khata-error' : '',
              disabledReason ? 'tender-disabled-reason' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => void submitTender()}
          >
            {takingPayment ? 'Taking payment…' : 'Take payment'}
          </Button>
        </div>
        <section
          aria-label="Payment summary"
          data-counter-pay-summary=""
          className="grid min-w-0 gap-3 rounded-md bg-surface-sunken p-4 max-lg:order-first lg:col-start-3 lg:row-start-1"
        >
          {tenders.length > 0 ? (
            // DEV-977 phase 3 (Counter v2 A2): what the bill has taken so far, added up from the
            // payments the server recorded, above the list it sums. Nothing is worked out here
            // beyond that sum; the balance below is still the server's.
            <div
              role="group"
              aria-label={copy.tender.paidSoFar}
              data-counter-paid-so-far=""
              className="grid gap-2"
            >
              <p className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-mono text-xs tracking-wide text-text-muted uppercase">
                  {copy.tender.paidSoFar}
                </span>
                <span className="font-mono text-[15px] font-semibold tabular-nums text-text-strong">
                  {formatMinor(tenders.reduce((sum, tender) => sum + tender.amountMinor, 0))}
                </span>
              </p>
              <ol aria-label={copy.tender.payments} className="grid gap-1.5">
                {tenders.map((tender, index) => (
                  <li
                    key={tender.tenderId}
                    className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-sm bg-surface-card px-3 py-2 text-[13px]"
                  >
                    <span className="text-text-body">
                      {index + 1}.{' '}
                      {tender.type === 'CREDIT' || tender.type === 'KHATA'
                        ? 'Khata'
                        : (TENDER_TYPES.find((entry) => entry.value === tender.type)?.label ??
                          tender.type)}{' '}
                      · Recorded
                    </span>
                    <span className="font-mono tabular-nums text-text-strong">
                      {formatMinor(tender.amountMinor)}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="space-y-2">
              <span className="block font-mono text-xs tracking-wide text-text-muted uppercase">
                {copy.tender.balance}
              </span>
              <span className="block text-[28px] leading-tight font-semibold tracking-[-0.02em] tabular-nums text-text-strong lg:text-[34px]">
                {balanceKnown && (state === 'ready' || state === 'settled') && !unknown
                  ? formatMinor(balanceMinor)
                  : 'Unavailable'}
              </span>
            </p>
            <div className="flex flex-col items-end gap-2">
              <span className="font-mono text-xs text-text-muted">PKR</span>
              {state === 'settled' && balanceMinor === 0 && !unknown && !takingPayment ? (
                <StatusPill status="settled" tone="success" label="Settled" />
              ) : null}
            </div>
          </div>

          <CounterChangeDue minor={confirmedChangeMinor ?? recordedChangeMinor} />

          <p className="min-h-8 text-xs text-text-muted" aria-live="polite">
            {lockReason}
          </p>
          {summaryExtra}
        </section>
      </div>
    );
  }
);
