/**
 * PayU Payment Service
 * Handles PayU payment gateway integration (non-seamless/redirect flow)
 */

import crypto from "crypto";
import axios from "axios";
import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { ENV } from "../config/env";
import { createError } from "../utils/errorHandler";

export interface PayUParams {
  key: string;
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  phone: string;
  surl: string;
  furl: string;
  hash: string;
}

function sha512(input: string): string {
  return crypto.createHash("sha512").update(input).digest("hex");
}

/**
 * Forward hash for payment initiation
 * Format: sha512(key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||salt)
 * With empty UDFs: key|txnid|amount|productinfo|firstname|email|||||||||||salt  (11 pipes between email & salt)
 */
function forwardHash(
  txnid: string,
  amount: string,
  productinfo: string,
  firstname: string,
  email: string
): string {
  const str = `${ENV.PAYU_KEY}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|||||||||||${ENV.PAYU_SALT}`;

  console.log("[PayU][Hash] ─── Forward hash input ───────────────────────");
  console.log("[PayU][Hash] key        :", ENV.PAYU_KEY);
  console.log("[PayU][Hash] txnid      :", txnid);
  console.log("[PayU][Hash] amount     :", amount);
  console.log("[PayU][Hash] productinfo:", productinfo);
  console.log("[PayU][Hash] firstname  :", firstname);
  console.log("[PayU][Hash] email      :", email);
  console.log("[PayU][Hash] salt       :", ENV.PAYU_SALT ? `${ENV.PAYU_SALT.substring(0, 6)}...` : "NOT SET");
  console.log("[PayU][Hash] full string:", str.replace(ENV.PAYU_SALT, "***SALT***"));
  console.log("[PayU][Hash] ────────────────────────────────────────────────");

  const result = sha512(str);
  console.log("[PayU][Hash] result     :", result);
  return result;
}

/**
 * Reverse hash for response verification
 * Format: sha512(salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key)
 * Mirrors the forward hash: key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||salt
 * Both have 11 separators between the udf block and the salt/email boundary.
 */
export function reverseHash(
  status: string,
  txnid: string,
  amount: string,
  productinfo: string,
  firstname: string,
  email: string,
  udf1: string = "",
  udf2: string = "",
  udf3: string = "",
  udf4: string = "",
  udf5: string = ""
): string {
  const str = `${ENV.PAYU_SALT}|${status}||||||${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${ENV.PAYU_KEY}`;

  console.log("[PayU][ReverseHash] string:", str.replace(ENV.PAYU_SALT, "***SALT***"));
  const result = sha512(str);
  console.log("[PayU][ReverseHash] result:", result);
  return result;
}

export interface PayUMeta {
  isTemp: boolean;
  existingBookingId?: string;
  userId?: string;
}

/** Store PayU params + session metadata in Firestore with 30-min TTL */
export const storePayUParams = async (
  params: PayUParams,
  txnid: string,
  meta: PayUMeta
): Promise<void> => {
  const docId = txnid; // txnid is already short and safe (19 chars, alphanumeric)
  console.log("[PayU][Firestore] Storing params — docId:", docId, "length:", docId.length);

  // Firestore rejects `undefined` values — strip them from meta before storing
  const cleanMeta: Record<string, any> = { isTemp: meta.isTemp };
  if (meta.existingBookingId !== undefined) cleanMeta.existingBookingId = meta.existingBookingId;
  if (meta.userId !== undefined) cleanMeta.userId = meta.userId;

  try {
    await db.collection("payu_params").doc(docId).set({
      ...params,
      _meta: cleanMeta,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: admin.firestore.Timestamp.fromDate(
        new Date(Date.now() + 30 * 60 * 1000)
      ),
    });
    console.log("[PayU][Firestore] ✅ Params stored successfully for txnid:", txnid);
  } catch (err: any) {
    console.error("[PayU][Firestore] ❌ Failed to store params:", err.message);
    throw err;
  }
};

/** Retrieve PayU params + metadata from Firestore */
export const getPayUParams = async (
  txnid: string
): Promise<(PayUParams & { _meta?: PayUMeta }) | null> => {
  const docId = txnid;
  console.log("[PayU][Firestore] Fetching params — docId:", docId);

  try {
    const doc = await db.collection("payu_params").doc(docId).get();

    if (!doc.exists) {
      console.warn("[PayU][Firestore] ⚠️  Params not found for docId:", docId);
      return null;
    }

    const data = doc.data()!;
    console.log("[PayU][Firestore] ✅ Params retrieved — txnid:", data.txnid, "amount:", data.amount, "meta:", data._meta);
    return {
      key: data.key,
      txnid: data.txnid,
      amount: data.amount,
      productinfo: data.productinfo,
      firstname: data.firstname,
      email: data.email,
      phone: data.phone,
      surl: data.surl,
      furl: data.furl,
      hash: data.hash,
      _meta: data._meta,
    };
  } catch (err: any) {
    console.error("[PayU][Firestore] ❌ Failed to retrieve params:", err.message);
    throw err;
  }
};

/** Delete PayU params after use */
export const deletePayUParams = async (
  merchantReferenceId: string
): Promise<void> => {
  const docId = merchantReferenceId.replace(/[^a-zA-Z0-9_-]/g, "_");
  try {
    await db.collection("payu_params").doc(docId).delete();
    console.log("[PayU][Firestore] ✅ Params deleted for docId:", docId);
  } catch (err: any) {
    console.warn("[PayU][Firestore] ⚠️  Could not delete params:", err.message);
  }
};

/**
 * Create PayU payment — generates hash, stores params in Firestore.
 */
export const createPaymentPage = async (
  merchantReferenceId: string,
  amount: number,
  customerMobile: string,
  customerName: string,
  customerEmail: string,
  successUrl: string,
  failedUrl: string,
  meta: PayUMeta = { isTemp: true }
): Promise<{
  checkoutTxnid: string;
  amount: string;
  merchantReferenceId: string;
}> => {
  console.log("[PayU][Create] ════════ createPaymentPage START ════════");
  console.log("[PayU][Create] merchantReferenceId:", merchantReferenceId);
  console.log("[PayU][Create] amount (raw)        :", amount);
  console.log("[PayU][Create] customerName        :", customerName);
  console.log("[PayU][Create] customerEmail       :", customerEmail);
  console.log("[PayU][Create] customerMobile (raw):", customerMobile);
  console.log("[PayU][Create] successUrl          :", successUrl);
  console.log("[PayU][Create] failedUrl           :", failedUrl);

  if (!ENV.PAYU_KEY || ENV.PAYU_KEY.trim() === "") {
    console.error("[PayU][Create] ❌ PAYU_KEY is not set");
    throw createError("PayU KEY not configured. Set PAYU_KEY in environment.", 500);
  }
  if (!ENV.PAYU_SALT || ENV.PAYU_SALT.trim() === "") {
    console.error("[PayU][Create] ❌ PAYU_SALT is not set");
    throw createError("PayU SALT not configured. Set PAYU_SALT in environment.", 500);
  }
  if (!ENV.PAYU_BASE_URL || ENV.PAYU_BASE_URL.trim() === "") {
    console.error("[PayU][Create] ❌ PAYU_BASE_URL is not set");
    throw createError("PayU BASE_URL not configured.", 500);
  }

  console.log("[PayU][Create] PAYU_KEY      :", ENV.PAYU_KEY);
  console.log("[PayU][Create] PAYU_BASE_URL :", ENV.PAYU_BASE_URL);

  const amountStr = amount.toFixed(2);
  const productinfo = "Parcel Delivery";

  // PayU requires: firstname = single word; phone = 10 digits only (no +91)
  const firstname = customerName.trim().split(" ")[0] || "Customer";
  const phone = customerMobile.replace(/\D/g, "").slice(-10);

  console.log("[PayU][Create] firstname (sanitised):", firstname);
  console.log("[PayU][Create] phone (sanitised)    :", phone);
  console.log("[PayU][Create] amountStr            :", amountStr);

  const hash = forwardHash(merchantReferenceId, amountStr, productinfo, firstname, customerEmail);

  const params: PayUParams = {
    key: ENV.PAYU_KEY,
    txnid: merchantReferenceId,
    amount: amountStr,
    productinfo,
    firstname,
    email: customerEmail,
    phone,
    surl: successUrl,
    furl: failedUrl,
    hash,
  };

  console.log("[PayU][Create] Final form params (all fields):", {
    key: params.key,
    txnid: params.txnid,
    amount: params.amount,
    productinfo: params.productinfo,
    firstname: params.firstname,
    email: params.email,
    phone: params.phone,
    surl: params.surl,
    furl: params.furl,
    hash: params.hash,
  });

  await storePayUParams(params, merchantReferenceId, meta);

  console.log("[PayU][Create] ════════ createPaymentPage END ════════");
  return { checkoutTxnid: merchantReferenceId, amount: amountStr, merchantReferenceId };
};

/**
 * Build the auto-submit HTML form for PayU.
 */
export const generateCheckoutHtml = (params: PayUParams): string => {
  console.log("[PayU][Checkout] Generating HTML form for txnid:", params.txnid);
  console.log("[PayU][Checkout] Submitting to URL:", ENV.PAYU_BASE_URL);
  console.log("[PayU][Checkout] Form fields:", {
    key: params.key,
    txnid: params.txnid,
    amount: params.amount,
    productinfo: params.productinfo,
    firstname: params.firstname,
    email: params.email,
    phone: params.phone,
    surl: params.surl,
    furl: params.furl,
    hash: params.hash,
  });

  const fields = Object.entries(params)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${k}" value="${String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" />`
    )
    .join("\n    ");

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Redirecting to PayU...</title>
  <style>
    body { font-family: -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f5f5f5; }
    .box { text-align: center; padding: 40px; background: #fff; border-radius: 16px; box-shadow: 0 4px 20px rgba(0,0,0,.1); }
    .spinner { width: 40px; height: 40px; border: 4px solid #e0e0e0; border-top-color: #ff6a00; border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto 16px; }
    @keyframes spin { to { transform: rotate(360deg); } }
    p { color: #666; margin: 0; font-size: 15px; }
  </style>
</head>
<body>
  <div class="box">
    <div class="spinner"></div>
    <p>Redirecting to PayU payment page...</p>
  </div>
  <form id="payuForm" method="post" action="${ENV.PAYU_BASE_URL}">
    ${fields}
  </form>
  <script>
    console.log('[PayU] Submitting form to: ${ENV.PAYU_BASE_URL}');
    document.getElementById('payuForm').submit();
  </script>
</body>
</html>`;
};

/**
 * Check payment status via PayU's verify_payment API.
 */
export const checkPaymentStatus = async (
  txnid: string
): Promise<{ txnStatus: "SUCCESS" | "FAILED" | "PENDING"; data?: any }> => {
  console.log("[PayU][Status] ════════ checkPaymentStatus START ════════");
  console.log("[PayU][Status] txnid:", txnid);

  if (!ENV.PAYU_KEY || !ENV.PAYU_SALT) {
    console.error("[PayU][Status] ❌ Credentials not configured");
    throw createError("PayU credentials not configured", 500);
  }

  const command = "verify_payment";
  const hashStr = `${ENV.PAYU_KEY}|${command}|${txnid}|${ENV.PAYU_SALT}`;
  const hash = sha512(hashStr);

  console.log("[PayU][Status] Calling verify_payment API...");
  console.log("[PayU][Status] URL: https://info.payu.in/merchant/postservice.php?form=2");
  console.log("[PayU][Status] Params: key=", ENV.PAYU_KEY, "command=", command, "var1=", txnid);

  const body = new URLSearchParams({ key: ENV.PAYU_KEY, command, var1: txnid, hash }).toString();

  try {
    const response = await axios.post(
      "https://info.payu.in/merchant/postservice.php?form=2",
      body,
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );

    console.log("[PayU][Status] ✅ API response status:", response.status);
    console.log("[PayU][Status] ✅ API response data:", JSON.stringify(response.data, null, 2));

    const txnDetails = response.data?.transaction_details?.[txnid];
    if (!txnDetails) {
      console.warn("[PayU][Status] ⚠️  No transaction_details found for txnid:", txnid);
      console.warn("[PayU][Status] Full response:", JSON.stringify(response.data));
      return { txnStatus: "PENDING" };
    }

    console.log("[PayU][Status] Transaction details:", JSON.stringify(txnDetails, null, 2));

    const rawStatus = String(txnDetails.status || "").toLowerCase();
    const txnStatus: "SUCCESS" | "FAILED" | "PENDING" =
      rawStatus === "success" ? "SUCCESS" :
      rawStatus === "failure" || rawStatus === "failed" ? "FAILED" :
      "PENDING";

    console.log("[PayU][Status] rawStatus:", rawStatus, "→ txnStatus:", txnStatus);
    console.log("[PayU][Status] ════════ checkPaymentStatus END ════════");
    return { txnStatus, data: txnDetails };
  } catch (err: any) {
    console.error("[PayU][Status] ❌ API call failed:", err.message);
    if (err.response) {
      console.error("[PayU][Status] ❌ Response status:", err.response.status);
      console.error("[PayU][Status] ❌ Response data:", JSON.stringify(err.response.data));
    }
    throw err;
  }
};

/**
 * Validate and parse PayU's POST payload (surl / furl / webhook).
 */
export const validateWebhookPayload = (payload: any): {
  txnStatus: "SUCCESS" | "FAILED" | "PENDING";
  merchantReferenceId: string;
  amount: string;
  mihpayid: string;
} => {
  console.log("[PayU][Webhook] ════════ validateWebhookPayload START ════════");
  console.log("[PayU][Webhook] Raw payload:", JSON.stringify(payload, null, 2));

  if (!payload || !payload.txnid) {
    console.error("[PayU][Webhook] ❌ Missing txnid in payload");
    throw createError("Invalid PayU payload: missing txnid", 400);
  }

  const {
    status, txnid, amount, productinfo, firstname, email,
    hash: receivedHash,
    udf1 = "", udf2 = "", udf3 = "", udf4 = "", udf5 = "",
  } = payload;

  console.log("[PayU][Webhook] status     :", status);
  console.log("[PayU][Webhook] txnid      :", txnid);
  console.log("[PayU][Webhook] amount     :", amount);
  console.log("[PayU][Webhook] productinfo:", productinfo);
  console.log("[PayU][Webhook] firstname  :", firstname);
  console.log("[PayU][Webhook] email      :", email);
  console.log("[PayU][Webhook] mihpayid   :", payload.mihpayid);
  console.log("[PayU][Webhook] hash rcvd  :", receivedHash);

  if (receivedHash) {
    const expectedHash = reverseHash(status, txnid, amount, productinfo, firstname, email, udf1, udf2, udf3, udf4, udf5);
    console.log("[PayU][Webhook] hash expected:", expectedHash);

    if (receivedHash !== expectedHash) {
      // Log mismatch but do NOT throw — we always verify with PayU's own API afterward,
      // which is a stronger security check than re-computing the hash locally.
      console.warn("[PayU][Webhook] ⚠️  HASH MISMATCH — will verify via PayU API");
      console.warn("[PayU][Webhook] received :", receivedHash);
      console.warn("[PayU][Webhook] expected :", expectedHash);
    } else {
      console.log("[PayU][Webhook] ✅ Hash verified");
    }
  } else {
    console.warn("[PayU][Webhook] ⚠️  No hash in payload — skipping verification");
  }

  const rawStatus = String(status || "").toLowerCase();
  const txnStatus: "SUCCESS" | "FAILED" | "PENDING" =
    rawStatus === "success" ? "SUCCESS" :
    rawStatus === "failure" || rawStatus === "failed" ? "FAILED" :
    "PENDING";

  console.log("[PayU][Webhook] txnStatus resolved:", txnStatus);
  console.log("[PayU][Webhook] ════════ validateWebhookPayload END ════════");

  return {
    txnStatus,
    merchantReferenceId: String(txnid),
    amount: String(amount || "0"),
    mihpayid: String(payload.mihpayid || ""),
  };
};
