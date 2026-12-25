/**
 * Partner portal routes.
 *
 * Login is public; everything else needs a partner token. The guard is
 * requireRole("partner") rather than requireRider's "does a profile exist"
 * shape, because a partner account has exactly one role — unlike a person who
 * can be both an admin and a rider.
 */

import { Router } from "express";
import * as partnerController from "../controllers/partnerController";
import { authenticate } from "../middleware/authMiddleware";
import { requireRole } from "../middleware/roleMiddleware";

const router = Router();

// Public
router.post("/login", partnerController.login);

// Everything below belongs to the signed-in partner
router.use(authenticate);
router.use(requireRole("partner"));

router.get("/me", partnerController.getProfile);
router.get("/dashboard", partnerController.getDashboard);
router.get("/rate-card", partnerController.getRateCard);

router.post("/distance", partnerController.distance);
router.post("/orders/quote", partnerController.quote);
router.post("/orders", partnerController.placeOrder);
router.get("/orders", partnerController.listOrders);
router.get("/orders/:id", partnerController.getOrder);
router.post("/orders/:id/cancel", partnerController.cancelOrder);

router.get("/cod", partnerController.getCodLedger);

router.get("/wallet", partnerController.getWallet);
router.post("/wallet/topup-request", partnerController.requestTopup);

router.get("/locations", partnerController.listAddresses);
router.post("/locations", partnerController.saveAddress);
router.patch("/locations/:id", partnerController.saveAddress);
router.delete("/locations/:id", partnerController.deleteAddress);

export default router;
