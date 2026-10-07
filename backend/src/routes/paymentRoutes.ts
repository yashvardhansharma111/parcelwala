/**
 * Payment Routes
 * Defines routes for PayU payment operations
 */

import { Router } from "express";
import * as paymentController from "../controllers/paymentController";
import { authenticate } from "../middleware/authMiddleware";

const router = Router();

// ── Authenticated ────────────────────────────────────────────────────────────

/** Initiate payment — stores PayU params, returns checkout URL */
router.post("/create", authenticate, paymentController.createPaymentPage);

/** Check payment status (called by app when it resumes from browser) */
router.post("/status", authenticate, paymentController.checkPaymentStatus);

// ── Public ───────────────────────────────────────────────────────────────────

/** Serve PayU auto-submit form — browser opens this, form POSTs to PayU */
router.get("/payu-checkout", paymentController.payuCheckout);

/** PayU success redirect (PayU POSTs here after successful payment) */
router.post("/payu-success", paymentController.payuSuccess);

/** PayU failure redirect (PayU POSTs here after failed/cancelled payment) */
router.post("/payu-failed", paymentController.payuFailed);

/** App success screen calls this GET to retrieve bookingId by merchantRefId */
router.get("/success", paymentController.paymentSuccess);

/** App failed screen redirect */
router.get("/failed", paymentController.paymentFailed);

/** Legacy webhook endpoint — not used by PayU, kept for backward compat */
router.post("/webhook", paymentController.handleWebhook);

export default router;
