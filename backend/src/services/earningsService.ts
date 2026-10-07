/**
 * Earnings Service
 * Per-trip earnings, wallet balance, withdrawals, COD settlement
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import { AppCreds } from "../config/creds";
import { getPricingSettings } from "./pricingService";

export type TxnType =
  | "trip_earning"
  | "bonus"
  | "withdrawal"
  | "withdrawal_reversal"
  | "cod_deduction"
  | "cod_settlement"
  | "adjustment";

export type TxnStatus = "completed" | "pending" | "failed";
export type WithdrawalStatus = "pending" | "approved" | "processing" | "paid" | "rejected";

export interface EarningTransaction {
  id: string;
  riderId: string;
  type: TxnType;
  amount: number; // positive = credit, negative = debit
  bookingId?: string;
  note?: string;
  status: TxnStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface WalletSummary {
  balance: number;
  todayEarnings: number;
  weekEarnings: number;
  monthEarnings: number;
  pendingCodAmount: number;
  pendingWithdrawal: number;
  /** Withdrawals used in the rolling 7-day window. */
  withdrawalsThisWeek: number;
  /** How many the rider may still request this week. */
  withdrawalsRemaining: number;
}

/** Credit rider after successful delivery */
export const creditTripEarning = async (
  riderId: string,
  bookingId: string,
  fare: number
): Promise<void> => {
  const pricing = await getPricingSettings();
  const commPct = (pricing.platformCommissionPct ?? AppCreds.pricing.platformCommissionPct) / 100;
  const riderShare = Math.round(fare * (1 - commPct));
  const commPctDisplay = pricing.platformCommissionPct ?? AppCreds.pricing.platformCommissionPct;

  const ref = db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc();

  await ref.set({
    riderId,
    type: "trip_earning" as TxnType,
    amount: riderShare,
    bookingId,
    note: `Delivery fare ₹${fare} · Platform ${commPctDisplay}%`,
    status: "completed" as TxnStatus,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Update running balance atomically
  await db
    .collection("riderWallets")
    .doc(riderId)
    .set(
      { balance: admin.firestore.FieldValue.increment(riderShare) },
      { merge: true }
    );
};

/**
 * Record cash the rider is holding on the company's behalf.
 *
 * Called on delivery of a COD booking, alongside creditTripEarning. On a ₹100 COD
 * job the rider is credited their ₹80 share and debited the full ₹100 they took in
 * cash, leaving −₹20 owed until they deposit it. Without this debit the rider keeps
 * the cash *and* banks the earning, which is double payment.
 *
 * Unlike the previous version, this moves the wallet balance — a transaction row
 * alone never stopped anyone withdrawing money they still owed.
 */
export const debitCodCollected = async (
  riderId: string,
  bookingId: string,
  amount: number
): Promise<void> => {
  if (!amount || amount <= 0) return;

  const txnId = `cod_${bookingId}`;
  const ref = db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc(txnId);

  // Keyed by booking so a retried delivery can't debit the rider twice.
  const existing = await ref.get();
  if (existing.exists) return;

  await ref.set({
    riderId,
    type: "cod_deduction" as TxnType,
    amount: -amount,
    bookingId,
    note: `Cash collected from customer ₹${amount} — due for deposit`,
    status: "pending" as TxnStatus,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  await db
    .collection("riderWallets")
    .doc(riderId)
    .set(
      { balance: admin.firestore.FieldValue.increment(-amount) },
      { merge: true }
    );
};

/**
 * Admin confirms the rider handed the cash over — clears the debt.
 *
 * The +amount here is not a payment to the rider: it cancels the matching
 * cod_deduction so the balance returns to just their earnings. Net effect across
 * the pair is zero, which is why it must only ever run once per booking.
 */
export const settleCod = async (
  riderId: string,
  bookingId: string,
  amount: number,
  adminId: string
): Promise<void> => {
  const txnId = `codsettle_${bookingId}`;
  const txnRef = db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc(txnId);

  const existing = await txnRef.get();
  if (existing.exists) {
    throw createError("This COD collection has already been settled", 400);
  }

  await txnRef.set({
    riderId,
    type: "cod_settlement" as TxnType,
    amount,
    bookingId,
    note: `Cash deposit confirmed by admin ${adminId} — clears ₹${amount} due`,
    status: "completed" as TxnStatus,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Cancel out the deduction taken when the cash was collected.
  await db
    .collection("riderWallets")
    .doc(riderId)
    .set(
      { balance: admin.firestore.FieldValue.increment(amount) },
      { merge: true }
    );

  // Mark booking COD as settled
  await db.collection("bookings").doc(bookingId).update({
    codSettlementStatus: "settled",
    codSettledAt: admin.firestore.FieldValue.serverTimestamp(),
    codSettledBy: adminId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

/** How many withdrawals a rider may request in a rolling 7-day window. */
export const MAX_WITHDRAWALS_PER_WEEK = 3;

/** Rider requests withdrawal */
export const requestWithdrawal = async (
  riderId: string,
  amount: number
): Promise<string> => {
  const [walletDoc, pricing] = await Promise.all([
    db.collection("riderWallets").doc(riderId).get(),
    getPricingSettings(),
  ]);
  const balance = walletDoc.data()?.balance || 0;
  const minWithdrawal = pricing.minWithdrawalAmount ?? 100;

  if (amount < minWithdrawal) {
    throw createError(`Minimum withdrawal is ₹${minWithdrawal}`, 400);
  }
  if (amount > balance) {
    throw createError("Insufficient wallet balance", 400);
  }

  // Check no pending withdrawal
  const pending = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .where("status", "in", ["pending", "approved", "processing"])
    .limit(1)
    .get();
  if (!pending.empty) {
    throw createError("You already have a pending withdrawal request", 400);
  }

  // Rolling 7-day window rather than a calendar week, so a rider can't take three
  // on Sunday night and three more on Monday morning. Rejected requests don't
  // count — those cost the rider nothing and shouldn't burn an allowance.
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recent = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(weekAgo))
    .get();

  const countedThisWeek = recent.docs.filter(
    (d) => d.data().status !== "rejected"
  ).length;

  if (countedThisWeek >= MAX_WITHDRAWALS_PER_WEEK) {
    const oldest = recent.docs
      .filter((d) => d.data().status !== "rejected")
      .map((d) => d.data().createdAt?.toDate?.())
      .filter(Boolean)
      .sort((a: Date, b: Date) => a.getTime() - b.getTime())[0];
    const nextAt = oldest
      ? new Date(oldest.getTime() + 7 * 24 * 60 * 60 * 1000)
      : null;
    throw createError(
      `You can withdraw ${MAX_WITHDRAWALS_PER_WEEK} times per week. ${
        nextAt ? `Try again after ${nextAt.toLocaleDateString()}.` : "Try again later."
      }`,
      429
    );
  }

  // Hold the balance
  await db
    .collection("riderWallets")
    .doc(riderId)
    .update({ balance: admin.firestore.FieldValue.increment(-amount) });

  const reqRef = db.collection("withdrawalRequests").doc();
  await reqRef.set({
    riderId,
    amount,
    status: "pending" as WithdrawalStatus,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // The balance moved, so the rider must see it in their history. This was
  // missing entirely — money left the wallet with no matching row, which reads
  // as the app losing track of their earnings.
  await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc(`wd_${reqRef.id}`)
    .set({
      riderId,
      type: "withdrawal" as TxnType,
      amount: -amount,
      note: "Withdrawal requested — awaiting payout",
      status: "pending" as TxnStatus,
      withdrawalRequestId: reqRef.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

  return reqRef.id;
};

/** Admin approves/rejects/pays withdrawal */
export const processWithdrawal = async (
  requestId: string,
  action: "approve" | "reject" | "paid",
  adminId: string,
  utrRef?: string
): Promise<void> => {
  const reqRef = db.collection("withdrawalRequests").doc(requestId);
  const req = await reqRef.get();
  if (!req.exists) throw createError("Withdrawal request not found", 404);

  const data = req.data()!;
  const statusMap: Record<string, WithdrawalStatus> = {
    approve: "approved",
    reject: "rejected",
    paid: "paid",
  };

  const updates: any = {
    status: statusMap[action],
    processedBy: adminId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  // Keep the rider's transaction history in step with the request, otherwise the
  // row sits on "pending" forever and a refund never appears at all.
  const txnRef = db
    .collection("riderEarnings")
    .doc(data.riderId)
    .collection("transactions")
    .doc(`wd_${requestId}`);

  if (action === "reject") {
    // Refund held balance
    await db
      .collection("riderWallets")
      .doc(data.riderId)
      .update({ balance: admin.firestore.FieldValue.increment(data.amount) });
    updates.rejectedAt = admin.firestore.FieldValue.serverTimestamp();

    await txnRef
      .set(
        {
          status: "failed" as TxnStatus,
          note: "Withdrawal rejected — amount returned to wallet",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => {});

    // Offsetting credit so the running balance in the history reconciles.
    await db
      .collection("riderEarnings")
      .doc(data.riderId)
      .collection("transactions")
      .doc(`wdrev_${requestId}`)
      .set({
        riderId: data.riderId,
        type: "withdrawal_reversal" as TxnType,
        amount: data.amount,
        note: "Refund for rejected withdrawal",
        status: "completed" as TxnStatus,
        withdrawalRequestId: requestId,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
      .catch(() => {});
  }

  if (action === "approve") {
    await txnRef
      .set(
        {
          note: "Withdrawal approved — payout in progress",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => {});
  }

  if (action === "paid") {
    updates.paidAt = admin.firestore.FieldValue.serverTimestamp();
    if (utrRef) updates.utrRef = utrRef;

    await txnRef
      .set(
        {
          status: "completed" as TxnStatus,
          note: utrRef ? `Withdrawal paid · UTR ${utrRef}` : "Withdrawal paid",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => {});
    // Send SMS
    try {
      const { getRiderById } = await import("./riderService");
      const rider = await getRiderById(data.riderId);
      if (rider?.phone) {
        const { sendWithdrawalSms } = await import("./smsService");
        await sendWithdrawalSms(rider.phone, data.amount, utrRef);
      }
    } catch {}
  }

  await reqRef.update(updates);
};

/** Get wallet summary for a rider */
export const getWalletSummary = async (riderId: string): Promise<WalletSummary> => {
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfWeek = new Date(startOfDay);
  startOfWeek.setDate(startOfDay.getDate() - startOfDay.getDay());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const walletDoc = await db.collection("riderWallets").doc(riderId).get();
  const balance = walletDoc.data()?.balance || 0;

  const txns = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .where("type", "==", "trip_earning")
    .where("status", "==", "completed")
    .get();

  let todayEarnings = 0;
  let weekEarnings = 0;
  let monthEarnings = 0;

  txns.docs.forEach((doc) => {
    const d = doc.data();
    const t: Date = d.createdAt?.toDate?.() || new Date(0);
    if (t >= startOfDay) todayEarnings += d.amount;
    if (t >= startOfWeek) weekEarnings += d.amount;
    if (t >= startOfMonth) monthEarnings += d.amount;
  });

  // Pending COD
  const pendingCodSnap = await db
    .collection("bookings")
    .where("riderId", "==", riderId)
    .where("codCollected", "==", true)
    .where("codSettlementStatus", "==", "pending")
    .get();
  const pendingCodAmount = pendingCodSnap.docs.reduce(
    (sum, d) => sum + (d.data().fare || 0),
    0
  );

  // Pending withdrawal
  const pendingW = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .where("status", "in", ["pending", "approved", "processing"])
    .limit(1)
    .get();
  const pendingWithdrawal = pendingW.empty ? 0 : pendingW.docs[0].data().amount;

  // Same rolling window requestWithdrawal enforces, so the app can show the
  // allowance up front instead of letting a rider find out by being refused.
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recentW = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(weekAgo))
    .get();
  const withdrawalsThisWeek = recentW.docs.filter(
    (d) => d.data().status !== "rejected"
  ).length;

  return {
    balance,
    todayEarnings,
    weekEarnings,
    monthEarnings,
    pendingCodAmount,
    pendingWithdrawal,
    withdrawalsThisWeek,
    withdrawalsRemaining: Math.max(0, MAX_WITHDRAWALS_PER_WEEK - withdrawalsThisWeek),
  };
};

/** Get transaction history */
export const getTransactionHistory = async (
  riderId: string,
  limit = 50
): Promise<EarningTransaction[]> => {
  const snap = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      riderId: d.riderId,
      type: d.type,
      amount: d.amount,
      bookingId: d.bookingId,
      note: d.note,
      status: d.status,
      createdAt: d.createdAt?.toDate?.() || new Date(),
      updatedAt: d.updatedAt?.toDate?.() || new Date(),
    };
  });
};

/** Get all unsettled COD for admin */
export const getUnsettledCod = async (): Promise<any[]> => {
  const snap = await db
    .collection("bookings")
    .where("codCollected", "==", true)
    .where("codSettlementStatus", "==", "pending")
    .get();

  return snap.docs.map((doc) => ({
    bookingId: doc.id,
    ...doc.data(),
    createdAt: doc.data().createdAt?.toDate?.(),
    codCollectedAt: doc.data().codCollectedAt?.toDate?.(),
  }));
};

/** Get all withdrawal requests (admin) */
export const getAllWithdrawalRequests = async (
  status?: WithdrawalStatus
): Promise<any[]> => {
  let q: admin.firestore.Query = db.collection("withdrawalRequests");
  if (status) q = q.where("status", "==", status);
  const snap = await q.orderBy("createdAt", "desc").limit(100).get();
  return snap.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
    createdAt: doc.data().createdAt?.toDate?.(),
  }));
};

/** Credit bonus to rider */
export const creditBonus = async (
  riderId: string,
  amount: number,
  note: string
): Promise<void> => {
  const ref = db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc();
  await ref.set({
    riderId,
    type: "bonus" as TxnType,
    amount,
    note,
    status: "completed" as TxnStatus,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await db
    .collection("riderWallets")
    .doc(riderId)
    .set({ balance: admin.firestore.FieldValue.increment(amount) }, { merge: true });

  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(riderId, {
      title: "🎉 Bonus Credited!",
      body: `₹${amount} bonus has been added to your wallet. ${note}`,
      data: { type: "bonus_credited", amount },
    }).catch(() => {});
  } catch {}
};
