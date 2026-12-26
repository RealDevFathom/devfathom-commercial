import 'server-only';

import { createHmac, randomBytes, randomInt } from 'node:crypto';
import {
  hashPortalOtp,
  hashPortalSecret,
  portalCodeMessage,
  portalCodeSender,
  portalOtpMatches,
  PORTAL_OTP_MAX_ATTEMPTS,
  PORTAL_OTP_TTL_MS,
} from '@/lib/pharmacy/customer-portal';
import { portalWhatsAppReady } from '@/lib/pharmacy/portal-delivery';
import { normalizeWhatsAppNumber, phoneLast4 } from '@/lib/pharmacy/whatsapp/messages';
import { createWhatsAppProvider, readWhatsAppConfig } from '@/lib/pharmacy/whatsapp/provider';
import { rateLimit } from '@/lib/rate-limit';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// The caller supplies a single tenant transaction with the published branch bound for RLS.
type Scope = { organizationId: string; branchId: string };
const SESSION_PATTERN = /^pss_[A-Za-z0-9_-]{43}$/;
const SESSION_TTL_MS = 24 * 60 * 60_000;

function storePhone(raw: string) {
  if (raw.length > 32 || !/^\+?[0-9۰-۹٠-٩ ()-]+$/.test(raw.trim())) return null;
  return normalizeWhatsAppNumber(raw);
}

// Low entropy values need a key even with a per-code salt. Domain separation
// keeps phone fingerprints tenant-specific and checks bound to their branch.
function digest(...values: string[]) {
  const key = process.env.AUTH_SECRET?.trim();
  if (!key) throw new Error('AUTH_SECRET is required for pharmacy checkout.');
  return createHmac('sha256', key)
    .update(JSON.stringify(['pharmacy-store-v1', ...values]))
    .digest('hex');
}

async function lockChallenge(db: ScopedDb, { organizationId, branchId }: Scope, phoneHash: string) {
  const [branch] = await db.$queryRaw<{ name: string }[]>`
    SELECT name FROM pharmacy_branches
    WHERE "organizationId" = ${organizationId} AND id = ${branchId} AND active FOR SHARE`;
  if (!branch) return null;
  // A challenge is branch-specific. The customer identity is shared across
  // branches, so even parallel first sign-ins must serialize on the same key.
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${phoneHash}, 0))`;
  const key = { organizationId, branchId, phoneHash };
  const where = { organizationId_branchId_phoneHash: key };
  const current = await db.pharmacyStoreOtp.findUnique({ where });
  return { branch, key, where, current };
}

export async function startStoreOtp(db: ScopedDb, scope: Scope, raw: string): Promise<boolean> {
  const phone = storePhone(raw);
  if (!phone) return false;
  const config = readWhatsAppConfig();
  // WAHA requires a known, opted-in customer. Its delivery result would
  // disclose membership and first-time shoppers could never receive a code.
  if (config.provider !== 'meta' || !portalWhatsAppReady(scope.organizationId, config))
    return false;
  const phoneHash = digest('phone', scope.organizationId, phone);
  if (!(await rateLimit('pharmacy-store:send:' + phoneHash, 5, PORTAL_OTP_TTL_MS)).ok) return true;
  const challenge = await lockChallenge(db, scope, phoneHash);
  if (!challenge) return false;
  const { branch, current, where, key } = challenge;
  const otpFailedAttempts =
    current && current.otpExpiresAt > new Date() ? current.otpFailedAttempts : 0;
  if (otpFailedAttempts >= PORTAL_OTP_MAX_ATTEMPTS) return true;

  const otp = randomInt(1_000_000).toString().padStart(6, '0');
  const send = portalCodeSender(config, createWhatsAppProvider(config), scope.organizationId);
  try {
    await send({ to: phone, otp, body: portalCodeMessage(branch.name, otp) });
  } catch {
    // Never forward provider diagnostics or persist an undelivered challenge.
    return false;
  }
  const data = {
    otpHash: hashPortalOtp(digest('otp', scope.branchId, phoneHash, otp)),
    otpExpiresAt: new Date(Date.now() + PORTAL_OTP_TTL_MS),
    otpFailedAttempts,
  };
  await db.pharmacyStoreOtp.upsert({ where, create: { ...key, ...data }, update: data });
  return true;
}

async function verifiedCustomer(
  db: ScopedDb,
  organizationId: string,
  phone: string,
  displayName: string
) {
  // As in findCustomerByWhatsApp, compare complete normalized numbers. Here
  // we must distinguish an unused number from a shared or inactive one.
  const forms = [phone];
  if (/^923\d{9}$/.test(phone)) forms.push(phone.slice(2), '0' + phone.slice(2));
  const numbers = [...forms, ...forms.map((number) => '00' + number)];
  const patients = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM pharmacy_patients
    WHERE "organizationId" = ${organizationId}
      AND regexp_replace(translate(phone, '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', '01234567890123456789'),
                         '[^0-9]', '', 'g') = ANY(${numbers}::text[])
    LIMIT 2 FOR SHARE`;
  if (patients.length > 1) return null;
  if (patients.length === 1) {
    // A clinical record alone is not authority to create a retail link.
    const [customer] = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM pharmacy_customers
      WHERE "organizationId" = ${organizationId} AND "patientId" = ${patients[0]!.id}
        AND active FOR SHARE`;
    return customer ?? null;
  }

  // No staff user, private portal credentials, marketing consent or loyalty enrollment.
  const patient = await db.pharmacyPatient.create({
    data: { organizationId, displayName, phone: '+' + phone },
    select: { id: true },
  });
  return db.pharmacyCustomer.create({
    data: {
      organizationId,
      patientId: patient.id,
      displayName,
      phoneLast4: phoneLast4(phone),
      loyaltyActive: false,
    },
    select: { id: true },
  });
}

export async function verifyStoreOtp(
  db: ScopedDb,
  scope: Scope,
  input: { phone: string; otp: string; displayName: string }
): Promise<{ token: string; expiresAt: Date; customerId: string } | null> {
  const phone = storePhone(input.phone);
  const displayName = input.displayName.trim();
  if (
    !phone ||
    !/^\d{6}$/.test(input.otp) ||
    !displayName ||
    displayName.length > 100 ||
    /\p{Cc}/u.test(displayName)
  )
    return null;
  const { organizationId, branchId } = scope;
  const phoneHash = digest('phone', organizationId, phone);
  if (!(await rateLimit('pharmacy-store:verify:' + phoneHash, 10, PORTAL_OTP_TTL_MS)).ok)
    return null;
  const challenge = await lockChallenge(db, scope, phoneHash);
  if (!challenge?.current) return null;
  const { current, where } = challenge;
  if (current.otpExpiresAt <= new Date() || current.otpFailedAttempts >= PORTAL_OTP_MAX_ATTEMPTS)
    return null;
  if (!portalOtpMatches(current.otpHash, digest('otp', branchId, phoneHash, input.otp))) {
    await db.pharmacyStoreOtp.update({ where, data: { otpFailedAttempts: { increment: 1 } } });
    return null;
  }

  // Consume even if the verified phone is ambiguous. Failed checks must be
  // returned normally by the surrounding transaction so counters commit.
  await db.pharmacyStoreOtp.delete({ where });
  const customer = await verifiedCustomer(db, organizationId, phone, displayName);
  if (!customer) return null;
  const token = 'pss_' + randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.pharmacyStoreSession.create({
    data: {
      organizationId,
      branchId,
      customerId: customer.id,
      phoneHash,
      tokenHash: hashPortalSecret(token),
      expiresAt,
    },
    select: { id: true },
  });
  return { token, expiresAt, customerId: customer.id };
}

export async function readStoreSession(
  db: ScopedDb,
  { organizationId, branchId }: Scope,
  token: string
): Promise<{ customerId: string } | null> {
  if (!SESSION_PATTERN.test(token)) return null;
  // Keep the verified identity stable through the caller's checkout write.
  // As in the closure and consent writers, lock branch first and patient
  // before customer. A simultaneous sign-out must serialize with this read.
  const [session] = await db.$queryRaw<
    { customerId: string; phoneHash: string; phone: string | null; expiresAt: Date }[]
  >`
    SELECT s."customerId", s."phoneHash", s."expiresAt", p.phone
    FROM pharmacy_branches b
    JOIN pharmacy_patients p ON p."organizationId" = b."organizationId"
    JOIN pharmacy_customers c ON c."organizationId" = p."organizationId" AND c."patientId" = p.id
    JOIN pharmacy_store_sessions s ON s."organizationId" = c."organizationId"
      AND s."customerId" = c.id AND s."branchId" = b.id
    WHERE b."organizationId" = ${organizationId} AND b.id = ${branchId}
      AND b.active AND c.active AND s."revokedAt" IS NULL
      AND s."tokenHash" = ${hashPortalSecret(token)}
    FOR SHARE OF b, p, c, s`;
  if (!session || session.expiresAt <= new Date()) return null;
  const phone = normalizeWhatsAppNumber(session.phone);
  if (!phone || digest('phone', organizationId, phone) !== session.phoneHash) return null;
  return { customerId: session.customerId };
}

export async function signOutStore(
  db: ScopedDb,
  { organizationId, branchId }: Scope,
  token: string
): Promise<void> {
  if (!SESSION_PATTERN.test(token)) return;
  await db.pharmacyStoreSession.updateMany({
    where: { organizationId, branchId, tokenHash: hashPortalSecret(token), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
