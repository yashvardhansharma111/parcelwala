/**
 * Pricing Service
 * Fare = Base (up to included km) + Per-km after that + Waiting (optional) + Handling (if applicable)
 *
 * Default example (8 km):
 *   ₹30 + (6 × ₹8) + ₹10 handling = ₹88
 */

import { db } from "../config/firebase";
import * as admin from "firebase-admin";

export interface PricingSettings {
  baseFare: number; // ₹ for first baseKmIncluded km
  baseKmIncluded: number; // km included in base
  perKmRate: number; // ₹ per km after included
  waitingPerMin: number; // ₹ per minute waiting (optional)
  handlingFee: number; // ₹ handling fee when applicable
  applyHandlingFeeByDefault: boolean;
  minFare: number; // floor — a short trip never bills below this

  // ── Intercity ──────────────────────────────────────────────────────────────
  // A separate, flat-rate card. Intercity is priced by weight band, not by
  // distance, so it shares nothing with the hyperlocal fields above. These used
  // to be hardcoded in mapController and could not be configured at all.
  intercityDocFare: number;      // documents / lifafa
  intercityUpto3Fare: number;    // parcels up to 3 kg
  intercityAbove3Fare: number;   // parcels above 3 kg
  intercityGstPct: number;       // 0 = fare shown is the final amount

  // ── Rider rate card ────────────────────────────────────────────────────────
  // What the rider is told they earn. Shown in the rider app so earnings are
  // legible before they accept. Distance is banded; time and waiting are a
  // single per-minute rate rather than two numbers a rider has to reconcile.
  riderBasePerOrder: number;     // minimum earning on any completed order
  riderTier1UptoKm: number;      // band 1 runs 0 -> this
  riderTier1PerKm: number;
  riderTier2UptoKm: number;      // band 2 runs tier1 -> this
  riderTier2PerKm: number;
  riderTier3PerKm: number;       // everything beyond band 2
  riderPerMinute: number;        // trip time including waiting

  platformCommissionPct: number; // % platform takes (e.g. 20 = 20%)
  minWithdrawalAmount: number;   // minimum rider withdrawal amount in ₹
  returnTripRiderPct: number;    // % of fare paid to rider for a return trip (e.g. 50)
  updatedAt?: admin.firestore.Timestamp;
}

export interface FareCalculation {
  distanceInKm: number;
  baseFare: number;
  baseKmIncluded: number;
  extraKm: number;
  perKmRate: number;
  perKmCharge: number;
  waitingMinutes: number;
  waitingCharge: number;
  handlingFee: number;
  gst: number; // kept for API compatibility (always 0 with this model)
  minFare: number;
  /** Name of the city rate card applied, or null when global pricing was used. */
  rateCard: string | null;
  totalFare: number;
}

export const DEFAULT_PRICING: PricingSettings = {
  baseFare: 30,
  baseKmIncluded: 2,
  perKmRate: 8,
  waitingPerMin: 2,
  handlingFee: 10,
  applyHandlingFeeByDefault: true,
  minFare: 0,
  intercityDocFare: 30,
  intercityUpto3Fare: 50,
  intercityAbove3Fare: 80,
  intercityGstPct: 0,
  riderBasePerOrder: 30,
  riderTier1UptoKm: 3,
  riderTier1PerKm: 10,
  riderTier2UptoKm: 8,
  riderTier2PerKm: 12,
  riderTier3PerKm: 14,
  riderPerMinute: 2,
  platformCommissionPct: 20,
  minWithdrawalAmount: 100,
  returnTripRiderPct: 50,
};

const normalizeSettings = (data: Partial<PricingSettings> | null | undefined): PricingSettings => ({
  baseFare: typeof data?.baseFare === "number" ? data.baseFare : DEFAULT_PRICING.baseFare,
  baseKmIncluded:
    typeof data?.baseKmIncluded === "number" ? data.baseKmIncluded : DEFAULT_PRICING.baseKmIncluded,
  perKmRate: typeof data?.perKmRate === "number" ? data.perKmRate : DEFAULT_PRICING.perKmRate,
  waitingPerMin:
    typeof data?.waitingPerMin === "number" ? data.waitingPerMin : DEFAULT_PRICING.waitingPerMin,
  handlingFee:
    typeof data?.handlingFee === "number" ? data.handlingFee : DEFAULT_PRICING.handlingFee,
  minFare: typeof data?.minFare === "number" ? data.minFare : DEFAULT_PRICING.minFare,
  intercityDocFare:
    typeof data?.intercityDocFare === "number" ? data.intercityDocFare : DEFAULT_PRICING.intercityDocFare,
  intercityUpto3Fare:
    typeof data?.intercityUpto3Fare === "number" ? data.intercityUpto3Fare : DEFAULT_PRICING.intercityUpto3Fare,
  intercityAbove3Fare:
    typeof data?.intercityAbove3Fare === "number" ? data.intercityAbove3Fare : DEFAULT_PRICING.intercityAbove3Fare,
  intercityGstPct:
    typeof data?.intercityGstPct === "number" ? data.intercityGstPct : DEFAULT_PRICING.intercityGstPct,
  riderBasePerOrder:
    typeof data?.riderBasePerOrder === "number" ? data.riderBasePerOrder : DEFAULT_PRICING.riderBasePerOrder,
  riderTier1UptoKm:
    typeof data?.riderTier1UptoKm === "number" ? data.riderTier1UptoKm : DEFAULT_PRICING.riderTier1UptoKm,
  riderTier1PerKm:
    typeof data?.riderTier1PerKm === "number" ? data.riderTier1PerKm : DEFAULT_PRICING.riderTier1PerKm,
  riderTier2UptoKm:
    typeof data?.riderTier2UptoKm === "number" ? data.riderTier2UptoKm : DEFAULT_PRICING.riderTier2UptoKm,
  riderTier2PerKm:
    typeof data?.riderTier2PerKm === "number" ? data.riderTier2PerKm : DEFAULT_PRICING.riderTier2PerKm,
  riderTier3PerKm:
    typeof data?.riderTier3PerKm === "number" ? data.riderTier3PerKm : DEFAULT_PRICING.riderTier3PerKm,
  riderPerMinute:
    typeof data?.riderPerMinute === "number" ? data.riderPerMinute : DEFAULT_PRICING.riderPerMinute,
  applyHandlingFeeByDefault:
    typeof data?.applyHandlingFeeByDefault === "boolean"
      ? data.applyHandlingFeeByDefault
      : DEFAULT_PRICING.applyHandlingFeeByDefault,
  platformCommissionPct:
    typeof data?.platformCommissionPct === "number"
      ? data.platformCommissionPct
      : DEFAULT_PRICING.platformCommissionPct,
  minWithdrawalAmount:
    typeof data?.minWithdrawalAmount === "number"
      ? data.minWithdrawalAmount
      : DEFAULT_PRICING.minWithdrawalAmount,
  returnTripRiderPct:
    typeof data?.returnTripRiderPct === "number"
      ? data.returnTripRiderPct
      : DEFAULT_PRICING.returnTripRiderPct,
  updatedAt: data?.updatedAt,
});

/**
 * Get pricing settings from Firestore (falls back to defaults)
 */
export const getPricingSettings = async (): Promise<PricingSettings> => {
  try {
    const pricingDoc = await db.collection("settings").doc("pricing").get();

    if (!pricingDoc.exists) {
      await db.collection("settings").doc("pricing").set({
        ...DEFAULT_PRICING,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { ...DEFAULT_PRICING };
    }

    const data = pricingDoc.data() as any;
    // Old tier-based docs won't have baseFare — use new defaults
    if (typeof data?.baseFare !== "number") {
      await db.collection("settings").doc("pricing").set(
        {
          ...DEFAULT_PRICING,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { ...DEFAULT_PRICING };
    }

    return normalizeSettings(data);
  } catch (error: any) {
    console.error("Error fetching pricing settings:", error.message);
    return { ...DEFAULT_PRICING };
  }
};

/**
 * Update pricing settings in Firestore (Admin only)
 */
export const updatePricingSettings = async (
  settings: Partial<PricingSettings>
): Promise<void> => {
  try {
    const current = await getPricingSettings();
    const merged = normalizeSettings({ ...current, ...settings });
    await db.collection("settings").doc("pricing").set(
      {
        ...merged,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (error: any) {
    console.error("Error updating pricing settings:", error.message);
    throw new Error("Failed to update pricing settings");
  }
};

/**
 * Per-city rate card.
 *
 * Every field is optional and overrides the global setting individually, so a
 * city can change only its per-km rate and inherit everything else. A city that
 * sets nothing behaves exactly as before this existed.
 */
export type CityRateCard = Partial<
  Pick<
    PricingSettings,
    | "baseFare"
    | "baseKmIncluded"
    | "perKmRate"
    | "waitingPerMin"
    | "handlingFee"
    | "minFare"
    | "intercityDocFare"
    | "intercityUpto3Fare"
    | "intercityAbove3Fare"
    | "intercityGstPct"
    | "riderBasePerOrder"
    | "riderTier1UptoKm"
    | "riderTier1PerKm"
    | "riderTier2UptoKm"
    | "riderTier2PerKm"
    | "riderTier3PerKm"
    | "riderPerMinute"
  >
>;

/** Hyperlocal: distance-based. */
export const HYPERLOCAL_RATE_FIELDS = [
  "baseFare",
  "baseKmIncluded",
  "perKmRate",
  "waitingPerMin",
  "handlingFee",
  "minFare",
] as const;

/** Intercity: flat, by weight band. Deliberately a separate card. */
export const INTERCITY_RATE_FIELDS = [
  "intercityDocFare",
  "intercityUpto3Fare",
  "intercityAbove3Fare",
  "intercityGstPct",
] as const;

/** What the rider earns — a third card, independent of what the customer pays. */
export const RIDER_RATE_FIELDS = [
  "riderBasePerOrder",
  "riderTier1UptoKm",
  "riderTier1PerKm",
  "riderTier2UptoKm",
  "riderTier2PerKm",
  "riderTier3PerKm",
  "riderPerMinute",
] as const;

const RATE_CARD_FIELDS = [
  ...HYPERLOCAL_RATE_FIELDS,
  ...INTERCITY_RATE_FIELDS,
  ...RIDER_RATE_FIELDS,
] as const;

/**
 * The rate card for a city, if an admin has set one.
 *
 * Matched case-insensitively on name because `city` is free text on addresses
 * and rider profiles — "ratlam" and "Ratlam" must find the same card.
 */
export const getCityRateCard = async (
  city?: string | null
): Promise<{ card: CityRateCard; cityName: string | null }> => {
  const wanted = String(city || "").trim().toLowerCase();
  if (!wanted) return { card: {}, cityName: null };

  try {
    const snap = await db.collection("cities").get();
    const doc = snap.docs.find(
      (d) => String(d.data().name || "").trim().toLowerCase() === wanted
    );
    if (!doc) return { card: {}, cityName: null };

    const data = doc.data();
    const card: CityRateCard = {};
    for (const f of RATE_CARD_FIELDS) {
      if (typeof data[f] === "number") card[f] = data[f];
    }
    // No overrides set is the same as having no card at all.
    return Object.keys(card).length
      ? { card, cityName: data.name }
      : { card: {}, cityName: null };
  } catch (error: any) {
    // Pricing must never fail because a lookup did; fall back to global.
    console.error("[pricing] city rate card lookup failed:", error.message);
    return { card: {}, cityName: null };
  }
};

/** Global settings with any city overrides applied on top. */
export const resolvePricing = async (
  city?: string | null
): Promise<{ pricing: PricingSettings; rateCard: string | null }> => {
  const [global, { card, cityName }] = await Promise.all([
    getPricingSettings(),
    getCityRateCard(city),
  ]);
  return { pricing: { ...global, ...card }, rateCard: cityName };
};

export type CalculateFareOptions = {
  waitingMinutes?: number;
  applyHandlingFee?: boolean;
  /** Pickup city — selects that city's rate card when one exists. */
  city?: string | null;
};

/**
 * Calculate fare from distance using Porter-style formula
 */
export const calculateFare = async (
  distanceInKm: number,
  _weightInKg?: number,
  options: CalculateFareOptions = {}
): Promise<FareCalculation> => {
  try {
    const { pricing, rateCard } = await resolvePricing(options.city);
    const distance = Math.max(0, Number(distanceInKm) || 0);
    const roundedDistance = Math.round(distance * 100) / 100;

    const extraKm = Math.max(0, roundedDistance - pricing.baseKmIncluded);
    const perKmCharge = Math.round(extraKm * pricing.perKmRate);

    const waitingMinutes = Math.max(0, Number(options.waitingMinutes) || 0);
    const waitingCharge = Math.round(waitingMinutes * pricing.waitingPerMin);

    const applyHandling =
      typeof options.applyHandlingFee === "boolean"
        ? options.applyHandlingFee
        : pricing.applyHandlingFeeByDefault;
    const handlingFee = applyHandling ? pricing.handlingFee : 0;

    const computed = pricing.baseFare + perKmCharge + waitingCharge + handlingFee;
    // The floor applies to the whole fare, so a 300m trip in a city with a ₹40
    // minimum bills ₹40 rather than base alone.
    const totalFare = Math.max(computed, pricing.minFare || 0);

    return {
      distanceInKm: roundedDistance,
      baseFare: pricing.baseFare,
      baseKmIncluded: pricing.baseKmIncluded,
      extraKm: Math.round(extraKm * 100) / 100,
      perKmRate: pricing.perKmRate,
      perKmCharge,
      waitingMinutes,
      waitingCharge,
      handlingFee,
      gst: 0,
      minFare: pricing.minFare || 0,
      rateCard,
      totalFare,
    };
  } catch (error: any) {
    console.error("Error calculating fare:", error.message);
    throw new Error("Failed to calculate fare");
  }
};
