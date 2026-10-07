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

export interface DlVerificationResult {
  name?: string;
  dob?: string;
  vehicleClass?: string;
  validUpto?: string;
  issueDate?: string;
  [key: string]: any;
}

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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    throw createError("DOB must be in YYYY-MM-DD format", 400);
  }
  const data = await cgpeyPost("/api/v1/verify/driving_licence", {
    licence_number: licenceNumber,
    dob,
  });
  return (data.data || data.result || data) as DlVerificationResult;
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
  // The live response carries recordId/publicId, not requestId — keep the older
  // spellings as fallbacks so a provider change doesn't silently store nothing.
  const requestId =
    result.requestId ||
    result.request_id ||
    result.recordId ||
    result.publicId ||
    data.requestId;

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
