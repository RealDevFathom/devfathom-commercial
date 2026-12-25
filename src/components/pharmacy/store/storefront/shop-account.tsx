import { ClipboardList, LogOut, RefreshCw } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { StatusPill } from '@/components/ui/status-pill';
import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';

export type ShopScope = { shopKey: string; branchId: string; revision: number };
export type ShopOrder = {
  id: string;
  status: string;
  fulfillment: 'COLLECT' | 'DELIVER';
  totalMinor: number;
  createdAt: string;
  prescriptionNeeded: boolean;
};

export class ShopError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export async function postShop(path: string, body: FormData | object) {
  const multipart = body instanceof FormData;
  const response = await fetch('/api/pharmacy/shop/' + path, {
    method: 'POST',
    cache: 'no-store',
    // Send only the origin for the shop's CSRF check, never search terms or a product path.
    mode: 'same-origin',
    referrerPolicy: 'strict-origin',
    redirect: 'error',
    headers: multipart ? undefined : { 'Content-Type': 'application/json' },
    body: multipart ? body : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new ShopError(typeof data?.error === 'string' ? data.error : '', response.status);
  }
  return data;
}

function session(
  { shopKey, branchId }: ShopScope,
  action: 'status' | 'start' | 'verify' | 'signOut',
  details = {}
) {
  return postShop('session', { shopKey, branchId, action, ...details });
}

const fallback = 'Could not reach the pharmacy. Check your connection and try again.';

// Focus the heading when a new step mounts, without opening a phone keyboard.
export function focusStep(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function SignIn({ scope, onVerified }: { scope: ShopScope; onVerified: () => void }) {
  const [phone, setPhone] = useState('');
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  return (
    <form
      key={sent ? 'code' : 'phone'}
      className="space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        setError('');
        const fields = new FormData(event.currentTarget);
        try {
          const result = sent
            ? await session(scope, 'verify', {
                phone: phone.trim(),
                displayName: String(fields.get('displayName')).trim(),
                otp: fields.get('otp'),
              })
            : await session(scope, 'start', { phone: phone.trim() });
          if (!result.ok) throw new Error();
          if (sent) onVerified();
          else setSent(true);
        } catch (cause) {
          setError((cause instanceof ShopError && cause.message) || fallback);
        } finally {
          setPending(false);
        }
      }}
    >
      <h3 ref={focusStep} tabIndex={-1} className="text-lg font-semibold tracking-tight">
        {sent ? 'Verify your phone' : 'Sign in by phone'}
      </h3>
      {sent ? (
        <>
          <p role="status">Enter the six-digit code sent to {phone} on WhatsApp.</p>
          <div className="space-y-2">
            <Label htmlFor="shop-otp">Verification code</Label>
            <Input
              id="shop-otp"
              name="otp"
              required
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="one-time-code"
              disabled={pending}
              aria-invalid={!!error}
              aria-describedby={error ? 'sign-in-error' : undefined}
              className="h-11 rounded-control! font-mono tracking-widest"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="shop-name">Full name</Label>
            <Input
              id="shop-name"
              name="displayName"
              required
              pattern=".*\S.*"
              maxLength={100}
              autoComplete="name"
              disabled={pending}
              className="h-11 rounded-control!"
            />
          </div>
        </>
      ) : (
        <>
          <p>New and returning customers can get a one-time code on WhatsApp.</p>
          <div className="space-y-2">
            <Label htmlFor="shop-phone">Phone number</Label>
            <Input
              id="shop-phone"
              type="tel"
              required
              minLength={8}
              maxLength={32}
              autoComplete="tel"
              disabled={pending}
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              aria-invalid={!!error}
              aria-describedby={error ? 'sign-in-error' : undefined}
              className="h-11 rounded-control!"
            />
          </div>
        </>
      )}
      {error && (
        <p role="alert" id="sign-in-error" className="text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" size="touch" disabled={pending} className="w-full">
        {sent
          ? pending
            ? 'Verifying…'
            : 'Verify and sign in'
          : pending
            ? 'Sending…'
            : 'Send code'}
      </Button>
      {sent && (
        <Button
          type="button"
          variant="outline"
          size="touch"
          className="w-full"
          disabled={pending}
          onClick={() => {
            setSent(false);
            setError('');
          }}
        >
          Change number or resend
        </Button>
      )}
    </form>
  );
}

type Account =
  | { state: 'checking' }
  | { state: 'failed'; message: string }
  | { state: 'signedOut'; message?: string }
  | { state: 'signedIn'; orders: ShopOrder[] };

export function ShopAccount({
  scope,
  busy = false,
  onSignedOut,
  children,
}: {
  scope: ShopScope;
  busy?: boolean;
  onSignedOut?: () => void;
  children: (orders: ShopOrder[], refresh: () => void, expire: () => void) => ReactNode;
}) {
  const [account, setAccount] = useState<Account>({ state: 'checking' });
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState('');
  const { shopKey, branchId, revision } = scope;

  useEffect(() => {
    if (account.state !== 'checking') return;
    let active = true;
    session({ shopKey, branchId, revision }, 'status')
      .then((result) => {
        if (!active) return;
        if (result.signedIn === false) setAccount({ state: 'signedOut' });
        else if (result.signedIn && Array.isArray(result.orders))
          setAccount({ state: 'signedIn', orders: result.orders });
        else setAccount({ state: 'failed', message: fallback });
      })
      .catch((cause) => {
        if (!active) return;
        if (cause instanceof ShopError && cause.status === 401) setAccount({ state: 'signedOut' });
        else
          setAccount({
            state: 'failed',
            message: (cause instanceof ShopError && cause.message) || fallback,
          });
      });
    return () => {
      active = false;
    };
  }, [account.state, shopKey, branchId, revision]);

  function refresh() {
    setError('');
    setAccount({ state: 'checking' });
  }
  function expire() {
    setAccount({ state: 'signedOut', message: 'Your session expired. Sign in again to continue.' });
  }

  if (account.state === 'checking') return <p role="status">Checking your account…</p>;
  if (account.state === 'failed')
    return (
      <>
        <p role="alert" className="text-destructive">
          {account.message}
        </p>
        <Button size="touch" onClick={refresh}>
          Try again
        </Button>
      </>
    );
  if (account.state === 'signedOut')
    return (
      <>
        {account.message && <p role="status">{account.message}</p>}
        <SignIn scope={scope} onVerified={refresh} />
      </>
    );
  return (
    <>
      <fieldset className="min-w-0 space-y-4" disabled={signingOut}>
        <legend className="sr-only">Your orders</legend>
        {children(account.orders, refresh, expire)}
      </fieldset>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button
        size="touch"
        variant="ghost"
        className="w-full"
        disabled={busy || signingOut}
        onClick={async () => {
          setSigningOut(true);
          setError('');
          try {
            const result = await session(scope, 'signOut');
            if (!result.ok) throw new Error();
            setAccount({ state: 'signedOut', message: 'You’re signed out.' });
            onSignedOut?.();
          } catch {
            setError('Could not confirm sign-out. Try again.');
          } finally {
            setSigningOut(false);
          }
        }}
      >
        <LogOut aria-hidden />
        {signingOut ? 'Signing out…' : 'Sign out'}
      </Button>
    </>
  );
}

const statuses: Record<string, string> = {
  ACCEPTED: 'Accepted',
  PACKING: 'Packing',
  READY_FOR_COLLECTION: 'Ready for pickup',
  OUT_FOR_DELIVERY: 'Out for delivery',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Expired',
  RETURNED: 'Returned',
  REJECTED: 'Declined',
};

export function OrderSummary({ order, currency }: { order: ShopOrder; currency: string }) {
  const pending = order.status === 'PENDING' || order.status === 'PROPOSED';
  const label = pending
    ? order.prescriptionNeeded
      ? 'Waiting for pharmacist'
      : 'Waiting for pharmacy'
    : (statuses[order.status] ?? 'Contact the pharmacy');
  return (
    <div className="space-y-2">
      <StatusPill
        status={order.status}
        label={label}
        tone={pending ? 'warning' : undefined}
        className="max-w-full whitespace-normal"
      />
      <p className="font-mono text-xs">Order {order.id}</p>
      <div className="flex flex-wrap justify-between gap-2">
        <span>{order.fulfillment === 'COLLECT' ? 'Cash on collection' : 'Cash on delivery'}</span>
        <strong className="tabular-nums">{formatOrderMoney(order.totalMinor, currency)}</strong>
      </div>
      <time dateTime={order.createdAt} className="text-xs text-text-muted">
        {new Date(order.createdAt).toLocaleString()}
      </time>
      {pending && <p>Stock is reserved only when the pharmacy accepts your order.</p>}
      {order.status === 'REJECTED' && <p>Contact the pharmacy before ordering again.</p>}
    </div>
  );
}

export function MyOrders({
  scope,
  branch,
  currency,
}: {
  scope: ShopScope;
  branch: string;
  currency: string;
}) {
  return (
    <Sheet>
      <SheetTrigger render={<Button size="touch" variant="outline" />}>
        <ClipboardList aria-hidden /> My orders
      </SheetTrigger>
      <SheetContent className="gap-0 overflow-y-auto wrap-anywhere data-[side=right]:w-full [&>button]:size-11">
        <SheetHeader className="gap-2 border-b border-border-subtle pr-16">
          <SheetTitle className="text-xl font-semibold">My orders</SheetTitle>
          <SheetDescription>{branch}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-4">
          <ShopAccount scope={scope}>
            {(orders, refresh) => (
              <>
                <Button size="touch" variant="outline" onClick={refresh}>
                  <RefreshCw aria-hidden />
                  Refresh status
                </Button>
                {orders.length ? (
                  <ul className="divide-y divide-border-subtle">
                    {orders.map((order) => (
                      <li className="py-4" key={order.id}>
                        <OrderSummary order={order} currency={currency} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p role="status">No orders at this branch yet.</p>
                )}
              </>
            )}
          </ShopAccount>
        </div>
      </SheetContent>
    </Sheet>
  );
}
