/**
 * Partner portal — business logic for B2B delivery partners.
 *
 * A partner (first one: Zipeey, a grocery app) places delivery orders and we
 * supply the fleet. Two decisions shape everything here:
 *
 * 1. A portal order IS a booking. It lands in the same `bookings` collection
 *    with `source: "Portal"`, and goes out through the same dispatch as a
 *    customer order. The alternative — a separate `b2bRequests` queue the
 *    Captain app watches directly — would need a Firestore client in the app
 *    and would walk straight past everything dispatch already does: declined
 *    offers, the 30-second window, the 5-minute auto-cancel, radius and
 *    staleness, service areas, and the transaction that stops two riders
 *    taking one job. One queue, as the brief itself asks for.
 *
 * 2. The wallet is prepaid, and the debit happens inside the same Firestore
 *    transaction as the order. A fee taken without an order, or an order
 *    placed without a fee, is money lost in one direction or the other, so
 *    neither is allowed to exist alone.
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";

// ── types ────────────────────────────────────────────────────────────────────

export interface Merchant {
  id: string;
  name: string;
  ownerName?: string;
  phone?: string;
  email: string;
  city: string;
  businessType?: string;
  status: "active" | "blocked";
  walletBalance: number;
  createdAt?: Date;
}

export interface RateSlab {
  upToKm: number;
  fee: number;
}

export interface RateCard {
  id: string;
  city: string;
  slabs: RateSlab[];
  foodFlatFee?: number | null;
  foodUpToKm?: number | null;
}

export type OrderType = "standard" | "food";

export interface PartnerAddress {
  id: string;
  merchantId: string;
  label: string;
  address: string;
  city: string;
  lat?: number | null;
  lon?: number | null;
  isDefault: boolean;
}

export type WalletTxnType = "debit" | "refund" | "topup" | "adjustment";

export interface WalletTxn {
  id: string;
  merchantId: string;
  type: WalletTxnType;
  amount: number;
  balanceAfter: number;
  orderId?: string | null;
  utr?: string | null;
  reason?: string | null;
  createdAt?: Date;
}

// ── merchants ────────────────────────────────────────────────────────────────

const mapMerchant = (id: string, d: any): Merchant => ({
  id,
  name: d.name || "",
  ownerName: d.ownerName,
  phone: d.phone,
  email: d.email || "",
  city: d.city || "",
  businessType: d.businessType,
  status: d.status === "blocked" ? "blocked" : "active",
  walletBalance: Number(d.walletBalance) || 0,
  createdAt: d.createdAt?.toDate?.(),
});

export const getMerchant = async (id: string): Promise<Merchant | null> => {
  const doc = await db.collection("merchants").doc(id).get();
  return doc.exists ? mapMerchant(doc.id, doc.data()) : null;
};

/** Used by sign-in. Email is stored lower-cased so the lookup is exact. */
export const getMerchantByEmail = async (email: string) => {
  const snap = await db
    .collection("merchants")
    .where("email", "==", email.trim().toLowerCase())
    .limit(1)
    .get();
  if (snap.empty) return null;
  return { id: snap.docs[0].id, data: snap.docs[0].data() };
};

// ── rate card ────────────────────────────────────────────────────────────────

/**
 * The partner's city card. Never a global fallback: quoting a price from
 * another city's card is worse than saying there is no price, because the
 * partner only finds out it was wrong when the invoice arrives.
 */
export const getRateCardForCity = async (city: string): Promise<RateCard | null> => {
  const wanted = String(city || "").trim().toLowerCase();
  if (!wanted) return null;

  const snap = await db.collection("rateCards").get();
  const doc = snap.docs.find(
    (d) => String(d.data().city || "").trim().toLowerCase() === wanted
  );
  if (!doc) return null;

  const d = doc.data();
  return {
    id: doc.id,
    city: d.city,
    slabs: Array.isArray(d.slabs)
      ? [...d.slabs]
          .map((s: any) => ({ upToKm: Number(s.upToKm), fee: Number(s.fee) }))
          .sort((a, b) => a.upToKm - b.upToKm)
      : [],
    foodFlatFee: d.foodFlatFee ?? null,
    foodUpToKm: d.foodUpToKm ?? null,
  };
};

export type Quote =
  | { ok: true; fee: number; slabLabel: string; distanceKm: number }
  | { ok: false; reason: string };

/**
 * What this delivery costs, or why it cannot be priced.
 *
 * Returns a reason rather than a number when the distance falls outside every
 * slab. Inventing a price for a 14 km run because the card stops at 10 is how
 * a partner gets quoted one figure and billed another.
 */
export const quoteFee = (
  card: RateCard | null,
  distanceKm: number,
  orderType: OrderType
): Quote => {
  if (!card) {
    return { ok: false, reason: "No rate card is set for this city yet." };
  }
  if (!(distanceKm >= 0)) {
    return { ok: false, reason: "Distance is not known yet." };
  }

  // Food is a flat fee inside its own limit, and falls back to the distance
  // slabs beyond it rather than silently charging the flat rate for any run.
  if (orderType === "food" && card.foodFlatFee != null && card.foodUpToKm != null) {
    if (distanceKm <= card.foodUpToKm) {
      return {
        ok: true,
        fee: Number(card.foodFlatFee),
        slabLabel: `Food, up to ${card.foodUpToKm} km`,
        distanceKm,
      };
    }
  }

  let lower = 0;
  for (const slab of card.slabs) {
    if (distanceKm <= slab.upToKm) {
      return {
        ok: true,
        fee: Number(slab.fee),
        slabLabel: `${lower} to ${slab.upToKm} km`,
        distanceKm,
      };
    }
    lower = slab.upToKm;
  }

  return {
    ok: false,
    reason: `No rate in card for ${distanceKm.toFixed(1)} km — the card covers up to ${lower} km.`,
  };
};

// ── wallet ───────────────────────────────────────────────────────────────────

export const getWalletTxns = async (
  merchantId: string,
  limit = 100
): Promise<WalletTxn[]> => {
  const snap = await db
    .collection("walletTxns")
    .where("merchantId", "==", merchantId)
    .get();

  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        merchantId: x.merchantId,
        type: x.type,
        amount: Number(x.amount) || 0,
        balanceAfter: Number(x.balanceAfter) || 0,
        orderId: x.orderId ?? null,
        utr: x.utr ?? null,
        reason: x.reason ?? null,
        createdAt: x.createdAt?.toDate?.(),
      } as WalletTxn;
    })
    // Sorted here rather than in the query: ordering by createdAt alongside the
    // merchantId filter needs a composite index, and a missing one takes the
    // whole wallet screen down with a 500.
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
    .slice(0, limit);
};

/** A partner's request to have a UPI payment credited. Admin verifies the UTR. */
export const createTopupRequest = async (
  merchantId: string,
  amount: number,
  utr: string
) => {
  if (!(amount > 0)) throw createError("Enter the amount you paid", 400);
  if (!utr?.trim()) throw createError("Enter the UPI reference (UTR)", 400);

  const ref = await db.collection("topupRequests").add({
    merchantId,
    amount: Math.round(amount * 100) / 100,
    utr: utr.trim(),
    status: "pending",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { id: ref.id };
};

export const listTopupRequests = async (merchantId: string) => {
  const snap = await db
    .collection("topupRequests")
    .where("merchantId", "==", merchantId)
    .get();
  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        amount: Number(x.amount) || 0,
        utr: x.utr,
        status: x.status as "pending" | "approved" | "rejected",
        reason: x.reason ?? null,
        createdAt: x.createdAt?.toDate?.(),
      };
    })
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
};

// ── saved pickup locations ───────────────────────────────────────────────────

export const listAddresses = async (merchantId: string): Promise<PartnerAddress[]> => {
  const snap = await db
    .collection("partnerAddresses")
    .where("merchantId", "==", merchantId)
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as any) }) as PartnerAddress)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
};

export const saveAddress = async (
  merchantId: string,
  input: Partial<PartnerAddress> & { id?: string }
): Promise<PartnerAddress> => {
  if (!input.label?.trim()) throw createError("Give the location a name", 400);
  if (!input.address?.trim()) throw createError("Enter the address", 400);

  const payload: any = {
    merchantId,
    label: input.label.trim(),
    address: input.address.trim(),
    city: (input.city || "").trim(),
    lat: input.lat ?? null,
    lon: input.lon ?? null,
    isDefault: input.isDefault === true,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  let id: string;
  if (input.id) {
    // Checked, not trusted. Without this, passing another partner's address id
    // would rewrite their location and move it to this account, because the
    // payload carries this merchantId.
    const existing = await db.collection("partnerAddresses").doc(input.id).get();
    if (!existing.exists || (existing.data() as any)?.merchantId !== merchantId) {
      throw createError("Not found", 404);
    }
    await existing.ref.set(payload, { merge: true });
    id = input.id;
  } else {
    id = (
      await db.collection("partnerAddresses").add({
        ...payload,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    ).id;
  }

  // Only one default, or "default" means nothing.
  if (payload.isDefault) {
    const others = await db
      .collection("partnerAddresses")
      .where("merchantId", "==", merchantId)
      .get();
    await Promise.all(
      others.docs
        .filter((d) => d.id !== id)
        .map((d) => d.ref.update({ isDefault: false }))
    );
  }

  const doc = await db.collection("partnerAddresses").doc(id).get();
  return { id, ...(doc.data() as any) } as PartnerAddress;
};

export const deleteAddress = async (merchantId: string, id: string) => {
  const doc = await db.collection("partnerAddresses").doc(id).get();
  if (!doc.exists) return;
  // A partner must never be able to delete another partner's location by id.
  if ((doc.data() as any)?.merchantId !== merchantId) {
    throw createError("Not found", 404);
  }
  await doc.ref.delete();
};

// ── distance ─────────────────────────────────────────────────────────────────

export type DistanceResult =
  | { ok: true; distanceKm: number; durationMin: number | null; source: "maps" }
  | { ok: false; reason: string };

/*
 * A note on what is deliberately absent here.
 *
 * When routing is unavailable, it is tempting to geocode both addresses and
 * hand back the crow-flies distance as a floor the hand-entered figure must
 * clear. That was built and then taken out, because geocoding on this project
 * is not accurate enough on the addresses this portal actually receives:
 * "Railway Station, Ratlam" resolves to a road 34 km from Ratlam, and "Shop 4,
 * near the clock tower" falls back to the city centroid with partial_match set.
 * A floor derived from those points refuses correct distances, which is a worse
 * failure than having no floor — it stops a real delivery over a number we
 * guessed. If road distance cannot be had, the screen says so and the partner
 * types a figure that is labelled as typed, everywhere it is shown.
 */

/**
 * Road distance between two addresses, from Google.
 *
 * Measured on the server so the Maps key never reaches a browser. The brief
 * puts it in NEXT_PUBLIC_GOOGLE_MAPS_API_KEY, which ships the key to every
 * partner's device — and that key is currently unrestricted.
 *
 * Returns a reason rather than a number when Google cannot answer. A straight
 * line between two points is not a delivery distance, and quoting one as if it
 * were is how a partner is charged for 4 km of road priced as 3 km of air.
 */
export const roadDistance = async (
  origin: string,
  destination: string
): Promise<DistanceResult> => {
  const key =
    process.env.GOOGLE_MAPS_API_KEY ||
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY ||
    "";
  if (!key) return { ok: false, reason: "Maps is not configured on this server" };
  if (!origin?.trim() || !destination?.trim()) {
    return { ok: false, reason: "Both addresses are needed" };
  }

  try {
    // The Routes API, not Distance Matrix. Distance Matrix is a legacy API and
    // is not enabled on this project — it answers every request with a notice
    // telling you to switch, which read as "no route found" until it was tried
    // against the real key.
    const res = await fetch(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          // Routes refuses a request with no field mask, and billing is charged
          // by the fields asked for, so this asks for the two we use.
          "X-Goog-FieldMask": "routes.distanceMeters,routes.duration",
        },
        body: JSON.stringify({
          origin: { address: origin },
          destination: { address: destination },
          travelMode: "DRIVE",
          // TRAFFIC_UNAWARE: the fee comes from distance, and a traffic-aware
          // route costs more per call and can return a longer way round.
          routingPreference: "TRAFFIC_UNAWARE",
          regionCode: "IN",
        }),
        signal: AbortSignal.timeout(12_000),
      }
    );

    const data: any = await res.json().catch(() => null);

    if (!res.ok) {
      // Google's message names APIs and gRPC methods. A shopkeeper reads this
      // on the order screen, so the cause is logged for us and they are told
      // what to do instead. "Could not reach Maps" is also the honest answer:
      // whether the key is blocked or the service is down, we have no
      // measurement, and the screen must not imply we do.
      console.error(
        `[partner] Routes API refused (${res.status}): ${data?.error?.message ?? "no message"}`
      );
      return { ok: false, reason: "we could not reach Google Maps just now" };
    }

    const route = data?.routes?.[0];
    if (!route || typeof route.distanceMeters !== "number") {
      return {
        ok: false,
        reason: "Google Maps found no driving route between these addresses",
      };
    }

    // duration comes back as a string like "842s".
    const seconds = Number(String(route.duration ?? "").replace(/[^0-9.]/g, ""));

    return {
      ok: true,
      distanceKm: Math.round((route.distanceMeters / 1000) * 100) / 100,
      durationMin: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds / 60) : null,
      source: "maps",
    };
  } catch (e: any) {
    console.error(`[partner] Routes API call failed: ${e?.message}`);
    return { ok: false, reason: "we could not reach Google Maps just now" };
  }
};

// ── COD settlement ───────────────────────────────────────────────────────────

/**
 * Cash the captain collected on the partner's behalf, and the record of handing
 * it back.
 *
 * Only a delivered order has cash in it. An order that is still being carried
 * has collected nothing, so counting it as owed would show a partner money we
 * do not hold — and the figure would never come down, because nothing settles
 * an order that was never collected on.
 */

export interface CodSettlement {
  id: string;
  merchantId: string;
  amount: number;
  orderCount: number;
  method: string;
  reference?: string | null;
  note?: string | null;
  settledAt?: Date;
  settledBy?: string | null;
}

const mapSettlement = (id: string, x: any): CodSettlement => ({
  id,
  merchantId: x.merchantId,
  amount: Number(x.amount) || 0,
  orderCount: Number(x.orderCount) || 0,
  method: x.method || "bank",
  reference: x.reference ?? null,
  note: x.note ?? null,
  settledAt: x.settledAt?.toDate?.(),
  settledBy: x.settledBy ?? null,
});

export const listSettlements = async (merchantId: string): Promise<CodSettlement[]> => {
  const snap = await db
    .collection("codSettlements")
    .where("merchantId", "==", merchantId)
    .get();
  return snap.docs
    .map((d) => mapSettlement(d.id, d.data()))
    // Sorted here rather than in the query, so a missing composite index cannot
    // take the settlements screen down with a 500.
    .sort((a, b) => (b.settledAt?.getTime() ?? 0) - (a.settledAt?.getTime() ?? 0));
};

/** Delivered orders whose cash has not been handed back yet. */
export const listCodOutstanding = async (merchantId: string) => {
  const snap = await db.collection("bookings").where("merchantId", "==", merchantId).get();
  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        trackingNumber: x.trackingNumber,
        status: x.status,
        codAmount: Number(x.codAmount) || 0,
        codStage: x.codStage ?? null,
        dropName: x.drop?.name ?? null,
        deliveredAt: x.deliveredAt?.toDate?.() ?? x.updatedAt?.toDate?.() ?? null,
      };
    })
    .filter((o) => o.status === "Delivered" && o.codAmount > 0 && o.codStage !== "settled")
    .sort((a, b) => (a.deliveredAt?.getTime() ?? 0) - (b.deliveredAt?.getTime() ?? 0));
};

/**
 * Records a hand-back of collected cash, and marks those orders settled.
 *
 * An operator action, not a partner one — a partner marking their own COD as
 * received would make the ledger worthless. The orders and the settlement row
 * are written in one batch, so a settlement cannot exist for orders that are
 * still outstanding, nor orders be marked settled with no record of the payment.
 */
export const settleCod = async (
  merchantId: string,
  input: { orderIds?: string[]; method?: string; reference?: string; note?: string },
  settledBy: string
) => {
  const outstanding = await listCodOutstanding(merchantId);
  if (outstanding.length === 0) {
    throw createError("This partner has no outstanding COD to settle", 400);
  }

  const wanted = input.orderIds?.length
    ? outstanding.filter((o) => input.orderIds!.includes(o.id))
    : outstanding;

  if (wanted.length === 0) {
    // Named orders that are not outstanding are refused rather than ignored: a
    // settlement for ₹0 against the wrong ids is worse than an error.
    throw createError("None of those orders have outstanding COD", 400);
  }

  const amount = wanted.reduce((s, o) => s + o.codAmount, 0);
  const batch = db.batch();
  const ref = db.collection("codSettlements").doc();

  batch.set(ref, {
    merchantId,
    amount,
    orderCount: wanted.length,
    orderIds: wanted.map((o) => o.id),
    method: input.method || "bank",
    reference: input.reference?.trim() || null,
    note: input.note?.trim() || null,
    settledBy,
    settledAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  wanted.forEach((o) => {
    batch.update(db.collection("bookings").doc(o.id), {
      codStage: "settled",
      codSettlementId: ref.id,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  await batch.commit();
  return { id: ref.id, amount, orderCount: wanted.length };
};
