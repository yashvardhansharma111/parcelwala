/**
 * Booking Routes
 */

import { Router } from "express";
import * as bookingController from "../controllers/bookingController";
import { authenticate } from "../middleware/authMiddleware";
import { requireRole } from "../middleware/roleMiddleware";

const router = Router();

router.get("/track/:trackingNumber", bookingController.getBookingByTrackingNumber);
router.use(authenticate);

router.post("/", bookingController.createBooking);
router.get("/", bookingController.getUserBookings);

// Admin routes
router.get("/admin/all", requireRole("admin"), bookingController.getAllBookings);
router.get("/admin/search", requireRole("admin"), bookingController.searchBookings);
router.get("/admin/statistics", requireRole("admin"), bookingController.getBookingStatistics);
router.get("/admin/cod-pending", requireRole("admin"), bookingController.getUnsettledCod);
router.get("/admin/withdrawals", requireRole("admin"), bookingController.getWithdrawalRequests);
router.post("/admin/withdrawals/:id/process", requireRole("admin"), bookingController.processWithdrawal);
router.post("/admin/withdrawals/reconcile", requireRole("admin"), bookingController.reconcilePayouts);
router.post("/admin/:id/override-otp", requireRole("admin"), bookingController.adminOverrideOtp);
router.post("/admin/:id/cod-settle", requireRole("admin"), bookingController.settleCod);
router.post("/admin/:id/cancel", requireRole("admin"), bookingController.adminCancelBooking);

router.get("/:id", bookingController.getBookingById);
router.get("/:id/tracking", bookingController.getBookingTracking);
router.patch("/:id/status", bookingController.updateBookingStatus);
router.patch("/:id/payment-status", requireRole("admin"), bookingController.updatePaymentStatus);
router.patch("/:id/fare", requireRole("admin"), bookingController.updateFare);
router.patch("/:id/pod", requireRole("admin"), bookingController.updatePODSignature);

// Customer actions
router.post("/:id/cancel", bookingController.cancelBooking);
router.post("/:id/rate", bookingController.rateBooking);
router.post("/:id/resend-pickup-otp", bookingController.resendPickupOtp);
router.post("/:id/resend-drop-otp", bookingController.resendDropOtp);

export default router;
