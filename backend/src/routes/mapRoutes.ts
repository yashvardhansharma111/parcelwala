/**
 * Map Routes
 * /map endpoints for address autocomplete, reverse geocoding, and fare calculation
 */

import { Router } from "express";
import * as mapController from "../controllers/mapController";
import * as cityController from "../controllers/cityController";
import { authenticate, optionalAuthenticate } from "../middleware/authMiddleware";
import { requireRole } from "../middleware/roleMiddleware";

const router = Router();

// Public endpoints (no auth required)
router.get("/autocomplete", mapController.getAutocomplete);
router.get("/cities/autocomplete", mapController.getCityAutocomplete);
router.post("/place-details", mapController.getPlaceDetails);
router.post("/details", mapController.getDetails);
router.get("/cities", cityController.getAllCities); // Admin-managed list (optional)
router.post("/fare", optionalAuthenticate, mapController.calculateBookingFare);
router.post("/serviceability", mapController.checkServiceability);

// Admin-only endpoints
router.get("/admin/pricing", authenticate, requireRole("admin"), mapController.getPricing);
router.put("/admin/pricing", authenticate, requireRole("admin"), mapController.updatePricing);

export default router;

