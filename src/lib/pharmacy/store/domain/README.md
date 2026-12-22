# Pharmacy shop domain setup

This is an unmounted owner preview. Each call to `createDomainSetupPreview` creates an isolated,
in-memory set of claims for synthetic tests. Nothing is saved across instances. The shop stays off.
There is no DNS lookup, provider job, certificate request or public route.

## Record and statuses for the existing guide

The only sample record is **TXT** at `_devfathom-verification.<canonical-host>`. Its value is the
current claim's 32-character, case-sensitive base64url challenge. The preview accepts exactly one
answer, with up to 32 chunks joined in order. It rejects multiple answers. Never publish the sample
record. There is no supported traffic record, CNAME target, A or AAAA address, TTL, propagation
estimate or certificate timeline in this step.

Use one bare ASCII hostname per shop. Case and a single final dot are normalized. The preview
allows at most 63 characters per label and 229 in the canonical host so the TXT name fits. A URL,
port, wildcard, IP address, local name, platform host, shared host, default host or product subdomain
cannot be claimed. An apex and a subdomain are different names. Neither implies the other.

| Owner status    | Meaning and next action                                                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCONNECTED`  | No claim. Prepare a domain. `INVALID_HOST` means change the input. `DOMAIN_UNAVAILABLE` covers unknown availability or a conflict without identifying the other owner.  |
| `TXT_PENDING`   | The challenge is new or there is no answer. Check the sample TXT record.                                                                                                |
| `TXT_MISMATCH`  | The sample answer is ambiguous or does not match. Correct the sample and check again.                                                                                   |
| `HTTPS_PENDING` | Only the TXT challenge matched. HTTPS is unconfirmed. There is no ready or live state.                                                                                  |
| `UNAVAILABLE`   | Access, identity, command, claim version or host evidence failed a check, or the request outcome is unknown. Reload with fresh owner scope. No claim details are shown. |

**Rollback.** Confirming disconnect removes the current claim immediately and leaves DNS and the
shop identity untouched. A reconnect gets a new claim ID and challenge. Old checks, answers and
disconnect requests cannot authorize the replacement. A lost response requires a fresh read.

## Integration boundary

- The existing organization domain actions enqueue real provisioning. The workspace resolver
  accepts verified organization domains independent of kind. Do not use those actions or create a
  verified workspace domain as a shortcut for a shop.
- A future authenticated settings adapter must recheck the live pharmacy owner, lifecycle and
  support-session restrictions on every read and command. Load the existing disabled
  `PharmacyShop` under tenant RLS. Supply `DomainScope` from that server context, or null on
  denial. Neither the organization ID nor the shop key comes from the browser.
- Initialize `DomainSetupPanel` with the result of `manage(scope, { action: 'read' })`. Remount
  when the owner or tenant changes. Its `submitAction` accepts only a strict `DomainCommand`
  and returns the current `DomainView`. Connect takes a host. Check and disconnect take the
  current claim ID. Disconnect also requires explicit confirmation.
- The fixture supplies canonical host availability and TXT answers separately. Only mark a name
  available after excluding all workspace domains and deployments. A real implementation needs
  atomic, durable uniqueness across shops and all host owners, tenant isolation, fresh verification
  and independent HTTPS evidence. The in-memory fixture cannot enforce those guarantees across
  processes.
- `inspectHost` is private diagnostics. It returns null unless the exact host, tenant, disabled
  shop, current availability and checked TXT match. Even then it returns only the host,
  `HTTPS_PENDING` and `publicAccess: false`. Public routing and owner activation remain separate
  work. Never fall back to the default organization.
