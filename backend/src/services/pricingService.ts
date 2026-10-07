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
  totalFare: number;
}

export const DEFAULT_PRICING: PricingSettings = {
  baseFare: 30,
  baseKmIncluded: 2,
  perKmRate: 8,
  waitingPerMin: 2,
  handlingFee: 10,
  applyHandlingFeeByDefault: true,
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

export type CalculateFareOptions = {
  waitingMinutes?: number;
  applyHandlingFee?: boolean;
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
    const pricing = await getPricingSettings();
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

    const totalFare = pricing.baseFare + perKmCharge + waitingCharge + handlingFee;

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
      totalFare,
    };
  } catch (error: any) {
    console.error("Error calculating fare:", error.message);
    throw new Error("Failed to calculate fare");
  }
};
