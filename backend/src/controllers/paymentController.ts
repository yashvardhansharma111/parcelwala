/**
 * Payment Controller
 * Handles payment-related HTTP requests — integrated with PayU (non-seamless/redirect flow)
 */

import crypto from "crypto";
import { Request, Response, NextFunction } from "express";
import * as payuService from "../services/payuService";
import * as bookingService from "../services/bookingService";
import { createError } from "../utils/errorHandler";
import { ENV } from "../config/env";

/**
 * Generate a PayU-compatible txnid — max 25 chars, unique.
 * Prefix: "T" = temp/new booking, "B" = existing booking.
 */
function generatePayUTxnId(isTemp: boolean): string {
  const prefix = isTemp ? "T" : "B";
  const unique = crypto.randomBytes(9).toString("hex"); // 18 hex chars
  return `${prefix}${unique}`; // 1 + 18 = 19 chars — well under PayU's 25-char limit
}

/** Resolve backend base URL from env or request */
function getBackendBaseUrl(req: Request): string {
  if (ENV.BACKEND_URL && ENV.BACKEND_URL.trim() !== "") {
    return ENV.BACKEND_URL.replace(/\/$/, "");
  }
  const protocol = req.protocol || "https";
  const host = req.get("host") || "localhost:8000";
  return `${protocol}://${host}`;
}

/**
 * Create PayU payment — stores params in Firestore, returns checkout URL for frontend to open.
 * POST /payments/create
 */
export const createPaymentPage = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user!.uid;
    const {
      bookingId,
      bookingData,
      customerName,
      customerEmail,
      customerMobile,
    } = req.body;

    if (!customerName || !customerEmail || !customerMobile) {
      throw createError("Customer name, email, and mobile are required", 400);
    }

    let fare: number;
    let payuTxnId: string;          // short id sent to PayU (≤25 chars)
    let originalMerchantRef: string; // used for temp_bookings Firestore lookup
    let isTemp: boolean;
    let existingBookingId: string | undefined;

    if (bookingId) {
      const booking = await bookingService.getBookingById(bookingId);
      if (!booking) throw createError("Booking not found", 404);
      if (booking.userId !== userId)
        throw createError("Unauthorized: Booking does not belong to user", 403);
      if (booking.paymentStatus === "paid")
        throw createError("Booking is already paid", 400);
      if (!booking.fare) throw createError("Booking fare not found", 400);
      fare = booking.fare;
      isTemp = false;
      existingBookingId = bookingId;
      payuTxnId = generatePayUTxnId(false);
      originalMerchantRef = payuTxnId;
    } else if (bookingData) {
      if (!bookingData.pickup || !bookingData.drop || !bookingData.parcelDetails)
        throw createError("Complete booking data is required", 400);
      if (!bookingData.fare || bookingData.fare <= 0)
        throw createError("Valid fare is required", 400);
      fare = bookingData.fare;
      isTemp = true;
      payuTxnId = generatePayUTxnId(true);
      originalMerchantRef = payuTxnId;
    } else {
      throw createError("Either bookingId or bookingData is required", 400);
    }

    console.log("[PaymentController] txnid length check:", payuTxnId.length, "(max 25) —", payuTxnId);

    // Build PayU callback URLs (POST handlers — PayU sends form data here)
    const baseUrl = getBackendBaseUrl(req);
    const successUrl = `${baseUrl}/api/payments/payu-success`;
    const failedUrl  = `${baseUrl}/api/payments/payu-failed`;

    console.log("[PaymentController] ════════ /payments/create ════════");
    console.log("[PaymentController] userId            :", userId);
    console.log("[PaymentController] bookingId         :", bookingId || "(none — new booking)");
    console.log("[PaymentController] fare              :", fare);
    console.log("[PaymentController] payuTxnId         :", payuTxnId, `(${payuTxnId.length} chars)`);
    console.log("[PaymentController] isTemp            :", isTemp);
    console.log("[PaymentController] baseUrl           :", baseUrl);
    console.log("[PaymentController] successUrl        :", successUrl);
    console.log("[PaymentController] failedUrl         :", failedUrl);

    // Create payment — stores params + metadata in Firestore, returns txnid
    const paymentResult = await payuService.createPaymentPage(
      payuTxnId,
      fare,
      customerMobile,
      customerName,
      customerEmail,
      successUrl,
      failedUrl,
      { isTemp, existingBookingId, userId }
    );

    // Store temp booking data if new booking (keyed by payuTxnId)
    if (isTemp && bookingData) {
      await bookingService.storeTempBookingData(userId, bookingData, payuTxnId);
      console.log("[PaymentController] Stored temp booking for payuTxnId:", payuTxnId);
    }

    const paymentUrl = `${baseUrl}/api/payments/payu-checkout?txnid=${encodeURIComponent(payuTxnId)}`;
    console.log("[PaymentController] ✅ paymentUrl returned to app:", paymentUrl);

    res.json({
      success: true,
      data: {
        paymentUrl,
        merchantReferenceId: payuTxnId,
        amount: paymentResult.amount,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Serve PayU auto-submit form.
 * GET /payments/payu-checkout?txnid=MERCHANT_REF_ID
 * Browser opens this URL → form auto-submits to PayU payment page.
 */
export const payuCheckout = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { txnid } = req.query;
    console.log("[PayuCheckout] ════════ /payments/payu-checkout ════════");
    console.log("[PayuCheckout] txnid:", txnid);
    console.log("[PayuCheckout] user-agent:", req.headers["user-agent"]);

    if (!txnid) throw createError("Missing txnid", 400);

    const params = await payuService.getPayUParams(txnid as string);
    if (!params) {
      console.error("[PayuCheckout] ❌ No params found in Firestore for txnid:", txnid);
      res.status(404).send(`
        <!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:40px">
          <h2>Payment session expired</h2>
          <p>Please go back to the app and try again.</p>
        </body></html>
      `);
      return;
    }

    console.log("[PayuCheckout] ✅ Params found, generating form HTML");
    const html = payuService.generateCheckoutHtml(params);
    res.setHeader("Content-Type", "text/html");
    res.send(html);
    console.log("[PayuCheckout] ✅ Form HTML sent to browser");
  } catch (error: any) {
    console.error("[PayuCheckout] ❌ Error:", (error as any).message);
    next(error);
  }
};

/**
 * PayU success redirect handler — PayU POSTs here after successful payment.
 * POST /payments/payu-success
 */
export const payuSuccess = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    console.log("[PayuSuccess] Received POST from PayU:", {
      body: req.body,
      ip: req.ip,
    });

    // Validate payload and verify hash
    const webhookData = payuService.validateWebhookPayload(req.body);
    const { txnStatus, merchantReferenceId, amount, mihpayid } = webhookData;

    console.log("[PayuSuccess] Payload validated:", { txnStatus, merchantReferenceId, mihpayid });

    // Double-check with PayU's verify_payment API
    console.log("[PayuSuccess] Verifying with PayU API...");
    let verifiedStatus: "SUCCESS" | "FAILED" | "PENDING" = txnStatus;
    try {
      const statusRes = await payuService.checkPaymentStatus(merchantReferenceId);
      verifiedStatus = statusRes.txnStatus;
      console.log("[PayuSuccess] Verified status:", verifiedStatus);
    } catch (err: any) {
      console.error("[PayuSuccess] Could not verify with PayU API:", err.message);
      // Proceed with payload status but log the failure
    }

    // Fetch session metadata stored at payment creation time
    const payuParams = await payuService.getPayUParams(merchantReferenceId);
    const meta = payuParams?._meta;
    const isTempBooking = meta?.isTemp ?? merchantReferenceId.startsWith("T");
    console.log("[PayuSuccess] meta:", meta, "isTempBooking:", isTempBooking);

    let bookingId: string | null = null;

    if (verifiedStatus === "SUCCESS") {
      if (isTempBooking) {
        const tempBookingData = await bookingService.getTempBookingData(merchantReferenceId);

        if (tempBookingData?.bookingId) {
          bookingId = tempBookingData.bookingId;
          console.log("[PayuSuccess] Booking already created:", bookingId);
          const existing = await bookingService.getBookingById(bookingId);
          if (existing && (existing.paymentStatus !== "paid" || existing.status === "PendingPayment")) {
            await bookingService.updatePaymentStatus(bookingId, "paid");
          }
        } else if (tempBookingData) {
          const booking = await bookingService.createBooking(tempBookingData.userId, {
            pickup: tempBookingData.pickup,
            drop: tempBookingData.drop,
            parcelDetails: tempBookingData.parcelDetails,
            fare: tempBookingData.fare,
            paymentMethod: "online",
            couponCode: tempBookingData.couponCode,
            serviceType: tempBookingData.serviceType,
            senderLocation: tempBookingData.senderLocation,
          });
          await bookingService.updatePaymentStatus(booking.id, "paid");
          bookingId = booking.id;
          await bookingService.updateTempBookingData(merchantReferenceId, booking.id);
          console.log("[PayuSuccess] Booking created:", bookingId);
          setTimeout(() => {
            bookingService.deleteTempBookingData(merchantReferenceId).catch(console.error);
          }, 60000);
        } else {
          console.error("[PayuSuccess] ❌ Temp booking data not found for txnid:", merchantReferenceId);
        }
      } else {
        // Existing booking — get bookingId from stored metadata
        bookingId = meta?.existingBookingId || null;
        if (bookingId) {
          await bookingService.updatePaymentStatus(bookingId, "paid");
          console.log("[PayuSuccess] Updated existing booking:", bookingId);
        } else {
          console.error("[PayuSuccess] ❌ No existingBookingId in metadata for txnid:", merchantReferenceId);
        }
      }
    } else if (verifiedStatus === "FAILED" && isTempBooking) {
      await bookingService.deleteTempBookingData(merchantReferenceId).catch(console.error);
      console.log("[PayuSuccess] Payment failed — deleted temp booking data");
    }

    // Clean up PayU params from Firestore
    payuService.deletePayUParams(merchantReferenceId).catch(console.error);

    // Serve deep link redirect HTML to bring user back to app
    const queryParams = `merchantRefId=${encodeURIComponent(merchantReferenceId)}${bookingId ? `&bookingId=${bookingId}` : ""}`;
    const deepLinkUrl = `parcelbooking://payment/success?${queryParams}`;
    const userAgent = req.headers["user-agent"] || "";
    const isAndroid =
      userAgent.toLowerCase().includes("android") ||
      String(req.headers["sec-ch-ua-platform"] || "").includes("Android");
    const androidIntentUrl = `intent://payment/success?${queryParams}#Intent;scheme=parcelbooking;package=com.ratlam.parcelbooking;end`;
    const redirectUrl = isAndroid ? androidIntentUrl : deepLinkUrl;

    res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no" />
  <title>Payment Successful — Opening App...</title>
  <style>
    *{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:linear-gradient(135deg,#667eea,#764ba2);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;color:#fff}
    .wrap{text-align:center;max-width:380px;width:100%}
    .icon{font-size:4rem;margin-bottom:1rem}
    h1{font-size:1.8rem;font-weight:700;margin-bottom:.5rem}
    .sub{font-size:1rem;opacity:.9;margin-bottom:1.5rem}
    .spinner{width:36px;height:36px;border:4px solid rgba(255,255,255,.3);border-top-color:#fff;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto 1.5rem}
    @keyframes spin{to{transform:rotate(360deg)}}
    .btn{display:block;padding:16px 28px;background:#fff;color:#667eea;border-radius:12px;font-weight:700;font-size:1.1rem;text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,.25);margin:.5rem auto;max-width:280px}
    .btn2{background:rgba(255,255,255,.2);color:#fff;border:2px solid rgba(255,255,255,.6);font-size:.9rem;padding:12px 20px}
    .info{margin-top:1rem;padding:.75rem;background:rgba(255,255,255,.1);border-radius:8px;font-size:.85rem;opacity:.85}
  </style>
  <script>
    (function(){
      var deep="${deepLinkUrl}";
      var intent="${androidIntentUrl}";
      var android=${isAndroid};
      var tried=false;
      function open(){
        if(tried)return; tried=true;
        try{window.location.href=deep;}catch(e){}
        if(android){setTimeout(function(){try{window.location.href=intent;}catch(e){}},300);}
      }
      setTimeout(open,500);
      window.addEventListener('load',open);
      window.openApp=function(){tried=false;open();};
    })();
  </script>
</head>
<body>
  <div class="wrap">
    <div class="icon">✓</div>
    <h1>Payment Successful!</h1>
    <p class="sub">Opening your app...</p>
    ${bookingId ? `<div class="info">Booking ID: ${bookingId}</div>` : ""}
    <div class="spinner"></div>
    <a href="${deepLinkUrl}" onclick="window.openApp();return false;" class="btn">📱 Open App</a>
    ${isAndroid ? `<a href="${androidIntentUrl}" onclick="window.location.href='${androidIntentUrl}';return false;" class="btn btn2">🔄 Try Intent Link</a>` : ""}
  </div>
</body>
</html>`);
  } catch (error: any) {
    console.error("[PayuSuccess] Error:", error.message);
    next(error);
  }
};

/**
 * PayU failure redirect handler — PayU POSTs here after failed/cancelled payment.
 * POST /payments/payu-failed
 */
export const payuFailed = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    console.log("[PayuFailed] Received POST from PayU:", req.body);

    const txnid = req.body?.txnid || "";
    // New txnid format: "T{18hex}" = temp booking, "B{18hex}" = existing booking
    const isTempBooking = txnid.startsWith("T");

    if (isTempBooking && txnid) {
      bookingService.deleteTempBookingData(txnid).catch(console.error);
    }

    if (txnid) {
      payuService.deletePayUParams(txnid).catch(console.error);
    }

    const queryParams = txnid
      ? `merchantRefId=${encodeURIComponent(txnid)}`
      : "error=payment_failed";
    const deepLinkUrl = `parcelbooking://payment/failed?${queryParams}`;
    const userAgent = req.headers["user-agent"] || "";
    const isAndroid = userAgent.toLowerCase().includes("android");
    const androidIntentUrl = `intent://payment/failed?${queryParams}#Intent;scheme=parcelbooking;package=com.ratlam.parcelbooking;end`;

    res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no" />
  <title>Payment Failed — Opening App...</title>
  <style>
    *{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:linear-gradient(135deg,#f093fb,#f5576c);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;color:#fff}
    .wrap{text-align:center;max-width:380px;width:100%}
    .icon{font-size:4rem;margin-bottom:1rem}
    h1{font-size:1.8rem;font-weight:700;margin-bottom:.5rem}
    .sub{font-size:1rem;opacity:.9;margin-bottom:1.5rem}
    .btn{display:block;padding:16px 28px;background:#fff;color:#f5576c;border-radius:12px;font-weight:700;font-size:1.1rem;text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,.25);margin:.5rem auto;max-width:280px}
  </style>
  <script>
    (function(){
      var deep="${deepLinkUrl}";
      var intent="${androidIntentUrl}";
      var android=${isAndroid};
      function open(){
        try{window.location.href=deep;}catch(e){}
        if(android){setTimeout(function(){try{window.location.href=intent;}catch(e){}},300);}
      }
      setTimeout(open,400);
      window.addEventListener('load',open);
      window.openApp=open;
    })();
  </script>
</head>
<body>
  <div class="wrap">
    <div class="icon">✗</div>
    <h1>Payment Failed</h1>
    <p class="sub">Opening your app...</p>
    <a href="${deepLinkUrl}" onclick="window.openApp();return false;" class="btn">📱 Open App</a>
  </div>
</body>
</html>`);
  } catch (error: any) {
    console.error("[PayuFailed] Error:", error.message);
    next(error);
  }
};

/**
 * Check payment status (called by app when it resumes).
 * POST /payments/status
 */
export const checkPaymentStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { merchantReferenceId } = req.body;
    if (!merchantReferenceId)
      throw createError("Merchant reference ID is required", 400);

    const status = await payuService.checkPaymentStatus(merchantReferenceId);

    if (status.txnStatus === "PENDING") {
      res.json({ success: true, data: { status: "PENDING", message: "Transaction is pending" } });
      return;
    }

    // Spread status.data first, then override `status` with our normalized uppercase value
    // (PayU's status field is lowercase "success" — we always return uppercase "SUCCESS"/"FAILED")
    res.json({ success: true, data: { ...status.data, status: status.txnStatus } });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Legacy webhook endpoint — not used by PayU (PayU uses surl/furl directly).
 * Kept for backward compatibility.
 * POST /payments/webhook
 */
export const handleWebhook = async (
  req: Request,
  res: Response,
  _next: NextFunction
): Promise<void> => {
  console.log("[Webhook] Received request (PayU uses surl/furl — this endpoint is not used by PayU):", req.body);
  res.status(200).json({ success: true, message: "Webhook received" });
};

/**
 * Payment success handler for API requests from the app.
 * GET /payments/success?merchantRefId=XXX
 * Called by the app success screen to retrieve bookingId.
 */
export const paymentSuccess = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { merchantRefId } = req.query;
    if (!merchantRefId) throw createError("Missing merchantRefId", 400);

    const merchantRefIdStr = merchantRefId as string;
    // bookingId may be passed directly by the deep-link (app picks it up from the redirect URL)
    const bookingIdFromQuery = req.query.bookingId as string | undefined;

    console.log("[PaymentSuccess] GET request:", { merchantRefIdStr, bookingIdFromQuery });

    // Verify payment status with PayU
    const statusResponse = await payuService.checkPaymentStatus(merchantRefIdStr);

    if (statusResponse.txnStatus !== "SUCCESS") {
      res.json({
        success: false,
        data: { status: statusResponse.txnStatus, message: "Payment not successful" },
      });
      return;
    }

    // New txnid format: "T{18hex}" = temp booking, "B{18hex}" = existing booking
    const isTempBooking = merchantRefIdStr.startsWith("T");
    let bookingId: string | null = bookingIdFromQuery || null;

    if (!bookingId) {
      if (isTempBooking) {
        // payuSuccess POST handler should have already created the booking
        let tempData = await bookingService.getTempBookingData(merchantRefIdStr);

        // Wait briefly for POST handler if it's still processing
        let retries = 0;
        while (retries < 3 && (!tempData || !tempData.bookingId)) {
          await new Promise((r) => setTimeout(r, 500));
          tempData = await bookingService.getTempBookingData(merchantRefIdStr);
          retries++;
        }

        if (tempData?.bookingId) {
          bookingId = tempData.bookingId;
        } else if (tempData) {
          // Fallback: create booking if POST handler didn't (race condition)
          const booking = await bookingService.createBooking(tempData.userId, {
            pickup: tempData.pickup,
            drop: tempData.drop,
            parcelDetails: tempData.parcelDetails,
            fare: tempData.fare,
            paymentMethod: "online",
            couponCode: tempData.couponCode,
            serviceType: tempData.serviceType,
            senderLocation: tempData.senderLocation,
          });
          await bookingService.updatePaymentStatus(booking.id, "paid");
          bookingId = booking.id;
          await bookingService.updateTempBookingData(merchantRefIdStr, booking.id);
        }
      } else {
        // Existing booking — metadata stored in Firestore (may still be there)
        const payuParams = await payuService.getPayUParams(merchantRefIdStr);
        bookingId = payuParams?._meta?.existingBookingId || null;
        if (bookingId) {
          await bookingService.updatePaymentStatus(bookingId, "paid");
          console.log("[PaymentSuccess] Updated existing booking from metadata:", bookingId);
        } else {
          console.error("[PaymentSuccess] ❌ Could not resolve existingBookingId for txnid:", merchantRefIdStr);
        }
      }
    }

    res.json({
      success: true,
      data: {
        status: "SUCCESS",
        bookingId: bookingId || null,
        message: "Payment successful",
        merchantRefId: merchantRefIdStr,
      },
    });
  } catch (error: any) {
    console.error("[PaymentSuccess] Error:", error.message);
    next(error);
  }
};

/**
 * Payment failed redirect handler.
 * GET /payments/failed
 */
export const paymentFailed = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { merchantRefId } = req.query;
    if (!merchantRefId) throw createError("Missing required parameters", 400);

    const isApiRequest =
      req.headers["accept"]?.includes("application/json") ||
      req.headers["user-agent"]?.includes("okhttp") ||
      req.headers["user-agent"]?.includes("ReactNative") ||
      req.headers["x-requested-with"] === "XMLHttpRequest";

    if (isApiRequest) {
      res.json({
        success: false,
        message: "Payment failed",
        merchantRefId: merchantRefId as string,
      });
      return;
    }

    const queryParams = `merchantRefId=${encodeURIComponent(merchantRefId as string)}`;
    const deepLinkUrl = `parcelbooking://payment/failed?${queryParams}`;
    const userAgent = req.headers["user-agent"] || "";
    const isAndroid = userAgent.toLowerCase().includes("android");
    const redirectUrl = isAndroid
      ? `intent://payment/failed?${queryParams}#Intent;scheme=parcelbooking;package=com.ratlam.parcelbooking;end`
      : deepLinkUrl;

    console.log("[PaymentFailed] Redirecting to app:", redirectUrl);
    res.redirect(302, redirectUrl);
  } catch (error: any) {
    console.error("[PaymentFailed] Error:", error.message);
    next(error);
  }
};
