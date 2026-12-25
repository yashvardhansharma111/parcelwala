/**
 * Admin Routes
 * /admin endpoints
 */

import { Router } from "express";
import * as userController from "../controllers/userController";
import * as adminController from "../controllers/adminController";
import * as notificationController from "../controllers/notificationController";
import * as cityController from "../controllers/cityController";
import * as partnerController from "../controllers/partnerController";
import * as partnerAdminController from "../controllers/partnerAdminController";
import { authenticate } from "../middleware/authMiddleware";
import { requireRole, requireSuperAdmin } from "../middleware/roleMiddleware";

const router = Router();

// All routes require authentication and admin role
router.use(authenticate);
router.use(requireRole("admin"));

// Admin dashboard (accessible by both super admin and co-admins)
router.get("/dashboard", userController.getAdminDashboard);

// Partner COD settlement. Reading is open to any admin; recording a hand-back
// is the money-moving half, so it sits behind the same guard as the rest of the
// admin surface and records who did it.
// Order matters: /partners/topups must be declared before /partners/:merchantId,
// or Express matches "topups" as a merchant id and the list 404s.
router.get("/partners/topups", partnerAdminController.listTopups);
router.post("/partners/topups/:requestId/review", partnerAdminController.reviewTopup);

router.get("/partners", partnerAdminController.list);
router.post("/partners", partnerAdminController.create);
router.get("/partners/:merchantId", partnerAdminController.detail);
router.patch("/partners/:merchantId", partnerAdminController.update);
router.post("/partners/:merchantId/password", partnerAdminController.resetPassword);
router.post("/partners/:merchantId/wallet", partnerAdminController.adjustWallet);
router.get("/partners/:merchantId/orders", partnerAdminController.partnerOrders);

router.get("/partners/:merchantId/cod", partnerController.getCodLedgerForPartner);
router.post("/partners/:merchantId/cod/settle", partnerController.settleCodForPartner);

// Rate cards set what every partner in a city is charged.
router.get("/rate-cards", partnerAdminController.listRateCards);
router.post("/rate-cards", partnerAdminController.saveRateCard);
router.patch("/rate-cards/:id", partnerAdminController.saveRateCard);
router.delete("/rate-cards/:id", partnerAdminController.deleteRateCard);

// Co-admin management (Super admin only - from .env ADMIN_PHONE_NUMBER)
router.post("/co-admins", requireSuperAdmin, adminController.appointCoAdmin);
router.get("/co-admins", requireSuperAdmin, adminController.getAllCoAdmins);
router.delete("/co-admins/:id", requireSuperAdmin, adminController.removeCoAdmin);

// Notification management (Super admin only)
router.post("/notifications/broadcast", requireSuperAdmin, notificationController.broadcastNotification);
router.post("/notifications/send", requireSuperAdmin, notificationController.sendNotificationToUser);

// Announcements to captains. Same guard as the customer ones — a push to the
// whole fleet is not something a co-admin should be able to send alone.
router.get("/notifications/riders", requireSuperAdmin, notificationController.listRiderAudience);
router.post("/notifications/riders", requireSuperAdmin, notificationController.notifyRiders);

// City management (Super admin only)
router.post("/cities", requireSuperAdmin, cityController.createCity);
router.get("/cities", cityController.getAllCities);
router.get("/cities/metrics", cityController.getCityMetrics);
router.patch("/cities/:id/playbook", requireSuperAdmin, cityController.updateCityPlaybook);
router.put("/cities/:id", requireSuperAdmin, cityController.updateCity);
router.delete("/cities/:id", requireSuperAdmin, cityController.deleteCity);

// City route pricing (Super admin only)
router.post("/cities/routes", requireSuperAdmin, cityController.upsertCityRoute);
router.get("/cities/routes", cityController.getAllCityRoutes);
router.delete("/cities/routes/:id", requireSuperAdmin, cityController.deleteCityRoute);

// Rider management
// ── Customers ────────────────────────────────────────────────────────────────
router.get("/users", adminController.getAllUsers);
router.post("/users/:id/block", adminController.setUserBlocked);

router.get("/riders", adminController.getAllRiders);
router.post("/riders", adminController.createRider);
router.patch("/riders/:id", adminController.updateRider);
router.post("/riders/:riderId/kyc-review", adminController.reviewKyc);
router.post("/riders/:riderId/suspend", adminController.suspendRider);
router.post("/riders/:riderId/bonus", adminController.creditRiderBonus);

// Restricted areas
router.get("/service-areas", adminController.getServiceAreas);
router.post("/service-areas", adminController.createServiceArea);
router.patch("/service-areas/:id", adminController.updateServiceArea);
router.delete("/service-areas/:id", adminController.deleteServiceArea);

router.get("/restricted-areas", adminController.getRestrictedAreas);
router.post("/restricted-areas", adminController.createRestrictedArea);
router.patch("/restricted-areas/:id", adminController.updateRestrictedArea);
router.delete("/restricted-areas/:id", adminController.deleteRestrictedArea);

// Pricing & dispatch config
router.get("/settings/pricing", adminController.getPricingSettings);
router.patch("/settings/pricing", adminController.updatePricingSettings);
router.get("/settings/dispatch", adminController.getDispatchSettings);
router.patch("/settings/dispatch", adminController.updateDispatchSettings);

// Booking assignment overrides
router.post("/bookings/:id/assign", adminController.assignRiderToBooking);
router.post("/bookings/:id/unassign", adminController.unassignRiderFromBooking);
router.post("/dispatch/check-timeouts", async (req, res, next) => {
  try {
    const { checkOfferTimeouts } = await import("../services/dispatchService");
    await checkOfferTimeouts();
    res.json({ success: true, message: "Timeout check completed" });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/test/dispatch-to-rider
 * Fire a real FCM job-offer notification to a specific rider (skips radius / online checks).
 * Body (all optional): { riderId, pickupLat, pickupLon, pickupCity, dropCity, fare, paymentMethod }
 * Defaults to demo rider + Ujjain pickup.
 */
router.post("/test/dispatch-to-rider", async (req, res, next) => {
  try {
    const { db } = await import("../config/firebase");
    const admin = await import("firebase-admin");
    const { sendJobOfferNotification } = await import("../services/notificationService");

    const DEMO_RIDER_ID = "hnptUpsPP5jZFjRgpKEt";
    const riderId: string = req.body.riderId || DEMO_RIDER_ID;

    const pickupLat: number = req.body.pickupLat ?? 23.1765;
    const pickupLon: number = req.body.pickupLon ?? 75.7885;
    const pickupCity: string = req.body.pickupCity || "Ujjain";
    const dropCity: string = req.body.dropCity || "Ujjain";
    const fare: number = req.body.fare ?? 150;
    const paymentMethod: string = req.body.paymentMethod || "cod";

    // Write a real booking document so the rider can open it
    const trackingNumber = "TEST" + Date.now().toString().slice(-6);
    const bookingRef = db.collection("bookings").doc();
    const bookingId = bookingRef.id;

    await bookingRef.set({
      userId: req.user!.uid,
      trackingNumber,
      status: "Created",
      paymentStatus: "pending",
      paymentMethod,
      fare,
      assignmentStatus: "offered",
      offeredTo: [riderId],
      offerExpiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60 * 1000),
      pickup: {
        name: "Test Sender",
        phone: "+919999999999",
        address: "Near Tower Chowk, Ujjain",
        city: pickupCity,
        state: "Madhya Pradesh",
        pincode: "456001",
        lat: pickupLat,
        lon: pickupLon,
      },
      drop: {
        name: "Test Receiver",
        phone: "+919876500001",
        address: "Freeganj Main Road, Ujjain",
        city: dropCity,
        state: "Madhya Pradesh",
        pincode: "456010",
        lat: pickupLat + 0.02,  // ~2 km south
        lon: pickupLon + 0.015,
      },
      parcelDetails: {
        type: "Documents",
        weight: 0.5,
        description: "Test parcel for PN verification",
      },
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Also mark rider online + refresh their location so accept works
    await db.collection("riders").doc(riderId).update({
      isOnline: true,
      lastLocation: {
        lat: pickupLat,
        lon: pickupLon,
        updatedAt: new Date().toISOString(),
      },
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await sendJobOfferNotification(
      riderId,
      {
        id: bookingId,
        trackingNumber,
        fare,
        paymentMethod,
        pickup: {
          city: pickupCity,
          address: "Near Tower Chowk, Ujjain",
          lat: pickupLat,
          lon: pickupLon,
        },
        drop: {
          city: dropCity,
          address: "Freeganj Main Road, Ujjain",
          lat: pickupLat + 0.02,
          lon: pickupLon + 0.015,
        },
        parcelDetails: { type: "Documents", weight: 0.5, description: "Test parcel" },
      },
      0,   // rider → pickup distance: 0 (they're at pickup)
      2.1  // pickup → drop: ~2 km
    );

    res.json({
      success: true,
      message: `Job offer sent to rider ${riderId}`,
      data: { bookingId, trackingNumber, riderId, fare, paymentMethod },
    });
  } catch (error) {
    next(error);
  }
});

export default router;

