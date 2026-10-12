/**
 * Automated rider payouts via PayU Payouts.
 *
 * Withdrawals were paid by hand: an admin approved, someone transferred the
 * money from their own banking app, and nothing in the system knew whether it
 * arrived.
 *
 * Two rules shape this code, because it moves real money:
 *
 * 1. NEVER PAY TWICE. PayU's transfer API documents no idempotency header, so
 *    safety rests on `merchantRefId` (the withdrawal id) plus an explicit
 *    status check before sending whenever a previous attempt was ambiguous.
 *    Approval also refuses outright once a transfer has been recorded.
 *
 * 2. A FAILED REQUEST IS NOT A FAILED PAYOUT. A timeout or dropped connection
 *    may still have created the transfer. Those are recorded as `unknown` and
 *    left for reconciliation — never auto-retried, because retrying an
 *    ambiguous transfer is how riders get paid twice.
 *
 * PayU's transfer response means "accepted for processing", not "paid"; the
 * outcome arrives later. Settlement is therefore confirmed by polling
 * listTransactions, not by the create call.
 *
 * Disabled unless PAYOUT_ENABLED=true, so deploying this cannot start moving
 * money until someone deliberately turns it on.
 *
 * Required env:
 *   PAYOUT_ENABLED=true
 *   PAYU_PAYOUT_CLIENT_ID        from the Payouts Dashboard (after OTP)
 *   PAYU_PAYOUT_CLIENT_SECRET
 *   PAYU_PAYOUT_MERCHANT_ID      sent as the payoutMerchantId header
 *   PAYU_PAYOUT_ENV              production (default) | test
 *   PAYOUT_MODE                  IMPS (default) | NEFT | RTGS | UPI
 *
 * Endpoints per PayU docs (docs.payu.in):
 *   token     POST {accounts}/oauth/token            form-encoded
 *   transfer  POST {payout}/payout/v2/payment        array body
 *   status    POST {payout}/payout/payment/listTransactions
 */

import { db } from "../config/firebase";
import * as admin from "firebase-admin";

const isTest = () => (process.env.PAYU_PAYOUT_ENV || "production") === "test";

const ACCOUNTS_BASE = () =>
  isTest() ? "https://uat-accounts.payu.in" : "https://accounts.payu.in";
const PAYOUT_BASE = () =>
  isTest() ? "https://uatoneapi.payu.in" : "https://payout.payumoney.com";
/** The UAT host namespaces transfers under /payout/v2; production does not. */
const TRANSFER_PATH = () => (isTest() ? "/payout/v2/payment" : "/payout/payment");

const CLIENT_ID = () => process.env.PAYU_PAYOUT_CLIENT_ID || "";
const CLIENT_SECRET = () => process.env.PAYU_PAYOUT_CLIENT_SECRET || "";
const MERCHANT_ID = () => process.env.PAYU_PAYOUT_MERCHANT_ID || "";
const MODE = () => (process.env.PAYOUT_MODE || "IMPS").toUpperCase();

export const isPayoutEnabled = (): boolean =>
  process.env.PAYOUT_ENABLED === "true" &&
  !!CLIENT_ID() &&
  !!CLIENT_SECRET() &&
  !!MERCHANT_ID();

export type PayoutOutcome =
  | { state: "created"; reference: string; status: string }
  | { state: "rejected"; reason: string }
  | { state: "unknown"; reason: string };

// ── auth ─────────────────────────────────────────────────────────────────────

let cachedToken: { token: string; expiresAt: number } | null = null;

/**
 * Access token, cached until shortly before it expires.
 *
 * The 60s margin matters: a token that expires mid-flight would fail the
 * transfer call, and a failed transfer call is an ambiguous outcome, which is
 * the expensive kind.
 */
const getAccessToken = async (): Promise<string | null> => {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

  try {
    const body = new URLSearchParams({
      client_id: CLIENT_ID(),
      client_secret: CLIENT_SECRET(),
      grant_type: "client_credentials",
      scope: "create_payout_transactions",
    });

    const res = await fetch(`${ACCOUNTS_BASE()}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      console.error(`[payout] token request failed: ${res.status} ${await res.text()}`);
      return null;
    }

    const d: any = await res.json();
    if (!d?.access_token) return null;

    cachedToken = {
      token: d.access_token,
      expiresAt: Date.now() + Math.max(0, (Number(d.expires_in) || 3600) - 60) * 1000,
    };
    return cachedToken.token;
  } catch (e: any) {
    console.error(`[payout] token error: ${e?.message || e}`);
    return null;
  }
};

const payuPost = async (
  path: string,
  body: unknown
): Promise<
  | { ok: true; data: any }
  | { ok: false; reason: string }
  | { ok: "unknown"; reason: string }
> => {
  const token = await getAccessToken();
  // No token means we never reached the transfer endpoint, so nothing moved —
  // a clean failure, not an ambiguous one.
  if (!token) return { ok: false, reason: "Could not authenticate with PayU Payouts" };

  try {
    const res = await fetch(`${PAYOUT_BASE()}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        payoutMerchantId: MERCHANT_ID(),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

    const raw = await res.text();
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: "unknown", reason: `non-JSON response (${res.status})` };
    }
    if (!res.ok) return { ok: "unknown", reason: `HTTP ${res.status}: ${raw.slice(0, 200)}` };
    return { ok: true, data };
  } catch (err: any) {
    // Timeout or socket error — the transfer may still have been accepted.
    return { ok: "unknown", reason: err?.message || "network error" };
  }
};

// ── status ───────────────────────────────────────────────────────────────────

/** Look a transfer up by our own reference. */
export const fetchTransferStatus = async (
  merchantRefId: string
): Promise<{ status: string; utr?: string } | null> => {
  if (!isPayoutEnabled()) return null;

  const res = await payuPost("/payout/payment/listTransactions", { merchantRefId });
  if (res.ok !== true) return null;

  const items: any[] = res.data?.data || res.data?.transactions || [];
  const hit = Array.isArray(items)
    ? items.find((t) => t.merchantRefId === merchantRefId) || items[0]
    : null;
  if (!hit) return null;

  return { status: String(hit.txnStatus || hit.status || ""), utr: hit.utr || hit.bankRefNum };
};

/** PayU transaction status → our withdrawal status. */
export const mapPayoutStatus = (
  s: string
): "approved" | "paid" | "rejected" | "pending" => {
  switch (String(s).toUpperCase()) {
    case "SUCCESS":
    case "COMPLETED":
    case "PAID":
      return "paid";
    case "FAILED":
    case "REVERSED":
    case "CANCELLED":
    case "REJECTED":
      return "rejected";
    default:
      // QUEUED / PENDING / PROCESSING / anything unrecognised: still in flight.
      // Treating an unknown status as settled would mark unpaid riders as paid.
      return "approved";
  }
};

// ── transfer ─────────────────────────────────────────────────────────────────

/**
 * Send one withdrawal to the rider's account.
 *
 * `requestId` is the merchantRefId, which is also how the transfer is found
 * again. PayU documents no idempotency header, so before sending we check
 * whether this reference already exists — without that, a retry after an
 * ambiguous failure would pay the rider twice.
 */
export const sendPayout = async (
  requestId: string,
  riderId: string,
  amountRupees: number
): Promise<PayoutOutcome> => {
  if (!isPayoutEnabled()) {
    return { state: "rejected", reason: "Automated payouts are not enabled on this server" };
  }
  if (!(amountRupees > 0)) {
    return { state: "rejected", reason: "Payout amount must be positive" };
  }

  // Standing in for the idempotency header PayU does not provide.
  const existing = await fetchTransferStatus(requestId);
  if (existing) {
    console.warn(`[payout] ${requestId}: transfer already exists (${existing.status})`);
    return { state: "created", reference: requestId, status: existing.status };
  }

  const riderDoc = await db.collection("riders").doc(riderId).get();
  const rider = riderDoc.data();
  if (!rider) return { state: "rejected", reason: "Rider not found" };

  const bank = rider.bankDetails || {};
  const useUpi = MODE() === "UPI";

  if (useUpi ? !bank.upiId : !(bank.bankAccountNumber && bank.ifscCode)) {
    return {
      state: "rejected",
      reason: useUpi
        ? "Rider has no UPI ID on file"
        : "Rider has no bank account number and IFSC on file",
    };
  }

  const payment: Record<string, unknown> = {
    beneficiaryName: bank.accountHolderName || rider.name || "ParcelWalah Rider",
    beneficiaryEmail: rider.email || "payouts@parcelwalah.in",
    beneficiaryMobile: String(rider.phone || "").replace(/\D/g, "").slice(-10),
    purpose: "Rider earnings payout",
    // Rupees. Rounded to paise — a float like 99.999 must not short the rider.
    amount: Math.round(amountRupees * 100) / 100,
    batchId: requestId,
    merchantRefId: requestId,
    paymentType: MODE(),
    // PayU's own retry would create a second transfer we never asked for.
    retry: false,
    ...(useUpi
      ? { vpa: bank.upiId }
      : {
          beneficiaryAccountNumber: String(bank.bankAccountNumber),
          beneficiaryIfscCode: String(bank.ifscCode).toUpperCase(),
        }),
  };

  // The transfer endpoint takes an array even for a single payment.
  const res = await payuPost(TRANSFER_PATH(), [payment]);

  if (res.ok === "unknown") {
    console.error(`[payout] ${requestId}: AMBIGUOUS — ${res.reason}`);
    return { state: "unknown", reason: res.reason };
  }
  if (res.ok === false) {
    console.error(`[payout] ${requestId}: rejected — ${res.reason}`);
    return { state: "rejected", reason: res.reason };
  }

  // status 0 = accepted for processing; 1 = rejected with details.
  const status = Number(res.data?.status);
  if (status === 1) {
    // PayU puts per-request validation errors in the `data` array
    // ("beneficiary account number can not be empty"), not in `errors`.
    const first = Array.isArray(res.data?.data) ? res.data.data[0] : undefined;
    const reason =
      first?.message ||
      first?.reason ||
      (typeof first === "string" ? first : undefined) ||
      res.data?.errors?.[0]?.message ||
      res.data?.message ||
      res.data?.msg ||
      "PayU rejected the transfer";
    console.error(`[payout] ${requestId}: rejected — ${reason}`);
    return { state: "rejected", reason };
  }

  console.log(`[payout] ${requestId}: accepted by PayU (status=${status})`);
  // Accepted, not settled. Reconciliation decides when it is actually paid.
  return { state: "created", reference: requestId, status: "PENDING" };
};

/**
 * Resolve an ambiguous attempt by asking PayU whether the transfer exists.
 * Deliberately a lookup, never a resend.
 */
export const findPayoutByReference = async (
  requestId: string
): Promise<{ id: string; status: string; utr?: string } | null> => {
  const s = await fetchTransferStatus(requestId);
  return s ? { id: requestId, status: s.status, utr: s.utr } : null;
};

/** Kept for the reconciler, which addresses transfers by our own reference. */
export const fetchPayoutStatus = fetchTransferStatus;

/** Clears the cached token — used by tests and after a credential change. */
export const resetPayoutAuth = (): void => {
  cachedToken = null;
};

export const payoutProviderInfo = () => ({
  provider: "PayU Payouts",
  environment: isTest() ? "test" : "production",
  accountsBase: ACCOUNTS_BASE(),
  payoutBase: PAYOUT_BASE(),
  transferPath: TRANSFER_PATH(),
  mode: MODE(),
  enabled: isPayoutEnabled(),
});

// Referenced by the reconciler's import list; kept so its shape stays stable.
export const _internal = { admin };
