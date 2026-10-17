/**
 * Cgpey KYC Verification Service
 * PAN, Driving Licence, and Aadhaar (DigiLocker) verification
 *
 * Contract read from the portal's own API console bundle and confirmed against
 * the live API on 2026-10-05.
 *
 *   base    https://verify.cgpey.com        <- NOT portal.cgpey.com
 *   headers x-merchant-id, x-api-key, x-secret-key   (all three required)
 *
 * portal.cgpey.com is the dashboard. Its nginx SPA fallback answers 200
 * text/html for every unknown path, so pointing the API at that host made
 * `res.ok` true and the failure only surfaced when res.json() choked on HTML —
 * surfacing as "Verification service returned an invalid response" with the real
 * status and body thrown away. Hence the logging below: a transport-level
 * failure must say what actually came back.
 */

import { AppCreds } from "../config/creds";
import { createError } from "../utils/errorHandler";

const cgpeyPost = async (endpoint: string, body: object): Promise<any> => {
  const { baseUrl, apiKey, secretKey, merchantId } = AppCreds.cgpey;

  if (!apiKey || !secretKey || !merchantId) {
    throw createError(
      "KYC is not configured on this server (missing CGPEY credentials)",
      503
    );
  }

  const url = `${baseUrl}${endpoint}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-merchant-id": merchantId,
        "x-api-key": apiKey,
        "x-secret-key": secretKey,
      },
      body: JSON.stringify(body),
    });
  } catch (err: any) {
    throw createError(`Verification service unreachable: ${err.message}`, 503);
  }

  const raw = await res.text();

  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    // Not JSON means we reached a web page, not the API — wrong host or a path
    // that does not exist. Log the evidence instead of discarding it.
    console.error(
      `[cgpey] non-JSON response from ${url} — status=${res.status} ` +
        `content-type=${res.headers.get("content-type")} body=${raw.slice(0, 300)}`
    );
    throw createError(
      `Verification service returned ${res.status} ${
        res.headers.get("content-type") || "unknown type"
      } instead of JSON — the KYC endpoint is misconfigured`,
      502
    );
  }

  if (!res.ok || data?.success === false || data?.status === "error") {
    const msg = data?.message || data?.error?.reason || data?.error || "Verification failed";
    console.error(
      `[cgpey] ${endpoint} failed — status=${res.status} message=${msg}` +
        (data?.requestId ? ` requestId=${data.requestId}` : "") +
        (data?.error?.clientIP ? ` clientIP=${data.error.clientIP}` : "")
    );

    // 401/403 here is the provider rejecting *this server*, not the rider.
    // Passing those through would trip the app's token-refresh path and log the
    // rider out over a server-side configuration problem.
    if (res.status === 401 || res.status === 403) {
      const ip = data?.error?.clientIP;
      throw createError(
        `KYC provider rejected this server (${msg})` +
          (ip ? ` — whitelist this server's IP ${ip} in the CGPEY portal` : ""),
        502
      );
    }

    throw createError(msg, res.status === 200 ? 400 : res.status);
  }

  return data;
};

export interface PanVerificationResult {
  name?: string;
  panStatus?: string;
  category?: string;
  [key: string]: any;
}

/**
 * Shaped from the provider's documented response, which is nested and uses
 * snake_case — nothing like the flat camelCase this used to assume. The old
 * interface asked for `vehicleClass` and `validUpto`, neither of which the API
 * returns at all, so every verification stored nulls while reporting success.
 *
 *   { success, status, data: { document_id, name, date_of_birth, dependent_name,
 *       address, pincode, validity: { non_transport: { issue_date, expiry_date },
 *       transport?: {...} }, rto_details: { state, authority } } }
 */
export interface DlVerificationResult {
  licenceNumber?: string;
  name?: string;
  dob?: string;
  /** Father/guardian, as printed on the licence. */
  dependentName?: string;
  address?: string;
  pincode?: string;
  issueDate?: string;
  /** Latest expiry across all licence classes held. */
  validUpto?: string;
  /** True when every class on the licence has already expired. */
  isExpired?: boolean;
  /** Provider's own verdict, e.g. "Active". Anything else is not roadworthy. */
  licenceStatus?: string;
  /** e.g. ["MCWG", "LMV", "TRANS"] — MCWG is the one that matters for a bike. */
  vehicleClasses?: string[];
  rtoState?: string;
  rtoAuthority?: string;
  bloodGroup?: string;
  /** Untouched provider payload, for support and audit. */
  raw?: any;
  [key: string]: any;
}

/**
 * Indian licence numbers are printed with spaces and hyphens that vary by state
 * (MP09 20190001234, MH-47-20190020741), but the provider matches on the bare
 * alphanumeric form. Without this a rider who types the number exactly as it
 * appears on their licence gets "Record is invalid or does not exist".
 */
export const normalizeLicenceNumber = (raw: string): string =>
  (raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface DigilockerInitiateResult {
  requestId: string;
  url: string;
  [key: string]: any;
}

export const verifyPan = async (pan: string): Promise<PanVerificationResult> => {
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    throw createError("Invalid PAN format (e.g. ABCDE1234F)", 400);
  }
  const data = await cgpeyPost("/api/v1/verify/pan", { pan });
  return (data.data || data.result || data) as PanVerificationResult;
};

export const verifyDrivingLicence = async (
  licenceNumber: string,
  dob: string
): Promise<DlVerificationResult> => {
  const licence = normalizeLicenceNumber(licenceNumber);
  if (licence.length < 8 || licence.length > 20) {
    throw createError(
      "Enter a valid driving licence number (e.g. MH4720190020741)",
      400
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    throw createError("DOB must be in YYYY-MM-DD format", 400);
  }

  const data = await cgpeyPost("/api/v1/verify/driving_licence", {
    licence_number: licence,
    dob,
  });

  const d = data.data || data.result || data;

  // A licence carries one validity block per class held — non_transport for a
  // private licence, transport for a commercial one, often both. The licence is
  // only really expired once the last of them has lapsed, so take the maximum
  // rather than reading non_transport and assuming it is the whole story.
  const validity = d?.validity || {};
  const expiries = Object.values(validity)
    .map((v: any) => v?.expiry_date)
    .filter(Boolean) as string[];
  const issues = Object.values(validity)
    .map((v: any) => v?.issue_date)
    .filter(Boolean) as string[];

  const validUpto = expiries.sort().pop();
  const issueDate = issues.sort().shift();

  return {
    licenceNumber: d?.document_id || licence,
    // The live feed returns names with doubled spaces ("MUBAREEK  KHAN").
    name: d?.name ? String(d.name).replace(/\s+/g, " ").trim() : undefined,
    dob: d?.date_of_birth ?? undefined,
    dependentName: d?.dependent_name ?? undefined,
    address: d?.address ?? undefined,
    pincode: d?.pincode ?? undefined,
    issueDate,
    validUpto,
    isExpired: validUpto ? new Date(validUpto) < new Date() : undefined,
    licenceStatus: d?.licence_status ?? undefined,
    vehicleClasses: Array.isArray(d?.vehicle_class_details)
      ? d.vehicle_class_details.map((c: any) => c?.category).filter(Boolean)
      : undefined,
    rtoState: d?.rto_details?.state ?? undefined,
    // Documented as `authority`, but the live feed sends `rto`. Read both rather
    // than trusting either one.
    rtoAuthority: d?.rto_details?.authority ?? d?.rto_details?.rto ?? undefined,
    bloodGroup: d?.blood_group ?? undefined,
    raw: d,
  };
};

export const initiateDigilocker = async (
  mobileNumber: string,
  redirectUrl: string
): Promise<DigilockerInitiateResult> => {
  if (!/^[6-9]\d{9}$/.test(mobileNumber)) {
    throw createError("Invalid mobile number (10 digits, starts with 6-9)", 400);
  }
  const data = await cgpeyPost("/api/v1/digilocker/initiate", {
    mobileNumber,
    redirectUrl,
    consent: true,
    consentPurpose: "KYC verification for ParcelWalah rider onboarding",
    documentsForConsent: ["AADHAAR_XML"],
  });

  const result = data.data || data.result || data;
  // The portal's API console documents this field as `authUrl`; the other spellings
  // are kept as fallbacks rather than betting on one.
  const url =
    result.authUrl || result.url || result.redirectUrl || result.redirect_url;
  // recordId first, deliberately. The response envelope also carries a
  // `requestId` like "REQ_1791262947431_k0hzgc55x", which is a trace id for the
  // HTTP call, not a handle on the DigiLocker record — storing that left a rider
  // whose verification could never be looked up again.
  const requestId =
    result.recordId ||
    result.publicId ||
    result.record_id ||
    result.requestId ||
    result.request_id;

  if (!url) {
    console.error(
      `[cgpey] digilocker/initiate returned no redirect URL — keys=${Object.keys(
        result || {}
      ).join(",")}`
    );
    throw createError("DigiLocker initiation did not return a redirect URL", 502);
  }

  return { requestId, url, ...result };
};

export interface DigilockerStatus {
  /** True only when CGPEY says the Aadhaar consent actually completed. */
  verified: boolean;
  /** Provider's own word for the state, kept for logging and the admin view. */
  status?: string;
  /** Why it is not verified yet — pending consent, expired record, etc. */
  reason?: string;
  aadhaarLast4?: string;
  name?: string;
  dob?: string;
  gender?: string;
  address?: string;
  state?: string;
  district?: string;
  pincode?: string;
}

/**
 * Ask CGPEY what actually happened to a DigiLocker record.
 *
 * This is the only honest answer to "did this rider verify their Aadhaar".
 * Before it existed the app marked the rider verified the instant the browser
 * opened, and the server marked them verified whenever anything hit the
 * callback URL — so a rider who opened DigiLocker and immediately closed it
 * looked verified in the app while the admin portal, reading the server's own
 * field, correctly showed nothing. Neither side was asking the provider.
 *
 * Returns rather than throws when the record simply is not done. A pending
 * consent is an ordinary state, not an error, and the reconciliation sweep must
 * be able to walk a list of riders without one unfinished record aborting it.
 */
export const fetchDigilockerStatus = async (
  recordId: string
): Promise<DigilockerStatus> => {
  if (!recordId) return { verified: false, reason: "No DigiLocker record for this rider" };

  let data: any;
  try {
    data = await cgpeyPost("/api/v1/digilocker/complete", { recordId });
  } catch (err: any) {
    // 502 means the provider rejected *this server* (IP allowlist, credentials).
    // That is an outage, not a verdict on the rider, so it must not be recorded
    // as "not verified" — rethrow and let the caller leave the state untouched.
    if (err?.statusCode === 502 || err?.status === 502) throw err;
    return { verified: false, reason: err?.message || "DigiLocker not completed" };
  }

  const d = data?.data || data?.result || {};
  const status = String(data?.status || d?.status || "").toUpperCase();

  // Documented as "VERIFIED". Anything else — PENDING, EXPIRED, FAILED — is not
  // a pass, and must never be treated as one.
  const verified = status === "VERIFIED" || status === "SUCCESS";

  // Arrives masked, e.g. "XXXX XXXX 7890".
  const digits = String(d?.aadhaarNumber || "").replace(/\D/g, "");

  return {
    verified,
    status: status || undefined,
    reason: verified ? undefined : `DigiLocker status is ${status || "unknown"}`,
    aadhaarLast4: digits.length >= 4 ? digits.slice(-4) : undefined,
    name: d?.aadhaarName ? String(d.aadhaarName).replace(/\s+/g, " ").trim() : undefined,
    dob: d?.dob || d?.dateOfBirth || undefined,
    gender: d?.gender || undefined,
    address: d?.address || undefined,
    state: d?.state || undefined,
    district: d?.district || undefined,
    pincode: d?.pincode || undefined,
  };
};

/**
 * Hand DigiLocker's authorization code back to the provider.
 *
 * The OAuth round trip has three legs, and we were only doing two. `initiate`
 * returns a DigiLocker URL; the rider consents; DigiLocker then redirects to
 * whatever `redirectUrl` was given, carrying an authorization code. CGPEY's own
 * example points that at its portal, because something has to POST the code to
 * `/api/v1/digilocker/callback` before `complete` has anything to exchange.
 *
 * We pointed it at ourselves and never forwarded the code, so every record sat
 * at PENDING for good while the rider was told to try again.
 *
 * Everything the redirect carried is forwarded as-is. The provider documents
 * this endpoint but not its field names, so sending the lot is more likely to
 * match than guessing one, and the response is logged either way.
 */
export const submitDigilockerCode = async (
  params: Record<string, unknown>
): Promise<{ ok: boolean; detail: string }> => {
  try {
    const data = await cgpeyPost("/api/v1/digilocker/callback", params);
    const detail = JSON.stringify(data).slice(0, 300);
    console.log(`[cgpey] digilocker/callback accepted the code — ${detail}`);
    return { ok: true, detail };
  } catch (err: any) {
    const detail = err?.message || String(err);
    console.error(`[cgpey] digilocker/callback rejected the code — ${detail}`);
    return { ok: false, detail };
  }
};
