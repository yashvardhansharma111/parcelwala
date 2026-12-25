/**
 * Placing, listing and cancelling a partner's delivery orders.
 *
 * A partner order is an ordinary booking with `source: "Portal"` and a
 * `merchantId`. It is dispatched by the same code that dispatches a customer
 * order, so it inherits declined-offer handling, the 30-second offer window,
 * the 5-minute auto-cancel, radius and staleness rules, service areas and the
 * transaction that stops two riders taking one job. None of that had to be
 * rebuilt, and the Captain app needs no change to see these orders.
 *
 * The wallet is prepaid. The fee is debited in the same Firestore transaction
 * that writes the booking, because a fee taken with no order and an order
 * placed with no fee are both money going missing, in opposite directions.
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import {
  getMerchant,
  getRateCardForCity,
  quoteFee,
  type OrderType,
} from "./partnerService";

export interface PlaceOrderInput {
  pickup: { address: string; city: string; lat?: number | null; lon?: number | null };
  drop: {
    address: string;
    city?: string;
    name: string;
    phone: string;
    lat?: number | null;
    lon?: number | null;
  };
  distanceKm: number;
  /** True when the distance came from Maps rather than being typed in. */
  distanceFromMaps?: boolean;
  orderType?: OrderType;
  codAmount?: number;
  note?: string;
}

/**
 * Portal orders get their own daily series, numbered from a counter document
 * read inside the order transaction.
 *
 * The obvious version — count today's Portal bookings and add one — needs a
 * composite index on (source, createdAt). Without it the count throws, and
 * catching that to fall back on zero numbers every order of the day PWB-...-0001.
 * It did exactly that. A counter needs no index, cannot fail quietly, and two
 * orders placed in the same instant cannot take the same number because the
 * read and the increment are in one transaction.
 */
const istStamp = (d: Date): string => {
  // The series is dated by the partner's day, not the server's.
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return `${String(ist.getUTCDate()).padStart(2, "0")}${String(ist.getUTCMonth() + 1).padStart(2, "0")}${String(ist.getUTCFullYear()).slice(-2)}`;
};

const nextTrackingNumber = (
  tx: admin.firestore.Transaction,
  counterSnap: admin.firestore.DocumentSnapshot,
  stamp: string
): string => {
  const seq = (Number(counterSnap.data()?.seq) || 0) + 1;
  tx.set(
    counterSnap.ref,
    { seq, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true }
  );
  return `PWB-${stamp}-${String(seq).padStart(4, "0")}`;
};

/** What this order would cost, without placing it. Drives the estimate screen. */
export const quoteOrder = async (
  merchantId: string,
  distanceKm: number,
  orderType: OrderType = "standard",
  cityOverride?: string
) => {
  const merchant = await getMerchant(merchantId);
  if (!merchant) throw createError("Partner account not found", 404);

  const city = (cityOverride || merchant.city || "").trim();
  const card = await getRateCardForCity(city);
  const quote = quoteFee(card, distanceKm, orderType);

  return {
    city,
    hasRateCard: !!card,
    walletBalance: merchant.walletBalance,
    ...quote,
    balanceAfter: quote.ok ? merchant.walletBalance - quote.fee : merchant.walletBalance,
    sufficient: quote.ok ? merchant.walletBalance >= quote.fee : false,
  };
};

export const placeOrder = async (merchantId: string, input: PlaceOrderInput) => {
  if (!input.pickup?.address?.trim()) throw createError("Choose a pickup location", 400);
  if (!input.drop?.address?.trim()) throw createError("Enter the drop address", 400);
  if (!input.drop?.name?.trim()) throw createError("Enter the receiver's name", 400);
  if (!/^\d{10}$/.test(String(input.drop?.phone || "").replace(/\D/g, ""))) {
    throw createError("Enter a valid 10-digit receiver phone number", 400);
  }
  if (!(Number(input.distanceKm) > 0)) {
    throw createError("Distance is needed before an order can be priced", 400);
  }

  const merchant = await getMerchant(merchantId);
  if (!merchant) throw createError("Partner account not found", 404);
  if (merchant.status === "blocked") {
    throw createError("This account is blocked. Please contact Parcelwalah.", 403);
  }

  const orderType: OrderType = input.orderType === "food" ? "food" : "standard";
  const city = (input.pickup.city || merchant.city || "").trim();
  const card = await getRateCardForCity(city);
  const quote = quoteFee(card, Number(input.distanceKm), orderType);
  if (!quote.ok) throw createError(quote.reason, 400);

  const fee = quote.fee;
  const codAmount = Math.max(0, Number(input.codAmount) || 0);
  const phone = String(input.drop.phone).replace(/\D/g, "").slice(-10);

  const bookingRef = db.collection("bookings").doc();
  const txnRef = db.collection("walletTxns").doc();
  const merchantRef = db.collection("merchants").doc(merchantId);
  const stamp = istStamp(new Date());
  const counterRef = db.collection("counters").doc(`portalOrders-${stamp}`);

  // One transaction. The balance and the order number are both read inside it,
  // so two orders placed at the same moment can neither pass a check made
  // against a stale balance nor be given the same tracking number.
  const tracking = await db.runTransaction(async (tx) => {
    const snap = await tx.get(merchantRef);
    const counterSnap = await tx.get(counterRef);
    const tracking = nextTrackingNumber(tx, counterSnap, stamp);
    const balance = Number(snap.data()?.walletBalance) || 0;
    if (balance < fee) {
      throw createError(
        `Wallet balance is ₹${balance}. This order costs ₹${fee}. Please top up.`,
        400
      );
    }

    tx.set(bookingRef, {
      // Who it belongs to. userId is the merchant so every existing query that
      // groups by user keeps working without knowing what a merchant is.
      userId: merchantId,
      merchantId,
      merchantName: merchant.name,
      source: "Portal",

      pickup: {
        name: merchant.name,
        phone: merchant.phone || "",
        address: input.pickup.address.trim(),
        city,
        lat: input.pickup.lat ?? null,
        lon: input.pickup.lon ?? null,
      },
      drop: {
        name: input.drop.name.trim(),
        phone: `+91${phone}`,
        address: input.drop.address.trim(),
        city: (input.drop.city || city).trim(),
        lat: input.drop.lat ?? null,
        lon: input.drop.lon ?? null,
      },
      parcelDetails: {
        type: orderType === "food" ? "Food" : "Package",
        weight: 1,
        description: input.note?.trim() || "",
      },

      status: "Created",
      assignmentStatus: "unassigned",
      serviceType: "hyperlocal",
      paymentStatus: "paid", // the partner has already paid us, from the wallet
      // Never "cod", even when there is cash to collect.
      //
      // `paymentMethod: "cod"` means the delivery fare itself is paid in cash
      // and the rider keeps their share of it. A portal order's fee came out of
      // the merchant's wallet before this was ever offered, so the rider is
      // owed it from us. Marking it "cod" sent the rider down the cash-earning
      // path: told they already hold ₹45 they never received, and charged
      // commission on it. `codAmount` is what says there is cash at the door.
      paymentMethod: "online",
      trackingNumber: tracking,

      // The partner's price, kept apart from `fare`. `fare` is what the rider's
      // earning is worked out from; this is what the partner was charged.
      partnerFee: fee,
      partnerSlab: quote.slabLabel,
      fare: fee,
      distanceKm: Number(input.distanceKm),
      distanceFromMaps: input.distanceFromMaps === true,

      codAmount,
      codStage: codAmount > 0 ? "pending" : null,

      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    tx.set(txnRef, {
      merchantId,
      type: "debit",
      amount: -fee,
      balanceAfter: balance - fee,
      orderId: bookingRef.id,
      reason: `Order ${tracking}`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    tx.update(merchantRef, {
      walletBalance: balance - fee,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return tracking;
  });

  // Outside the transaction on purpose: a dispatch that fails must not undo a
  // paid-for order. The sweep picks up anything that was not offered.
  import("./dispatchService")
    .then((m) => m.offerBookingToNearbyRiders(bookingRef.id))
    .catch((e) => console.error(`[partner] dispatch failed for ${tracking}:`, e?.message));

  return { id: bookingRef.id, trackingNumber: tracking, fee, codAmount };
};

/**
 * A date a partner picked means that date in India, not in UTC.
 *
 * `new Date("2026-10-26")` is midnight UTC, which is 5:30 am in Ratlam — so a
 * "today" filter silently dropped every order placed before half past five in
 * the morning, and the first order of the day is exactly the one a shop checks
 * on. Both ends are resolved against IST; a full timestamp is honoured as given.
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const istDayStart = (v?: string): Date | null => {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(Date.parse(`${v}T00:00:00Z`) - IST_OFFSET_MS);
  return new Date(v);
};

const istDayEnd = (v?: string): Date | null => {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return new Date(Date.parse(`${v}T23:59:59.999Z`) - IST_OFFSET_MS);
  }
  return new Date(v);
};

export interface OrderFilters {
  status?: string;
  city?: string;
  codOnly?: boolean;
  from?: string;
  to?: string;
  search?: string;
}

export const listOrders = async (merchantId: string, f: OrderFilters = {}) => {
  // Filtered in memory after one indexed query. Stacking equality filters and a
  // date range needs a composite index per combination, and the filters here are
  // meant to be used together.
  const snap = await db.collection("bookings").where("merchantId", "==", merchantId).get();

  const from = istDayStart(f.from);
  const to = istDayEnd(f.to);
  const q = (f.search || "").trim().toLowerCase();

  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        trackingNumber: x.trackingNumber,
        status: x.status,
        assignmentStatus: x.assignmentStatus,
        pickup: x.pickup,
        drop: x.drop,
        city: x.pickup?.city,
        distanceKm: x.distanceKm ?? null,
        fee: x.partnerFee ?? x.fare ?? 0,
        slab: x.partnerSlab ?? null,
        codAmount: x.codAmount ?? 0,
        codStage: x.codStage ?? null,
        riderName: x.riderName ?? null,
        riderPhone: x.status === "Delivered" ? null : x.riderPhone ?? null,
        source: x.source ?? "App",
        createdAt: x.createdAt?.toDate?.() ?? null,
        timeline: x.timeline ?? [],
      };
    })
    .filter((o) => {
      if (f.status && o.status !== f.status) return false;
      if (f.city && String(o.city || "").toLowerCase() !== f.city.toLowerCase()) return false;
      if (f.codOnly && !(o.codAmount > 0)) return false;
      if (from && o.createdAt && o.createdAt < from) return false;
      if (to && o.createdAt && o.createdAt > to) return false;
      if (q) {
        const hay = [o.trackingNumber, o.drop?.phone, o.drop?.name].filter(Boolean);
        if (!hay.some((v) => String(v).toLowerCase().includes(q))) return false;
      }
      return true;
    })
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
};

export const getOrder = async (merchantId: string, orderId: string) => {
  const doc = await db.collection("bookings").doc(orderId).get();
  if (!doc.exists) throw createError("Order not found", 404);
  const x = doc.data() as any;
  // Checked rather than trusted: an order id is guessable, and one partner must
  // never be able to read another's delivery by asking for it.
  if (x.merchantId !== merchantId) throw createError("Order not found", 404);

  // Listed field by field rather than spread. A spread of the booking document
  // hands the partner every field the schema grows from now on — the drop OTP,
  // internal dispatch state, whatever lands next — without anyone deciding to.
  const phase = String(x.riderPhase || "");
  return {
    id: doc.id,
    trackingNumber: x.trackingNumber ?? null,
    status: x.status,
    assignmentStatus: x.assignmentStatus ?? null,
    riderPhase: phase || null,
    source: x.source ?? "App",
    serviceType: x.serviceType ?? null,

    pickup: x.pickup ?? null,
    drop: x.drop ?? null,
    parcelDetails: x.parcelDetails ?? null,

    distanceKm: x.distanceKm ?? null,
    distanceFromMaps: x.distanceFromMaps === true,
    fee: x.partnerFee ?? x.fare ?? 0,
    partnerSlab: x.partnerSlab ?? null,
    codAmount: x.codAmount ?? 0,
    codStage: x.codStage ?? null,

    riderName: x.riderName ?? null,
    riderPhone: x.status === "Delivered" ? null : x.riderPhone ?? null,

    // The pickup code the rider may ask for. It exists only once a captain has
    // accepted, and the portal is where the shop reads it from — a merchant has
    // no customer app to be notified in.
    pickupOtp: x.pickupOtp ?? null,
    // Whether it will actually be asked for. The server decides this when the
    // captain marks Arrived, from where they really were; until then it is not
    // yet known, which the portal says rather than guessing.
    pickupOtpRequired: x.pickupOtpRequired ?? null,
    pickupOtpVerified: x.pickupOtpVerified === true,
    arrivedDistanceM: x.arrivedDistanceM ?? null,

    // The receiver gets this by SMS. It is shown to the partner only once the
    // captain is at the door, which is the only point at which relaying it by
    // hand is a useful fallback — and the same point the customer app reveals it.
    dropOtp: phase === "reached_drop" && x.dropOtpVerified !== true ? x.dropOtp ?? null : null,

    cancellationReason: x.cancellationReason ?? null,
    cancelledBy: x.cancelledBy ?? null,
    timeline: x.timeline ?? [],
    createdAt: x.createdAt?.toDate?.() ?? null,
  };
};

/**
 * Cancel and refund, allowed only before pickup.
 *
 * After pickup the rider has already done the work, so a refund would take the
 * fee back out of a delivery that happened.
 */
export const cancelOrder = async (merchantId: string, orderId: string) => {
  const bookingRef = db.collection("bookings").doc(orderId);
  const merchantRef = db.collection("merchants").doc(merchantId);
  const txnRef = db.collection("walletTxns").doc();

  const refunded = await db.runTransaction(async (tx) => {
    const snap = await tx.get(bookingRef);
    if (!snap.exists) throw createError("Order not found", 404);
    const b = snap.data() as any;
    if (b.merchantId !== merchantId) throw createError("Order not found", 404);

    if (!["Created"].includes(b.status) || b.riderPhase === "pickup_verified") {
      throw createError("This order has already been picked up and cannot be cancelled.", 400);
    }
    if (b.status === "Cancelled") throw createError("This order is already cancelled.", 400);

    const mSnap = await tx.get(merchantRef);
    const balance = Number(mSnap.data()?.walletBalance) || 0;
    const fee = Number(b.partnerFee ?? b.fare) || 0;

    tx.update(bookingRef, {
      status: "Cancelled",
      cancelledBy: "partner",
      cancellationReason: "Cancelled by partner",
      cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
      assignmentStatus: "unassigned",
      offeredTo: [],
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (fee > 0) {
      tx.set(txnRef, {
        merchantId,
        type: "refund",
        amount: fee,
        balanceAfter: balance + fee,
        orderId,
        reason: `Cancelled ${b.trackingNumber}`,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      tx.update(merchantRef, {
        walletBalance: balance + fee,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return fee;
  });

  return { refunded };
};

/** Numbers for the dashboard: today's activity and what is outstanding. */
export const getDashboard = async (merchantId: string) => {
  const merchant = await getMerchant(merchantId);
  const orders = await listOrders(merchantId);

  // The cheapest fee in the partner's own card. Below this no order of any
  // length can be placed, which makes it the only honest point at which to
  // warn that the wallet is too low — a figure hardcoded in the portal would
  // be wrong for every city whose card differs.
  const card = await getRateCardForCity(merchant?.city || "");
  const cheapestFee = card
    ? Math.min(
        ...[
          ...card.slabs.map((s) => s.fee),
          ...(card.foodFlatFee != null ? [Number(card.foodFlatFee)] : []),
        ]
      )
    : null;

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const today = orders.filter((o) => o.createdAt && o.createdAt >= startOfDay);

  return {
    walletBalance: merchant?.walletBalance ?? 0,
    cheapestFee: Number.isFinite(cheapestFee as number) ? cheapestFee : null,
    placedToday: today.length,
    deliveredToday: today.filter((o) => o.status === "Delivered").length,
    activeNow: orders.filter((o) =>
      ["Created", "Picked", "Shipped"].includes(String(o.status))
    ).length,
    // Only a delivered order has cash in it. Counting one still in transit
    // showed a partner money we were not holding, and the figure could never
    // come down because nothing settles an uncollected order.
    pendingCod: orders
      .filter(
        (o) => o.status === "Delivered" && o.codAmount > 0 && o.codStage !== "settled"
      )
      .reduce((s, o) => s + o.codAmount, 0),
    recent: orders.slice(0, 5),
  };
};
