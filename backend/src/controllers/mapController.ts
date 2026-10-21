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
    const { q, limit, city, lat, lon } = req.query;

    if (!q || typeof q !== "string") {
      throw createError("Query parameter 'q' is required", 400);
    }
    if (!isGooglePlacesConfigured()) {
      throw createError("Google Maps API key is not configured on the server", 503);
    }

    const limitNum = limit ? parseInt(limit as string, 10) : 8;
    const cityBias = typeof city === "string" ? city : undefined;

    // Coordinates are optional; without them we still rank by city name.
    const latN = Number(lat);
    const lonN = Number(lon);
    const origin =
      Number.isFinite(latN) && Number.isFinite(lonN) ? { lat: latN, lon: lonN } : undefined;

    const suggestions = await googleAddressAutocomplete(q, limitNum, cityBias, origin);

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
/**
 * Intercity fare — flat, by weight band, from the configurable rate card.
 *
 * These numbers used to be hardcoded here, so they could not be changed without
 * a deploy and could not differ by city at all. They now come from the city's
 * rate card, falling back to the global one.
 */
const calcIntercityFare = async (
  weightInKg: number,
  parcelType?: string,
  city?: string,
  dropCity?: string
): Promise<{
  baseFare: number;
  gst: number;
  totalFare: number;
  isIntercity: true;
  route?: string;
}> => {
  const { resolvePricing } = await import("../services/pricingService");
  const { pricing } = await resolvePricing(city);

  const type = (parcelType || "").toLowerCase();
  const isDoc = type === "document" || type === "lifafa";

  // A route priced for this specific pair wins. Ujjain to Indore and Ujjain to
  // Jabalpur are not the same journey, and one flat intercity band charged the
  // same for both. The route table existed and was written to by an admin
  // endpoint, but nothing ever read it, so those fares were never applied.
  if (!isDoc && city && dropCity) {
    const { getCityRoute } = await import("../services/cityService");
    const route = await getCityRoute(city, dropCity);
    if (route) {
      const baseFare = weightInKg <= 3 ? route.baseFare : route.heavyFare;
      const gst = Math.round((baseFare * (route.gstPercent || 0)) / 100);
      return {
        baseFare,
        gst,
        totalFare: baseFare + gst,
        isIntercity: true,
        route: `${route.fromCity} - ${route.toCity}`,
      };
    }
  }

  // No route priced for this pair — the city's intercity band, then the global
  // one. Documents always price from the card: a route carries no document rate.
  const baseFare = isDoc
    ? pricing.intercityDocFare
    : weightInKg <= 3
    ? pricing.intercityUpto3Fare
    : pricing.intercityAbove3Fare;

  const gst = Math.round((baseFare * (pricing.intercityGstPct || 0)) / 100);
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

    // Which service this is, decided by what the app asked for.
    //
    // This used to be inferred by comparing the two city strings, which quietly
    // broke C2C: a hyperlocal run from Ratlam to Jaora has two different city
    // names, so it was priced as intercity and capped at the flat band fare —
    // "C2C never goes above 50". The app knows which product the customer chose,
    // so it says so, and the city comparison is only a fallback for older
    // clients that do not send serviceType yet.
    const normalizeCity = (c?: string) => (c || "").trim().toLowerCase();
    const requestedType = String(req.body.serviceType || "").toLowerCase();

    const isIntercity =
      requestedType === "intercity"
        ? true
        : requestedType === "hyperlocal"
        ? false
        : !!(
            normalizeCity(pickupCity) &&
            normalizeCity(dropCity) &&
            normalizeCity(pickupCity) !== normalizeCity(dropCity)
          );

    if (isIntercity) {
      const intercity = await calcIntercityFare(weight, parcelType, pickupCity, dropCity);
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
      // Priced by where the parcel is collected: that is the market whose rates
      // and rider costs apply, and it is the one end guaranteed to be served.
      city: pickupCity,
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
    const { lat, lon, serviceType } = req.body;
    if (typeof lat !== "number" || typeof lon !== "number") {
      throw createError("lat and lon are required", 400);
    }
    const { isLocationServiceable } = await import("../services/serviceAreaService");
    const { getAllCityRoutes, cityHasOpenRoute } = await import("../services/cityService");

    // Local delivery is bounded by a drawn area; intercity is not bounded by
    // geometry at all, it runs on open city routes. Asking one question for both
    // is what refused a Jaora address on an open Ratlam-Jaora leg: Jaora has no
    // local boundary, and it does not need one.
    const local = await isLocationServiceable(lat, lon, "hyperlocal");

    const routesConfigured = (await getAllCityRoutes()).length > 0;
    const intercityOk = !routesConfigured
      ? true // nothing configured — the route list is not enforcing yet
      : req.body.city
      ? await cityHasOpenRoute(String(req.body.city))
      : // Only a point, no city: a single coordinate cannot answer a question
        // about a pair, so let it through and let booking decide.
        true;

    const svc = String(serviceType || "").toLowerCase();
    const serviceable =
      svc === "hyperlocal"
        ? local.serviceable
        : svc === "intercity"
        ? intercityOk
        : // No service named — an older app build. Serviceable if either service
          // could take it, rather than refusing an address one of them serves.
          local.serviceable || intercityOk;

    const result = serviceable
      ? { serviceable: true, areaName: local.areaName, unconfigured: local.unconfigured }
      : { serviceable: false, blockedBy: local.blockedBy };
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

