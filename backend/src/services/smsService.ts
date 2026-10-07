/**
 * SMS Service — Renflair integration
 * OTP-type messages use Renflair (same endpoint as otpService)
 * General messages fall back to Fast2SMS
 */

import axios from "axios";
import { AppCreds } from "../config/creds";

// ── Renflair (OTP delivery) ───────────────────────────────────────────────
const sendRenflairOtp = async (phone: string, otp: string): Promise<void> => {
  const { apiKey, apiUrl } = AppCreds.renflair;
  if (!apiKey) {
    console.warn("[SMS] Renflair apiKey not configured — skipping OTP SMS");
    return;
  }
  const cleanPhone = phone.replace(/^\+91/, "").replace(/\D/g, "");
  try {
    const res = await axios.get(apiUrl, {
      params: { API: apiKey, PHONE: cleanPhone, OTP: otp },
      timeout: 8000,
    });
    if (res.data && String(res.data).toLowerCase().includes("fail")) {
      console.warn("[SMS] Renflair response:", res.data);
    }
  } catch (e: any) {
    console.error("[SMS] Renflair send error:", e.message);
  }
};

// ── Fast2SMS (general messages) ───────────────────────────────────────────
const sendFast2Sms = async (phone: string, message: string): Promise<void> => {
  if (!AppCreds.fast2sms?.apiKey) {
    console.warn("[SMS] fast2sms apiKey not configured — skipping SMS");
    return;
  }
  try {
    const res = await axios.get("https://www.fast2sms.com/dev/bulkV2", {
      params: {
        authorization: AppCreds.fast2sms.apiKey,
        message,
        language: "english",
        route: "q",
        numbers: phone.replace(/^\+91/, "").replace(/\D/g, ""),
      },
      timeout: 8000,
    });
    if (res.data?.return !== true) {
      console.warn("[SMS] Fast2SMS non-true response:", res.data);
    }
  } catch (e: any) {
    console.error("[SMS] Fast2SMS send error:", e.message);
  }
};

// ── Public API ────────────────────────────────────────────────────────────

/**
 * @deprecated Do not call. The pickup OTP must never go out by SMS — the sender
 * already gets it by push and in the app, so texting it only duplicates the code
 * onto an unencrypted channel. Kept only so the intent is recorded; delete once
 * nothing references it.
 */
export const sendPickupOtpSms = async (
  phone: string,
  otp: string,
  trackingNumber: string
): Promise<void> => {
  // Send OTP via Renflair; log tracking number for debugging
  console.log(`[SMS] Sending pickup OTP ${otp} for booking ${trackingNumber} to ${phone}`);
  await sendRenflairOtp(phone, otp);
};

export const sendDropOtpSms = async (
  phone: string,
  otp: string,
  senderName: string,
  trackingNumber: string
): Promise<void> => {
  console.log(`[SMS] Sending drop OTP ${otp} for booking ${trackingNumber} to ${phone}`);
  await sendRenflairOtp(phone, otp);
};

export const sendCancellationSms = async (
  phone: string,
  trackingNumber: string,
  refundAmount?: number
): Promise<void> => {
  const refundLine =
    refundAmount && refundAmount > 0
      ? ` Refund of Rs.${refundAmount} will be processed in 5-7 business days.`
      : "";
  const msg = `Your booking ${trackingNumber} has been cancelled.${refundLine} - ParcelWalla`;
  await sendFast2Sms(phone, msg);
};

export const sendKycStatusSms = async (
  phone: string,
  status: "approved" | "rejected",
  rejectionReason?: string
): Promise<void> => {
  const msg =
    status === "approved"
      ? `Congratulations! Your KYC has been approved. You can now go online and start accepting deliveries. - ParcelWalla`
      : `Your KYC was rejected. Reason: ${rejectionReason || "Documents unclear"}. Please resubmit via the app. - ParcelWalla`;
  await sendFast2Sms(phone, msg);
};

export const sendWithdrawalSms = async (
  phone: string,
  amount: number,
  utrRef?: string
): Promise<void> => {
  const ref = utrRef ? ` (Ref: ${utrRef})` : "";
  const msg = `Rs.${amount} has been transferred to your bank/UPI account${ref}. - ParcelWalla`;
  await sendFast2Sms(phone, msg);
};
