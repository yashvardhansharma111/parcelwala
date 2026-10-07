/**
 * Map Controller
 * Handles address autocomplete, reverse geocoding, and fare calculation
 */

import { Request, Response, NextFunction } from "express";
import {
  isGooglePlacesConfigured,
  googleAddressAutocomplete,
  googleCityAutocomplete,
  googlePlaceDetails,
  googleReverseGeocode,
} from "../services/googlePlacesService";
import { calculateDistance } from "../services/distanceService";
import { calculateFare, getPricingSettings, updatePricingSettings } from "../services/pricingService";
import { createError } from "../utils/errorHandler";

/**
 * Get address autocomplete suggestions via Google Places
 * GET /map/autocomplete?q=<query>&city=<optional>&limit=
 */
export const getAutocomplete = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { q, limit, city } = req.query;

    if (!q || typeof q !== "string") {
      throw createError("Query parameter 'q' is required", 400);
    }
    if (!isGooglePlacesConfigured()) {
      throw createError("Google Maps API key is not configured on the server", 503);
    }

    const limitNum = limit ? parseInt(limit as string, 10) : 8;
    const cityBias = typeof city === "string" ? city : undefined;

    const suggestions = await googleAddressAutocomplete(q, limitNum, cityBias);

    res.json({
      success: true,
      data: { suggestions, provider: "google" },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Search cities across India via Google Places
 * GET /map/cities/autocomplete?q=&limit=
 */
export const getCityAutocomplete = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { q, limit } = req.query;
    if (!q || typeof q !== "string") {
      throw createError("Query parameter 'q' is required", 400);
    }
    if (q.trim().length < 2) {
      res.json({ success: true, data: { cities: [], provider: "google" } });
      return;
    }
    if (!isGooglePlacesConfigured()) {
      throw createError("Google Maps API key is not configured on the server", 503);
    }

    const limitNum = limit ? parseInt(limit as string, 10) : 10;
    const cities = await googleCityAutocomplete(q, Math.min(limitNum, 20));

    res.json({
      success: true,
      data: { cities, provider: "google" },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Resolve Google place_id → coordinates + structured address
 * POST /map/place-details  { placeId }
 */
export const getPlaceDetails = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { placeId } = req.body;
    if (!placeId || typeof placeId !== "string") {
      throw createError("placeId is required", 400);
    }
    if (!isGooglePlacesConfigured()) {
      throw createError("Google Places is not configured on the server", 503);
    }
    const details = await googlePlaceDetails(placeId);
    if (!details) {
      throw createError("Place not found", 404);
    }
    res.json({
      success: true,
      data: {
        suggestion: {
          displayName: details.displayName,
          placeId,
          coordinates: details.coordinates,
          address: details.address,
          source: "google",
        },
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Reverse geocode coordinates → address via Google Geocoding API
 * POST /map/details
 */
export const getDetails = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { lat, lon } = req.body;

    const latitude = typeof lat === "string" ? parseFloat(lat) : lat;
    const longitude = typeof lon === "string" ? parseFloat(lon) : lon;

    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      isNaN(latitude) ||
      isNaN(longitude)
    ) {
      throw createError("Latitude and longitude must be valid numbers", 400);
    }

    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      throw createError("Invalid coordinates", 400);
    }

    // Try Google Geocoding first; fall back to free Nominatim (OSM) if unavailable or denied
    let addressDetails: any = null;

    if (isGooglePlacesConfigured()) {
      addressDetails = await googleReverseGeocode(latitude, longitude);
    }

    if (!addressDetails) {
      const { nominatimReverseGeocode } = await import("../services/photonService");
      addressDetails = await nominatimReverseGeocode(latitude, longitude);
    }

    if (!addressDetails) {
      throw createError("Could not resolve address for these coordinates", 404);
    }

    res.json({
      success: true,
      data: { address: addressDetails },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Calculate fare based on pickup/drop distance
 * Formula: Base (≤2km) + ₹8/km after + waiting (optional) + handling (if applicable)
 * POST /map/fare
 */
const GST_RATE = 0.18;

/**
 * Calculate intercity flat-rate fare based on parcel type and weight.
 * - Document / Lifafa (envelope): ₹30 flat
 * - 0–3 kg: ₹50 flat
 * - 3–5 kg: ₹70 + 18% GST (= ₹83)
 */
const calcIntercityFare = (weightInKg: number, parcelType?: string): {
  baseFare: number; gst: number; totalFare: number; isIntercity: true;
} => {
  const type = (parcelType || "").toLowerCase();
  const isDoc = type === "document" || type === "lifafa";
  let baseFare: number;
  let gst = 0;

  if (isDoc) {
    baseFare = 30;
  } else if (weightInKg <= 3) {
    baseFare = 50;
  } else {
    baseFare = 80;
  }

  return { baseFare, gst, totalFare: baseFare + gst, isIntercity: true };
};

export const calculateBookingFare = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const {
      pickup,
      drop,
      weight,
      pickupPincode,
      dropPincode,
      waitingMinutes,
      applyHandlingFee,
      pickupCity,
      dropCity,
      parcelType,
    } = req.body;

    // Weight is still required for booking rules (max 5kg), not for fare tiers
    if (typeof weight !== "number" || weight <= 0) {
      throw createError("Weight must be a positive number", 400);
    }

    // Intercity: different cities → flat-rate pricing (no distance needed)
    const normalizeCity = (c?: string) => (c || "").trim().toLowerCase();
    const isIntercity =
      normalizeCity(pickupCity) &&
      normalizeCity(dropCity) &&
      normalizeCity(pickupCity) !== normalizeCity(dropCity);

    if (isIntercity) {
      const intercity = calcIntercityFare(weight, parcelType);
      let finalFare = intercity.totalFare;
      let discountAmount = 0;
      let couponApplied = undefined;

      if (req.body.couponCode) {
        const { validateCoupon } = await import("../services/couponService.js");
        try {
          const couponResult = await validateCoupon(
            req.body.couponCode,
            intercity.totalFare,
            req.user?.uid
          );
          if (couponResult.isValid && couponResult.coupon) {
            discountAmount = couponResult.discountAmount;
            finalFare = Math.max(0, intercity.totalFare - discountAmount);
            couponApplied = { code: couponResult.coupon.code, discountAmount };
          }
        } catch (error) {
          console.error("Coupon validation error:", error);
        }
      }

      res.json({
        success: true,
        data: {
          distanceInKm: 0,
          baseFare: intercity.baseFare,
          baseKmIncluded: 0,
          extraKm: 0,
          perKmRate: 0,
          perKmCharge: 0,
          waitingMinutes: 0,
          waitingCharge: 0,
          handlingFee: 0,
          gst: intercity.gst,
          totalFare: intercity.totalFare,
          finalFare,
          discountAmount,
          couponApplied,
          isIntercity: true,
        },
      });
      return;
    }

    let distanceInKm: number;

    if (
      pickup &&
      drop &&
      typeof pickup.lat === "number" &&
      typeof pickup.lon === "number" &&
      typeof drop.lat === "number" &&
      typeof drop.lon === "number"
    ) {
      if (
        pickup.lat < -90 ||
        pickup.lat > 90 ||
        pickup.lon < -180 ||
        pickup.lon > 180
      ) {
        throw createError("Invalid pickup coordinates", 400);
      }

      if (
        drop.lat < -90 ||
        drop.lat > 90 ||
        drop.lon < -180 ||
        drop.lon > 180
      ) {
        throw createError("Invalid drop coordinates", 400);
      }

      distanceInKm = calculateDistance(
        { lat: pickup.lat, lon: pickup.lon },
        { lat: drop.lat, lon: drop.lon }
      );
    } else if (
      pickupPincode &&
      dropPincode &&
      pickupPincode === dropPincode &&
      pickupPincode.length === 6
    ) {
      // Same pincode without coords → treat as within base distance
      distanceInKm = 2;
    } else if (pickupPincode && dropPincode && pickupPincode !== dropPincode) {
      distanceInKm = 8; // fallback estimate when coords missing
    } else {
      throw createError("Either coordinates or pincodes are required", 400);
    }

    const fareCalculation = await calculateFare(distanceInKm, weight, {
      waitingMinutes:
        typeof waitingMinutes === "number" ? waitingMinutes : undefined,
      applyHandlingFee:
        typeof applyHandlingFee === "boolean" ? applyHandlingFee : undefined,
    });

    let finalFare = fareCalculation.totalFare;
    let discountAmount = 0;
    let couponApplied = undefined;

    if (req.body.couponCode) {
      const { validateCoupon } = await import("../services/couponService.js");
      try {
        const couponResult = await validateCoupon(
          req.body.couponCode,
          fareCalculation.totalFare,
          req.user?.uid
        );
        if (couponResult.isValid && couponResult.coupon) {
          discountAmount = couponResult.discountAmount;
          finalFare = Math.max(0, fareCalculation.totalFare - discountAmount);
          couponApplied = {
            code: couponResult.coupon.code,
            discountAmount,
          };
        }
      } catch (error) {
        console.error("Coupon validation error:", error);
      }
    }

    res.json({
      success: true,
      data: {
        ...fareCalculation,
        finalFare,
        discountAmount,
        couponApplied,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Check whether a coordinate is inside the service area.
 * Lets the app warn at address-selection time instead of failing at checkout.
 * POST /map/serviceability
 */
export const checkServiceability = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { lat, lon } = req.body;
    if (typeof lat !== "number" || typeof lon !== "number") {
      throw createError("lat and lon are required", 400);
    }
    const { isLocationServiceable } = await import("../services/serviceAreaService");
    const result = await isLocationServiceable(lat, lon);
    res.json({ success: true, data: result });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get current pricing settings (Admin only)
 * GET /admin/pricing
 */
export const getPricing = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const settings = await getPricingSettings();

    res.json({
      success: true,
      data: { pricing: settings },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update pricing settings (Admin only)
 * PUT /admin/pricing
 */
export const updatePricing = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const {
      baseFare,
      baseKmIncluded,
      perKmRate,
      waitingPerMin,
      handlingFee,
      applyHandlingFeeByDefault,
    } = req.body;

    const numFields: Array<[string, unknown]> = [
      ["baseFare", baseFare],
      ["baseKmIncluded", baseKmIncluded],
      ["perKmRate", perKmRate],
      ["waitingPerMin", waitingPerMin],
      ["handlingFee", handlingFee],
    ];

    for (const [name, value] of numFields) {
      if (value !== undefined && (typeof value !== "number" || value < 0)) {
        throw createError(`${name} must be a non-negative number`, 400);
      }
    }

    if (
      applyHandlingFeeByDefault !== undefined &&
      typeof applyHandlingFeeByDefault !== "boolean"
    ) {
      throw createError("applyHandlingFeeByDefault must be a boolean", 400);
    }

    const updateData: Record<string, unknown> = {};
    if (baseFare !== undefined) updateData.baseFare = baseFare;
    if (baseKmIncluded !== undefined) updateData.baseKmIncluded = baseKmIncluded;
    if (perKmRate !== undefined) updateData.perKmRate = perKmRate;
    if (waitingPerMin !== undefined) updateData.waitingPerMin = waitingPerMin;
    if (handlingFee !== undefined) updateData.handlingFee = handlingFee;
    if (applyHandlingFeeByDefault !== undefined) {
      updateData.applyHandlingFeeByDefault = applyHandlingFeeByDefault;
    }

    await updatePricingSettings(updateData);

    const updatedSettings = await getPricingSettings();

    res.json({
      success: true,
      data: { pricing: updatedSettings },
      message: "Pricing settings updated successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

