/**
 * The operator's side of the partner portal.
 *
 * Deliberately a separate file from partnerService. That one runs on a partner's
 * own token and may only ever touch their own record; everything here runs on an
 * admin's token and reaches across all of them. Keeping the two apart means a
 * function written for an operator can never be wired into a partner route by
 * accident, because it does not live where the partner routes look.
 *
 * Every function that moves money does it inside a Firestore transaction and
 * writes a wallet transaction row in the same commit. A balance that changed
 * with no row to explain it is the one thing a prepaid ledger cannot survive.
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import { hashPassword } from "./partnerAuthService";

// ── partners ─────────────────────────────────────────────────────────────────

export interface PartnerRow {
  id: string;
  name: string;
  ownerName?: string;
  email: string;
  phone?: string;
  city: string;
  businessType?: string;
  status: "active" | "blocked";
  walletBalance: number;
  createdAt?: Date;
}

const mapRow = (id: string, d: any): PartnerRow => ({
  id,
  name: d.name || "",
  ownerName: d.ownerName || "",
  email: d.email || "",
  phone: d.phone || "",
  city: d.city || "",
  businessType: d.businessType || "",
  status: d.status === "blocked" ? "blocked" : "active",
  walletBalance: Number(d.walletBalance) || 0,
  createdAt: d.createdAt?.toDate?.(),
});

/**
 * The partner list.
 *
 * Read in one go and filtered in memory. The alternative is a composite index
 * per combination of city, status and sort order, and this collection holds
 * businesses we have signed — tens, not millions.
 */
export const listPartners = async (f: {
  search?: string;
  city?: string;
  status?: string;
} = {}): Promise<PartnerRow[]> => {
  const snap = await db.collection("merchants").get();
  const q = (f.search || "").trim().toLowerCase();

  return snap.docs
    .map((d) => mapRow(d.id, d.data()))
    .filter((p) => {
      if (f.city && p.city.toLowerCase() !== f.city.toLowerCase()) return false;
      if (f.status && p.status !== f.status) return false;
      if (q) {
        const hay = [p.name, p.email, p.phone, p.ownerName, p.city];
        if (!hay.some((v) => String(v || "").toLowerCase().includes(q))) return false;
      }
      return true;
    })
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
};

/** Headline numbers for the partners screen. */
export const partnersSummary = async () => {
  const partners = await listPartners();
  const topups = await db
    .collection("topupRequests")
    .where("status", "==", "pending")
    .get();

  return {
    total: partners.length,
    active: partners.filter((p) => p.status === "active").length,
    blocked: partners.filter((p) => p.status === "blocked").length,
    walletFloat: partners.reduce((s, p) => s + p.walletBalance, 0),
    pendingTopups: topups.size,
    pendingTopupValue: topups.docs.reduce((s, d) => s + (Number(d.data().amount) || 0), 0),
  };
};

export const getPartner = async (id: string): Promise<PartnerRow> => {
  const doc = await db.collection("merchants").doc(id).get();
  if (!doc.exists) throw createError("Partner not found", 404);
  return mapRow(doc.id, doc.data());
};

/**
 * One partner, with the numbers an operator needs before acting on them.
 *
 * COD is counted only on delivered orders, the same rule the partner's own
 * screens use. Two surfaces disagreeing about how much cash is owed is worse
 * than either of them being a little stale.
 */
export const getPartnerDetail = async (id: string) => {
  const partner = await getPartner(id);

  const bookings = await db.collection("bookings").where("merchantId", "==", id).get();
  const orders = bookings.docs.map((d) => {
    const x = d.data();
    return {
      status: String(x.status),
      fee: Number(x.partnerFee ?? x.fare) || 0,
      cod: Number(x.codAmount) || 0,
      codStage: x.codStage ?? null,
      createdAt: x.createdAt?.toDate?.() ?? null,
    };
  });

  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  const [txns, topups, settlements] = await Promise.all([
    db.collection("walletTxns").where("merchantId", "==", id).get(),
    db.collection("topupRequests").where("merchantId", "==", id).get(),
    db.collection("codSettlements").where("merchantId", "==", id).get(),
  ]);

  return {
    partner,
    stats: {
      ordersTotal: orders.length,
      ordersThisMonth: orders.filter((o) => o.createdAt && o.createdAt >= startOfMonth).length,
      delivered: orders.filter((o) => o.status === "Delivered").length,
      cancelled: orders.filter((o) => o.status === "Cancelled").length,
      active: orders.filter((o) => ["Created", "Picked", "Shipped"].includes(o.status)).length,
      // Cancelled orders were refunded, so their fee is not revenue.
      feesBilled: orders
        .filter((o) => o.status !== "Cancelled")
        .reduce((s, o) => s + o.fee, 0),
      codOutstanding: orders
        .filter((o) => o.status === "Delivered" && o.cod > 0 && o.codStage !== "settled")
        .reduce((s, o) => s + o.cod, 0),
      codSettled: settlements.docs.reduce((s, d) => s + (Number(d.data().amount) || 0), 0),
      lastOrderAt:
        orders
          .map((o) => o.createdAt?.getTime() ?? 0)
          .reduce((a, b) => Math.max(a, b), 0) || null,
    },
    transactions: txns.docs
      .map((d) => {
        const x = d.data();
        return {
          id: d.id,
          type: x.type,
          amount: Number(x.amount) || 0,
          balanceAfter: Number(x.balanceAfter) || 0,
          orderId: x.orderId ?? null,
          reason: x.reason ?? null,
          actorId: x.actorId ?? null,
          createdAt: x.createdAt?.toDate?.() ?? null,
        };
      })
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
      .slice(0, 50),
    topupRequests: topups.docs
      .map((d) => {
        const x = d.data();
        return {
          id: d.id,
          amount: Number(x.amount) || 0,
          utr: x.utr,
          status: x.status,
          reason: x.reason ?? null,
          createdAt: x.createdAt?.toDate?.() ?? null,
        };
      })
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)),
  };
};

const EDITABLE = ["name", "ownerName", "phone", "city", "businessType"] as const;

export const updatePartner = async (
  id: string,
  patch: Record<string, unknown>
): Promise<PartnerRow> => {
  const ref = db.collection("merchants").doc(id);
  if (!(await ref.get()).exists) throw createError("Partner not found", 404);

  const update: Record<string, unknown> = {};
  for (const key of EDITABLE) {
    if (typeof patch[key] === "string") update[key] = String(patch[key]).trim();
  }
  // Only these fields, by name. Spreading the body would let a request set
  // walletBalance or passwordHash directly, which are the two things that must
  // only ever move through their own audited paths.
  if (patch.status === "active" || patch.status === "blocked") {
    update.status = patch.status;
  }

  if (Object.keys(update).length === 0) throw createError("Nothing to update", 400);
  if (update.name === "") throw createError("Business name cannot be empty", 400);
  if (update.city === "") throw createError("City cannot be empty", 400);

  update.updatedAt = admin.firestore.FieldValue.serverTimestamp();
  await ref.update(update);
  return getPartner(id);
};

export const resetPartnerPassword = async (id: string, password: string) => {
  if ((password || "").length < 8) {
    throw createError("Password must be at least 8 characters", 400);
  }
  const ref = db.collection("merchants").doc(id);
  if (!(await ref.get()).exists) throw createError("Partner not found", 404);
  await ref.update({
    passwordHash: await hashPassword(password),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  // The new password is not returned or logged. Whoever set it already has it.
  return { ok: true };
};

// ── wallet ───────────────────────────────────────────────────────────────────

/**
 * A manual credit or debit, with a reason attached.
 *
 * A debit is allowed to take the balance below zero. The case it exists for is
 * clawing back a top-up that was credited in error and already spent — refusing
 * would leave the operator unable to correct our own mistake, and a negative
 * balance is both visible and accurate: the partner owes us. Nothing can be
 * ordered until it is back above the cheapest fee, which is the right outcome.
 */
export const adjustWallet = async (
  merchantId: string,
  amount: number,
  reason: string,
  actorId: string
) => {
  const value = Number(amount);
  if (!Number.isFinite(value) || value === 0) {
    throw createError("Enter an amount to add or remove", 400);
  }
  if (!reason?.trim()) {
    throw createError("A reason is required for a manual wallet change", 400);
  }

  const merchantRef = db.collection("merchants").doc(merchantId);
  const txnRef = db.collection("walletTxns").doc();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(merchantRef);
    if (!snap.exists) throw createError("Partner not found", 404);

    const before = Number(snap.data()?.walletBalance) || 0;
    const after = Math.round((before + value) * 100) / 100;

    tx.set(txnRef, {
      merchantId,
      type: "adjustment",
      amount: value,
      balanceAfter: after,
      orderId: null,
      reason: reason.trim(),
      actorId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.update(merchantRef, {
      walletBalance: after,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return { before, after, amount: value };
  });
};

// ── top-up requests ──────────────────────────────────────────────────────────

export const listAllTopups = async (status?: string) => {
  const snap = await db.collection("topupRequests").get();

  // The partner's name is what an operator recognises; the merchant id is not.
  const names = new Map<string, string>();
  const merchants = await db.collection("merchants").get();
  merchants.docs.forEach((d) => names.set(d.id, d.data().name || d.data().email || d.id));

  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        merchantId: x.merchantId,
        merchantName: names.get(x.merchantId) ?? "(unknown partner)",
        amount: Number(x.amount) || 0,
        utr: x.utr,
        status: x.status as "pending" | "approved" | "rejected",
        reason: x.reason ?? null,
        reviewedBy: x.reviewedBy ?? null,
        createdAt: x.createdAt?.toDate?.() ?? null,
        reviewedAt: x.reviewedAt?.toDate?.() ?? null,
      };
    })
    .filter((r) => !status || r.status === status)
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
};

/**
 * Approve or reject a top-up.
 *
 * The whole thing is one transaction, and it begins by re-reading the request
 * and refusing anything that is not still pending. Two operators clicking
 * Approve on the same row a second apart would otherwise credit the money
 * twice, and nothing downstream would ever notice.
 */
export const reviewTopup = async (
  requestId: string,
  action: "approve" | "reject",
  actorId: string,
  reason?: string
) => {
  if (action !== "approve" && action !== "reject") {
    throw createError("Action must be approve or reject", 400);
  }
  if (action === "reject" && !reason?.trim()) {
    throw createError("Give a reason so the partner knows why", 400);
  }

  const reqRef = db.collection("topupRequests").doc(requestId);
  const txnRef = db.collection("walletTxns").doc();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(reqRef);
    if (!snap.exists) throw createError("Top-up request not found", 404);
    const r = snap.data() as any;

    if (r.status !== "pending") {
      throw createError(`This request was already ${r.status}`, 409);
    }

    if (action === "reject") {
      tx.update(reqRef, {
        status: "rejected",
        reason: reason!.trim(),
        reviewedBy: actorId,
        reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { credited: 0, status: "rejected" as const };
    }

    const merchantRef = db.collection("merchants").doc(String(r.merchantId));
    const mSnap = await tx.get(merchantRef);
    if (!mSnap.exists) throw createError("The partner on this request no longer exists", 404);

    const amount = Number(r.amount) || 0;
    if (!(amount > 0)) throw createError("This request has no amount to credit", 400);

    const before = Number(mSnap.data()?.walletBalance) || 0;
    const after = Math.round((before + amount) * 100) / 100;

    tx.update(reqRef, {
      status: "approved",
      reviewedBy: actorId,
      reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.set(txnRef, {
      merchantId: r.merchantId,
      type: "topup",
      amount,
      balanceAfter: after,
      orderId: null,
      utr: r.utr ?? null,
      reason: `Top-up verified${r.utr ? ` — UTR ${r.utr}` : ""}`,
      actorId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.update(merchantRef, {
      walletBalance: after,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return { credited: amount, status: "approved" as const, balanceAfter: after };
  });
};

// ── rate cards ───────────────────────────────────────────────────────────────

export const listRateCards = async () => {
  const snap = await db.collection("rateCards").get();
  return snap.docs
    .map((d) => {
      const x = d.data();
      return {
        id: d.id,
        city: x.city || "",
        slabs: Array.isArray(x.slabs)
          ? [...x.slabs]
              .map((s: any) => ({ upToKm: Number(s.upToKm), fee: Number(s.fee) }))
              .sort((a, b) => a.upToKm - b.upToKm)
          : [],
        foodFlatFee: x.foodFlatFee ?? null,
        foodUpToKm: x.foodUpToKm ?? null,
        updatedAt: x.updatedAt?.toDate?.() ?? null,
      };
    })
    .sort((a, b) => a.city.localeCompare(b.city));
};

/**
 * Create or replace a city's rate card.
 *
 * Validated rather than trusted, because every figure here becomes a price a
 * partner is charged. Slabs must be positive, ascending and fee-bearing; a card
 * with a zero or out-of-order slab would quote nonsense and nothing downstream
 * would catch it.
 */
export const upsertRateCard = async (input: {
  id?: string;
  city: string;
  slabs: { upToKm: number; fee: number }[];
  foodFlatFee?: number | null;
  foodUpToKm?: number | null;
}) => {
  const city = String(input.city || "").trim();
  if (!city) throw createError("Choose a city", 400);

  const slabs = (Array.isArray(input.slabs) ? input.slabs : [])
    .map((s) => ({ upToKm: Number(s.upToKm), fee: Number(s.fee) }))
    .filter((s) => Number.isFinite(s.upToKm) && Number.isFinite(s.fee))
    .sort((a, b) => a.upToKm - b.upToKm);

  if (slabs.length === 0) throw createError("Add at least one distance slab", 400);
  if (slabs.some((s) => s.upToKm <= 0)) {
    throw createError("Every slab needs a distance above 0 km", 400);
  }
  if (slabs.some((s) => s.fee <= 0)) {
    throw createError("Every slab needs a fee above ₹0", 400);
  }
  for (let i = 1; i < slabs.length; i++) {
    if (slabs[i].upToKm === slabs[i - 1].upToKm) {
      throw createError(`Two slabs both end at ${slabs[i].upToKm} km`, 400);
    }
  }

  const foodFlatFee =
    input.foodFlatFee == null || input.foodFlatFee === ("" as any)
      ? null
      : Number(input.foodFlatFee);
  const foodUpToKm =
    input.foodUpToKm == null || input.foodUpToKm === ("" as any)
      ? null
      : Number(input.foodUpToKm);

  // Half a food rule prices nothing — a flat fee with no limit would apply at
  // any distance, and a limit with no fee does nothing at all.
  if ((foodFlatFee == null) !== (foodUpToKm == null)) {
    throw createError("A food rate needs both a flat fee and a distance limit", 400);
  }
  if (foodFlatFee != null && !(foodFlatFee > 0)) {
    throw createError("The food flat fee must be above ₹0", 400);
  }
  if (foodUpToKm != null && !(foodUpToKm > 0)) {
    throw createError("The food distance limit must be above 0 km", 400);
  }

  const payload = {
    city,
    slabs,
    foodFlatFee,
    foodUpToKm,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  // One card per city, matched case-insensitively — "Ratlam" and "ratlam" must
  // not become two cards that quote different prices for the same place.
  const existing = await db.collection("rateCards").get();
  const match =
    (input.id && existing.docs.find((d) => d.id === input.id)) ||
    existing.docs.find(
      (d) => String(d.data().city || "").trim().toLowerCase() === city.toLowerCase()
    );

  if (match) {
    await match.ref.set(payload, { merge: true });
    return { id: match.id, created: false };
  }

  const ref = await db.collection("rateCards").add({
    ...payload,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { id: ref.id, created: true };
};

export const deleteRateCard = async (id: string) => {
  const ref = db.collection("rateCards").doc(id);
  const doc = await ref.get();
  if (!doc.exists) throw createError("Rate card not found", 404);

  // A city with partners still on it would lose the ability to price anything,
  // so the card cannot simply vanish from under them.
  const city = String(doc.data()?.city || "").trim().toLowerCase();
  const merchants = await db.collection("merchants").get();
  const onThisCity = merchants.docs.filter(
    (d) => String(d.data().city || "").trim().toLowerCase() === city
  );
  if (onThisCity.length > 0) {
    throw createError(
      `${onThisCity.length} partner(s) are in this city and could not place orders without a card. Move them first.`,
      409
    );
  }

  await ref.delete();
  return { ok: true };
};
