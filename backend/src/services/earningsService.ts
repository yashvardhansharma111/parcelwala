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
  /** Prepaid delivery. The company holds the money, so this credits the wallet. */
  | "trip_earning"
  /**
   * Cash delivery. The rider already has the money in hand, so this is a
   * passbook record only and deliberately does NOT move the wallet balance.
   */
  | "cash_earning"
  /** Commission owed on a cash delivery. Only exists when commission > 0. */
  | "commission_due"
  | "bonus"
  | "withdrawal"
  | "withdrawal_reversal"
  | "cod_deduction"
  | "cod_settlement"
  /** Corrects a cash delivery that was wrongly credited to the wallet. */
  | "cod_adjustment"
  | "adjustment";

/** Types that represent money the rider earned, however it reached them. */
export const EARNING_TYPES: TxnType[] = ["trip_earning", "cash_earning", "bonus"];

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
  /** Running balance after this line. Derived on read — see getTransactionHistory. */
  balanceAfter?: number;
  direction?: "credit" | "debit";
  /**
   * The order this line belongs to, as the rider knows it. A booking id means
   * nothing to them — the tracking number is what they see during the trip and
   * what they quote when they ring up about it.
   */
  trackingNumber?: string;
  /**
   * Where the money actually went. "cash" is already in the rider's pocket and
   * never touches the wallet; "wallet" is money the company owes and pays out.
   * Derived here rather than in the app so both agree on one answer.
   */
  settledTo?: "cash" | "wallet";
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
 * Record a cash delivery's earning without touching the wallet.
 *
 * On a cash order the rider is paid by the customer directly — the money is
 * already in their pocket. Crediting the wallet as well would pay them twice,
 * which is exactly what was happening: riders kept the cash and also carried a
 * withdrawable balance for the same delivery.
 *
 * So the wallet is reserved for money the company owes: prepaid deliveries. Cash
 * appears in the passbook for the rider's own record, and the running balance
 * steps over it.
 *
 * The one case where cash does move the wallet is commission. If the platform
 * takes a cut, the rider collected that cut on the company's behalf and owes it
 * back, so it is debited. At 0% commission nothing is written at all.
 */
export const creditCashEarning = async (
  riderId: string,
  bookingId: string,
  fare: number
): Promise<void> => {
  const pricing = await getPricingSettings();
  const commPct = pricing.platformCommissionPct ?? AppCreds.pricing.platformCommissionPct;
  const riderShare = Math.round(fare * (1 - commPct / 100));
  const commissionDue = fare - riderShare;

  const col = db.collection("riderEarnings").doc(riderId).collection("transactions");

  // Keyed by booking so a retried delivery cannot record the same cash twice.
  const earnRef = col.doc(`cash_${bookingId}`);
  if ((await earnRef.get()).exists) return;

  await earnRef.set({
    riderId,
    type: "cash_earning" as TxnType,
    amount: riderShare,
    bookingId,
    note:
      commissionDue > 0
        ? `Cash collected ₹${fare} · you keep ₹${riderShare} (platform ${commPct}%)`
        : `Cash collected ₹${fare} — kept by you, nothing due`,
    status: "completed" as TxnStatus,
    // Read by getTransactionHistory: this line is a record, not a wallet move.
    affectsBalance: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  if (commissionDue > 0) {
    await col.doc(`comm_${bookingId}`).set({
      riderId,
      type: "commission_due" as TxnType,
      amount: -commissionDue,
      bookingId,
      note: `Platform commission ${commPct}% on ₹${fare} cash — due from you`,
      status: "completed" as TxnStatus,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await db
      .collection("riderWallets")
      .doc(riderId)
      .set({ balance: admin.firestore.FieldValue.increment(-commissionDue) }, { merge: true });
  }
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

  // Only ever cancels a matching debit. Cash deliveries are now the rider's
  // earning and raise no debt, so with nothing to cancel this +amount would be
  // a straight gift from the wallet.
  const debit = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .doc(`cod_${bookingId}`)
    .get();
  if (!debit.exists) {
    throw createError(
      "Nothing to settle: this cash was recorded as the rider's earning, not as money owed",
      400
    );
  }

  // The amount comes from the debit itself, never from the caller.
  //
  // It used to be passed in, and the one caller passed `booking.fare` — right
  // for a cash fare, and badly wrong for a portal order, where the fare is the
  // ₹45 delivery fee and the debt is the ₹250 of shop takings. A rider would
  // have been left permanently short by the difference. Reading it back from
  // the row that took the money is the only version that cannot drift.
  const amount = Math.abs(Number(debit.data()?.amount) || 0);
  if (!(amount > 0)) {
    throw createError("The recorded cash debit has no amount to clear", 400);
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

  // Filtered on riderId alone, then narrowed in memory. Adding createdAt to the
  // query makes it composite, which Firestore refuses without a matching index —
  // and an un-deployed index took the whole wallet screen down with a 500.
  // A rider has at most a handful of withdrawals, so reading them all is cheap
  // and removes the dependency on console configuration entirely.
  const all = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .get();

  const recentDocs = all.docs.filter((d) => {
    const at = d.data().createdAt?.toDate?.();
    return at instanceof Date && at >= weekAgo;
  });

  const countedThisWeek = recentDocs.filter(
    (d) => d.data().status !== "rejected"
  ).length;

  if (countedThisWeek >= MAX_WITHDRAWALS_PER_WEEK) {
    const oldest = recentDocs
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
/**
 * Bring withdrawals in step with the payout provider.
 *
 * Covers two cases:
 *   - in-flight payouts that have since settled or failed
 *   - `unknown` outcomes, where we ask the provider whether the payout exists
 *     rather than retrying, because retrying an ambiguous transfer is how
 *     riders get paid twice
 *
 * Safe to run repeatedly; every branch is idempotent.
 */
export const reconcilePayouts = async (): Promise<{
  checked: number;
  settled: number;
  failed: number;
  stillUnknown: number;
}> => {
  const { isPayoutEnabled, fetchPayoutStatus, findPayoutByReference, mapPayoutStatus } =
    await import("./payoutService");

  const out = { checked: 0, settled: 0, failed: 0, stillUnknown: 0 };
  if (!isPayoutEnabled()) return out;

  const snap = await db
    .collection("withdrawalRequests")
    .where("status", "in", ["approved", "pending"])
    .get();

  for (const doc of snap.docs) {
    const d = doc.data();
    if (d.payoutState !== "unknown" && !d.payoutId) continue;
    out.checked++;

    // Resolve the ambiguous ones by LOOKING, never by resending.
    let payoutId: string | undefined = d.payoutId;
    let status: string | undefined;
    let utr: string | undefined;

    if (!payoutId) {
      const found = await findPayoutByReference(doc.id);
      if (!found) {
        out.stillUnknown++;
        continue; // genuinely cannot tell yet — leave it for a human
      }
      payoutId = found.id;
      status = found.status;
      utr = found.utr;
      await doc.ref.update({
        payoutId,
        payoutState: status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } else {
      const s = await fetchPayoutStatus(payoutId);
      if (!s) {
        out.stillUnknown++;
        continue;
      }
      status = s.status;
      utr = s.utr;
    }

    const mapped = mapPayoutStatus(status!);
    const txnRef = db
      .collection("riderEarnings")
      .doc(d.riderId)
      .collection("transactions")
      .doc(`wd_${doc.id}`);

    if (mapped === "paid") {
      out.settled++;
      await doc.ref.update({
        status: "paid" as WithdrawalStatus,
        payoutState: status,
        utrRef: utr || d.utrRef || null,
        paidAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await txnRef
        .set(
          {
            status: "completed" as TxnStatus,
            note: utr ? `Withdrawal paid · UTR ${utr}` : "Withdrawal paid",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    } else if (mapped === "rejected") {
      out.failed++;
      // The provider says the money did not move, so return it to the wallet.
      await db
        .collection("riderWallets")
        .doc(d.riderId)
        .update({ balance: admin.firestore.FieldValue.increment(d.amount) });
      await doc.ref.update({
        status: "rejected" as WithdrawalStatus,
        payoutState: status,
        rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await txnRef
        .set(
          {
            status: "failed" as TxnStatus,
            note: `Payout ${status} — amount returned to wallet`,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
      await db
        .collection("riderEarnings")
        .doc(d.riderId)
        .collection("transactions")
        .doc(`wdrev_${doc.id}`)
        .set(
          {
            riderId: d.riderId,
            type: "withdrawal_reversal" as TxnType,
            amount: d.amount,
            note: `Refund for ${status} payout`,
            status: "completed" as TxnStatus,
            withdrawalRequestId: doc.id,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    }
  }

  console.log(
    `[payout] reconcile: checked ${out.checked}, settled ${out.settled}, failed ${out.failed}, unresolved ${out.stillUnknown}`
  );
  return out;
};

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
    const { isPayoutEnabled, sendPayout, mapPayoutStatus } = await import("./payoutService");

    // Refuse to send a second payout for the same request. The provider's
    // idempotency key would also catch it, but not paying twice is too
    // important to delegate entirely to someone else's API.
    if (data.payoutId) {
      throw createError(
        `A payout was already sent for this request (${data.payoutId}). Reconcile it instead of approving again.`,
        409
      );
    }
    if (data.payoutState === "unknown") {
      throw createError(
        "A previous payout attempt for this request had an unknown outcome. Check the provider before approving — retrying could pay the rider twice.",
        409
      );
    }

    if (!isPayoutEnabled()) {
      // Manual mode, exactly as before.
      await txnRef
        .set(
          {
            note: "Withdrawal approved — payout in progress",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    } else {
      const result = await sendPayout(requestId, data.riderId, data.amount);

      if (result.state === "unknown") {
        // The money may or may not have moved. Record that and stop: the
        // balance stays deducted, and a human reconciles against the provider.
        // Flipping this back to pending would invite a second payout.
        updates.payoutState = "unknown";
        updates.payoutError = result.reason;
        await reqRef.update({
          ...updates,
          payoutAttemptedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        await txnRef
          .set(
            {
              note: `Payout outcome unknown — needs reconciliation (${result.reason})`,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          )
          .catch(() => {});
        throw createError(
          `Payout status is unknown (${result.reason}). It has been flagged for reconciliation — do NOT retry until you have checked the provider.`,
          502
        );
      }

      if (result.state === "rejected") {
        // A clean refusal: nothing moved, so the rider gets their balance back.
        await db
          .collection("riderWallets")
          .doc(data.riderId)
          .update({ balance: admin.firestore.FieldValue.increment(data.amount) });
        await reqRef.update({
          status: "rejected" as WithdrawalStatus,
          payoutState: "rejected",
          payoutError: result.reason,
          processedBy: adminId,
          rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        await txnRef
          .set(
            {
              status: "failed" as TxnStatus,
              note: `Payout failed — ${result.reason}. Amount returned to wallet.`,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          )
          .catch(() => {});
        throw createError(`Payout failed: ${result.reason}`, 400);
      }

      // Created. Provider status decides whether it is already settled.
      const mapped = mapPayoutStatus(result.status);
      updates.status = mapped;
      // PayU has no provider-side payout id — a transfer is addressed by the
      // merchantRefId we sent, which is the withdrawal request id itself.
      updates.payoutId = result.reference;
      updates.payoutState = result.status;
      updates.payoutSentAt = admin.firestore.FieldValue.serverTimestamp();
      if (mapped === "paid") updates.paidAt = admin.firestore.FieldValue.serverTimestamp();

      await txnRef
        .set(
          {
            status: mapped === "paid" ? ("completed" as TxnStatus) : ("pending" as TxnStatus),
            note: `Payout ${result.status} · ref ${result.reference}`,
            payoutId: result.reference,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => {});
    }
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

  // Earnings totals must count cash as well as prepaid — the rider earned it
  // either way; only where the money sits differs. Filtered in memory rather
  // than with a composite `type in [...] && status ==` query, which needs a
  // Firestore index and took the whole wallet screen down with a 500 when it
  // was missing.
  const txns = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .get();

  let todayEarnings = 0;
  let weekEarnings = 0;
  let monthEarnings = 0;

  txns.docs.forEach((doc) => {
    const d = doc.data();
    if (d.status !== "completed") return;
    if (!EARNING_TYPES.includes(d.type)) return;
    const amount = Number(d.amount) || 0;
    const t: Date = d.createdAt?.toDate?.() || new Date(0);
    if (t >= startOfDay) todayEarnings += amount;
    if (t >= startOfWeek) weekEarnings += amount;
    if (t >= startOfMonth) monthEarnings += amount;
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
  // riderId only; the date window is applied in memory. The composite form
  // needs a Firestore index, and without it this threw FAILED_PRECONDITION and
  // took the entire wallet screen down with a 500.
  const allW = await db
    .collection("withdrawalRequests")
    .where("riderId", "==", riderId)
    .get();
  const withdrawalsThisWeek = allW.docs.filter((d) => {
    const at = d.data().createdAt?.toDate?.();
    return at instanceof Date && at >= weekAgo && d.data().status !== "rejected";
  }).length;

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
/**
 * Transaction history as a passbook: every line carries the balance after it.
 *
 * The balance is derived here rather than stored on each transaction, so lines
 * written before this existed get one too, and a correction to an old entry
 * re-flows through the rest instead of leaving a stale column behind.
 *
 * Oldest-first internally to accumulate, newest-first on the way out.
 */
export const getTransactionHistory = async (
  riderId: string,
  limit = 100
): Promise<EarningTransaction[]> => {
  const snap = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .orderBy("createdAt", "asc")
    .get();

  /**
   * Does this line move what the company owes the rider?
   *
   * A reversed or rejected line never moved the money, and a cash earning was
   * paid straight to the rider by the customer. Both belong in the passbook for
   * the record; neither belongs in the running balance.
   */
  const movesWallet = (d: any): boolean =>
    d.status !== "rejected" &&
    d.status !== "reversed" &&
    d.affectsBalance !== false &&
    d.type !== "cash_earning";

  const deltas = snap.docs.map((doc) =>
    movesWallet(doc.data()) ? Number(doc.data().amount) || 0 : 0
  );

  /**
   * The wallet document is the source of truth, so the passbook is anchored to
   * it rather than summed from zero.
   *
   * Summing from zero quietly contradicts the wallet whenever a row is missing —
   * one rider has a withdrawal that debited the balance and a reversal that
   * credited it back, but only the reversal was ever written to the passbook, so
   * a from-zero total read ₹169 against a real balance of ₹0. Working back from
   * the real balance means the newest line always matches the wallet, and any
   * gap shows up as an opening balance instead of a wrong answer at the end.
   */
  const walletDoc = await db.collection("riderWallets").doc(riderId).get();
  const actual = walletDoc.data()?.balance ?? 0;
  const summed = deltas.reduce((a, b) => a + b, 0);
  let balance = actual - summed;

  if (balance !== 0) {
    console.warn(
      `[earnings] ${riderId}: passbook opens at ₹${balance} — the rows account for ₹${summed} of a ₹${actual} balance`
    );
  }

  // One read per order referenced, not one per row: a day of deliveries repeats
  // the same booking across an earning and any correction to it.
  const bookingIds = [
    ...new Set(snap.docs.map((d) => d.data().bookingId).filter(Boolean)),
  ] as string[];
  const tracking = new Map<string, string>();
  await Promise.all(
    bookingIds.map(async (id) => {
      const b = await db.collection("bookings").doc(id).get();
      const t = b.exists ? (b.data() as any)?.trackingNumber : null;
      if (t) tracking.set(id, t);
    })
  );

  const rows = snap.docs.map((doc, i) => {
    const d = doc.data();
    const amount = Number(d.amount) || 0;
    balance += deltas[i];

    return {
      trackingNumber: d.bookingId ? tracking.get(d.bookingId) : undefined,
      settledTo:
        d.type === "cash_earning"
          ? ("cash" as const)
          : EARNING_TYPES.includes(d.type)
          ? ("wallet" as const)
          : undefined,
      id: doc.id,
      riderId: d.riderId,
      type: d.type,
      amount,
      bookingId: d.bookingId,
      note: d.note,
      status: d.status,
      /** Balance after this line — the passbook column. */
      balanceAfter: balance,
      /** Which way the money went, so the UI does not infer it from the sign. */
      direction: amount >= 0 ? ("credit" as const) : ("debit" as const),
      createdAt: d.createdAt?.toDate?.() || new Date(),
      updatedAt: d.updatedAt?.toDate?.() || new Date(),
    };
  });

  return rows.reverse().slice(0, limit) as EarningTransaction[];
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
  // Ordered in memory rather than with orderBy: combining a status filter with
  // orderBy("createdAt") is composite and needs its own index per status.
  let q: admin.firestore.Query = db.collection("withdrawalRequests");
  if (status) q = q.where("status", "==", status);
  const snap = await q.limit(500).get();
  return snap.docs
    .map((doc) => ({
      id: doc.id,
      ...doc.data(),
      createdAt: doc.data().createdAt?.toDate?.(),
    }))
    .sort(
      (a: any, b: any) =>
        (b.createdAt?.getTime?.() || 0) - (a.createdAt?.getTime?.() || 0)
    )
    .slice(0, 100);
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
