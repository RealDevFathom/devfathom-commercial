'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Check, Copy, Eye, Globe, Search, Store } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import type {
  ShopChange,
  ShopSaveResult,
  ShopSettings,
} from '@/lib/pharmacy/store/catalog/settings';

type Medicines = ShopSettings['hidden'];
type Props = {
  initial: ShopSettings;
  pharmacyName: string;
  address: string | null;
  demo: boolean;
  onboarding: boolean;
  phoneReady: boolean;
  uploadsReady: boolean;
  families: { value: string; label: string }[];
  saveAction: (change: ShopChange) => Promise<ShopSaveResult>;
  searchAction: (shopKey: string, term: string, page: number) => Promise<Medicines | null>;
};
function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
}

function StoreAddress({ address, enabled }: { address: string | null; enabled: boolean }) {
  const [copy, setCopy] = useState('');
  return (
    <SectionCard
      title="Store address"
      actions={
        <StatusPill
          status={enabled ? 'Published' : 'Private'}
          tone={enabled ? 'success' : 'neutral'}
        />
      }
    >
      <p className="text-text-muted">
        {enabled
          ? 'Anyone with the link can browse the selected branches. Customers sign in by phone to order.'
          : 'Your pharmacy already has a store. Only the owner can preview it until you publish.'}
      </p>
      {address ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-56 rounded-sm bg-surface-sunken p-3 text-sm wrap-anywhere">
            {address}
          </div>
          <Button
            type="button"
            variant="outline"
            size="touch"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(address);
                setCopy('Link copied.');
              } catch {
                setCopy('Select the address above to copy it.');
              }
            }}
          >
            <Copy aria-hidden />
            Copy link
          </Button>
          {enabled && (
            <a
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
              href={address}
              target="_blank"
              rel="noreferrer"
            >
              <Globe aria-hidden />
              Open store
            </a>
          )}
        </div>
      ) : (
        <p className="mt-3 text-warning">
          The hosted address is unavailable on this workspace. You can still preview your store.
        </p>
      )}
      <span role="status" className="text-text-muted">
        {copy}
      </span>
      <details className="mt-3 border-t border-border-subtle pt-2">
        <summary className="min-h-11 cursor-pointer py-3 font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring">
          Use your own domain
        </summary>
        <ol className="list-decimal space-y-2 pl-5 text-text-muted">
          <li>
            Purchase a domain through your preferred registrar. Pick a separate address for the
            store, such as shop.example.com.
          </li>
          <li>
            After publishing, test the store link in a private browser. If your registrar offers
            HTTPS forwarding, forward the shop address to the full store link, including its path.
          </li>
          <li>
            Use a standard redirect without masking. Check that the right pharmacy opens on a phone.
            Remove forwarding at the registrar to disconnect it.
          </li>
        </ol>
        <p className="mt-3 text-text-muted">
          Forwarding shows the hosted address after the redirect. Keeping your domain in the address
          bar is not supported yet. Leave workspace and email DNS records unchanged.
        </p>
      </details>
    </SectionCard>
  );
}

function HiddenProducts({
  hidden,
  shopKey,
  onChange,
  searchAction,
}: {
  hidden: Medicines;
  shopKey: string;
  onChange: (value: Medicines) => void;
  searchAction: Props['searchAction'];
}) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Medicines | null>(null);
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const term = q.trim();
  useEffect(() => {
    if (term.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const found = await searchAction(shopKey, term, page);
        if (cancelled) return;
        if (found) setResults(found);
        else setError(true);
      } catch {
        if (!cancelled) setError(true);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, retry, searchAction, shopKey, page]);
  const searching = term.length >= 2;
  function turnPage(value: number) {
    setResults(null);
    setError(false);
    setPage(value);
  }
  const items = searching ? (results?.slice(0, 12) ?? []) : hidden;
  return (
    <SectionCard
      title="Hidden products"
      actions={<StatusPill status={hidden.length + ' hidden'} />}
    >
      <Label htmlFor="hide-search">Find a medicine or brand to hide</Label>
      <div className="relative mt-2">
        <Search aria-hidden className="absolute top-3.5 left-3 size-4 text-text-muted" />
        <Input
          id="hide-search"
          type="search"
          maxLength={80}
          autoComplete="off"
          className="h-11 rounded-control pl-10"
          value={q}
          onChange={(e) => {
            const value = e.target.value;
            if (value.trim() !== term) {
              turnPage(1);
            }
            setQ(value);
          }}
        />
      </div>
      <p role="status" className="mt-2 text-text-muted">
        {!searching
          ? 'Type at least two characters. Hiding a product removes every pack from this store.'
          : error
            ? 'Search is unavailable. Your selections are unchanged.'
            : !results
              ? 'Searching…'
              : !results.length
                ? 'No matching products.'
                : results.length === 1 && page === 1
                  ? '1 match'
                  : 'Showing ' +
                    ((page - 1) * 12 + 1) +
                    '–' +
                    ((page - 1) * 12 + items.length) +
                    ' matching products'}
      </p>
      {error && (
        <Button
          type="button"
          variant="outline"
          size="touch"
          onClick={() => {
            setError(false);
            setRetry((n) => n + 1);
          }}
        >
          Retry search
        </Button>
      )}
      <ul key={page} className="mt-2 max-h-80 divide-y divide-border-subtle overflow-auto">
        {items.map((item) => {
          const excluded = hidden.some((h) => h.id === item.id);
          return (
            <li key={item.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 font-medium wrap-anywhere">
                <span>{item.productName}</span>
                {item.brandName && item.brandName !== item.productName && (
                  <span className="block text-text-muted">{item.brandName}</span>
                )}
                <span className="block text-xs text-text-muted">
                  {item.manufacturer ? item.manufacturer + ' · ' : ''}Ref {item.id}
                </span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="touch"
                aria-label={(excluded ? 'Show ' : 'Hide ') + item.productName}
                onClick={() =>
                  onChange(excluded ? hidden.filter((h) => h.id !== item.id) : [...hidden, item])
                }
              >
                {excluded ? 'Show' : 'Hide'}
              </Button>
            </li>
          );
        })}
      </ul>
      {searching && (page > 1 || (results?.length ?? 0) > 12) && (
        <div className="flex flex-wrap gap-2 pt-3">
          {page > 1 && (
            <Button type="button" variant="outline" size="touch" onClick={() => turnPage(page - 1)}>
              Previous products
            </Button>
          )}
          {(results?.length ?? 0) > 12 && (
            <Button type="button" variant="outline" size="touch" onClick={() => turnPage(page + 1)}>
              Next products
            </Button>
          )}
        </div>
      )}
    </SectionCard>
  );
}

export function StoreSettings({
  initial,
  address,
  pharmacyName,
  demo,
  onboarding,
  phoneReady,
  uploadsReady,
  families,
  saveAction,
  searchAction,
}: Props) {
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  function edit(change: Partial<ShopSettings>) {
    setDraft({ ...draft, ...change });
    setNotice(null);
    setConfirm(false);
  }
  async function save(enabled: boolean) {
    if (busy || demo) return;
    setBusy(true);
    setNotice(null);
    try {
      const { revision, shopKey } = saved;
      const takeOffline = saved.enabled && !enabled;
      const res = await saveAction(
        takeOffline
          ? { revision, shopKey, enabled: false, takeOffline: true }
          : {
              revision,
              shopKey,
              branchIds: draft.branchIds,
              shopName: draft.shopName,
              hiddenFamilies: draft.hiddenFamilies,
              hiddenMedicineIds: draft.hidden.map((h) => h.id),
              enabled,
              confirmPublish: confirm,
            }
      );
      if (!res.saved) {
        setNotice({ ok: false, message: res.message });
        return;
      }
      const next = takeOffline
        ? { ...saved, revision: res.revision, enabled }
        : { ...draft, shopName: draft.shopName.trim(), revision: res.revision, enabled };
      setSaved(next);
      setDraft(
        takeOffline && draft !== saved ? { ...draft, revision: res.revision, enabled } : next
      );
      setConfirm(false);
      setNotice({
        ok: true,
        message: enabled
          ? 'Store published. Customers can now place orders.'
          : saved.enabled
            ? 'Store taken offline.'
            : 'Private settings saved.',
      });
    } catch {
      setNotice({
        ok: false,
        message: 'Could not confirm the save. Reload to check the current settings.',
      });
    } finally {
      setBusy(false);
    }
  }
  const changed = draft !== saved;
  const noBranches = !draft.branchIds.length;
  return (
    <div className="space-y-6 text-sm text-text-body">
      <PageHeader
        eyebrow="Pharmacy settings"
        heading="Online store"
        description="Show customers the packs, current prices and stock at your selected branches."
        actions={
          saved.branchIds.length > 0 && (
            <Link
              className={buttonVariants({ size: 'touch', variant: 'outline' })}
              prefetch={false}
              href="/pharmacy/settings/online-store/preview"
            >
              <Eye aria-hidden />
              Preview saved store
            </Link>
          )
        }
      />
      <StoreAddress address={address} enabled={saved.enabled} />
      {demo && <p role="status">This demo is for preview only. Store settings cannot be saved.</p>}
      <fieldset disabled={busy || demo} className="min-w-0 space-y-5">
        <legend className="sr-only">Catalogue settings</legend>
        <div className="grid items-start gap-5 xl:grid-cols-2">
          <div className="min-w-0 space-y-5">
            <SectionCard title="Store details">
              <Label htmlFor="shop-name">Store name</Label>
              <Input
                id="shop-name"
                className="mt-2 h-11 rounded-control"
                placeholder={pharmacyName}
                maxLength={90}
                value={draft.shopName}
                onChange={(e) => edit({ shopName: e.target.value })}
              />
              <p className="mt-2 text-text-muted wrap-anywhere">
                Leave blank to use {pharmacyName}.
              </p>
            </SectionCard>
            <SectionCard title="Online branches">
              <p className="mb-3 text-text-muted">
                Each branch shows only its own available stock. Customers choose one branch at a
                time.
              </p>
              {draft.branches.length === 0 ? (
                <p role="status">Add an active branch to start your catalogue.</p>
              ) : (
                draft.branches.map((branch) => (
                  <Label
                    key={branch.id}
                    className="min-h-11 cursor-pointer gap-3 py-2 leading-normal wrap-anywhere"
                  >
                    <Checkbox
                      checked={draft.branchIds.includes(branch.id)}
                      onCheckedChange={() =>
                        edit({ branchIds: toggle(draft.branchIds, branch.id) })
                      }
                    />
                    {branch.name}
                  </Label>
                ))
              )}
            </SectionCard>
          </div>
          <div className="min-w-0 space-y-5">
            <SectionCard title="Visible categories">
              <p className="mb-3 text-text-muted">
                Uncheck a category to remove it from search and product links.
              </p>
              {families.map((family) => (
                <Label key={family.value} className="min-h-11 cursor-pointer gap-3">
                  <Checkbox
                    checked={!draft.hiddenFamilies.includes(family.value)}
                    onCheckedChange={() =>
                      edit({ hiddenFamilies: toggle(draft.hiddenFamilies, family.value) })
                    }
                  />
                  {family.label}
                </Label>
              ))}
            </SectionCard>
            <HiddenProducts
              hidden={draft.hidden}
              shopKey={draft.shopKey}
              searchAction={searchAction}
              onChange={(hidden) => edit({ hidden })}
            />
          </div>
        </div>
        <SectionCard title="Store visibility">
          <p className="text-text-muted">
            Customers verify their phone on WhatsApp and pay cash on collection or delivery. A
            pharmacist must approve prescriptions for marked items. Stock is reserved when staff
            accept an order.
          </p>
          {!demo && !phoneReady && (
            <p className="mt-2 text-warning">
              Customers can browse, but checkout needs WhatsApp sign-in. Ask your platform
              administrator to connect this pharmacy’s approved sign-in template.
            </p>
          )}
          {!demo && !uploadsReady && (
            <p className="mt-2 text-warning">
              Prescription orders need private file storage. Ask your platform administrator to
              connect it before accepting prescription orders.
            </p>
          )}
          {noBranches && (
            <p className="mt-2 text-warning">Select a branch to preview or publish.</p>
          )}
          {onboarding && (
            <p className="mt-2 text-warning">Complete pharmacy setup before publishing.</p>
          )}
          {changed && (
            <p className="mt-2 font-medium">
              Unsaved changes. Preview uses the last saved settings.
            </p>
          )}
          {confirm && (
            <p className="mt-3 font-semibold" role="alert">
              {saved.enabled
                ? 'Take the store offline? All public listings will close. Draft changes will stay unsaved.'
                : 'Show prices and stock to anyone with the link and open the selected branches for orders?'}
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            {!confirm && (
              <Button
                size="touch"
                type="button"
                disabled={saved.enabled && noBranches}
                onClick={() => save(saved.enabled)}
              >
                <Check aria-hidden />
                {busy ? 'Saving…' : saved.enabled ? 'Save live changes' : 'Save privately'}
              </Button>
            )}
            {confirm ? (
              <>
                <Button
                  type="button"
                  variant={saved.enabled ? 'destructive' : 'default'}
                  size="touch"
                  onClick={() => save(!saved.enabled)}
                >
                  {busy ? 'Saving…' : saved.enabled ? 'Confirm offline' : 'Confirm publication'}
                </Button>
                <Button
                  variant="outline"
                  type="button"
                  size="touch"
                  onClick={() => setConfirm(false)}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant={saved.enabled ? 'destructive' : 'outline'}
                size="touch"
                disabled={
                  demo || busy || (!saved.enabled && (!address || noBranches || onboarding))
                }
                onClick={() => {
                  setNotice(null);
                  setConfirm(true);
                }}
              >
                <Store aria-hidden />
                {saved.enabled ? 'Take offline' : 'Publish store'}
              </Button>
            )}
          </div>
          {notice && (
            <p
              className={notice.ok ? 'mt-3 text-success' : 'mt-3 text-destructive'}
              role={notice.ok ? 'status' : 'alert'}
            >
              {notice.message}
            </p>
          )}
        </SectionCard>
      </fieldset>
    </div>
  );
}
