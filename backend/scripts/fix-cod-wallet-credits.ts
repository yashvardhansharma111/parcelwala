/**
 * Corrects cash deliveries that were credited to the wallet.
 *
 * Cash orders used to call creditTripEarning, which moves the wallet balance,
 * without the offsetting debit. So a rider took the customer's cash AND ended up
 * with a withdrawable balance for the same delivery — paid twice.
 *
 * Under the model this fixes toward, cash is the rider's earning: it shows in the
 * passbook and the wallet is left alone. So for each affected delivery this adds
 * an offsetting `cod_adjustment` line and moves the balance back. The original
 * line is deliberately left in place — the passbook must still show what
 * happened, and a balance that silently changed with no row explaining it is
 * worse than the bug.
 *
 * There is a second, quieter case. Some cash deliveries DID get the offsetting
 * debit, so their balance is already right — but the booking still reads as
 * awaiting a deposit, and an admin settling it would credit the full cash to a
 * rider who already has it. Those debts are closed out rather than left armed.
 *
 * Idempotent — every write is keyed by booking, so re-running changes nothing.
 *
 *   npx tsx scripts/fix-cod-wallet-credits.ts           # dry run (default)
 *   npx tsx scripts/fix-cod-wallet-credits.ts --apply   # make the changes
 */

import "../src/config/env";
import * as admin from "firebase-admin";
import { db } from "../src/config/firebase";

const APPLY = process.argv.includes("--apply");

/** A wallet credit that should never have happened. */
type Reversal = {
  riderId: string;
  riderName: string;
  bookingId: string;
  tracking: string;
  credited: number;
  fare: number;
};

/** A cash debt that is already balanced but still looks collectable. */
type CloseOut = {
  riderId: string;
  riderName: string;
  bookingId: string;
  tracking: string;
  amount: number;
};

const riderName = async (riderId: string): Promise<string> => {
  const r = await db.collection("riders").doc(riderId).get();
  return r.data()?.name || riderId;
};

(async () => {
  const wallets = await db.collection("riderWallets").get();
  const reversals: Reversal[] = [];
  const balanceBefore = new Map<string, number>();

  for (const w of wallets.docs) {
    const riderId = w.id;
    balanceBefore.set(riderId, w.data()?.balance ?? 0);
    const name = await riderName(riderId);

    const txns = await db
      .collection("riderEarnings")
      .doc(riderId)
      .collection("transactions")
      .get();

    const docIds = new Set(txns.docs.map((d) => d.id));

    for (const t of txns.docs) {
      const x = t.data();
      if (x.type !== "trip_earning" || !x.bookingId) continue;

      // Already corrected, or already balanced by the debit taken at the time.
      if (docIds.has(`codadj_${x.bookingId}`)) continue;
      if (docIds.has(`cod_${x.bookingId}`)) continue;

      const b = await db.collection("bookings").doc(x.bookingId).get();
      if (!b.exists) continue;
      const bd = b.data()!;
      // Only cash the rider actually took. A COD order that was never collected
      // was not paid to the rider, so its credit is legitimate.
      if (bd.paymentMethod !== "cod" || bd.codCollected !== true) continue;

      reversals.push({
        riderId,
        riderName: name,
        bookingId: x.bookingId,
        tracking: bd.trackingNumber || x.bookingId,
        credited: Number(x.amount) || 0,
        fare: Number(bd.fare) || 0,
      });
    }
  }

  // Cash marked as owed. Nothing to move — the point is to disarm the settle
  // button, which under the new model would pay the rider a second time.
  const closeOuts: CloseOut[] = [];
  const pending = await db
    .collection("bookings")
    .where("codCollected", "==", true)
    .where("codSettlementStatus", "==", "pending")
    .get();

  for (const b of pending.docs) {
    const bd = b.data();
    if (!bd.riderId) continue;
    if (reversals.some((r) => r.bookingId === b.id)) continue;
    closeOuts.push({
      riderId: bd.riderId,
      riderName: await riderName(bd.riderId),
      bookingId: b.id,
      tracking: bd.trackingNumber || b.id,
      amount: Number(bd.fare) || 0,
    });
  }

  if (!reversals.length && !closeOuts.length) {
    console.log("\nNothing to correct — no cash delivery is crediting a wallet.\n");
    process.exit(0);
  }

  console.log(`\n${APPLY ? "APPLYING" : "DRY RUN"}\n`);

  if (reversals.length) {
    const byRider = new Map<string, Reversal[]>();
    for (const r of reversals) {
      byRider.set(r.riderId, [...(byRider.get(r.riderId) || []), r]);
    }
    console.log(`${reversals.length} wallet credit(s) to reverse:\n`);
    for (const [riderId, rows] of byRider) {
      const total = rows.reduce((s, r) => s + r.credited, 0);
      const before = balanceBefore.get(riderId) ?? 0;
      console.log(`── ${rows[0].riderName}`);
      for (const r of rows) {
        console.log(
          `     ${r.tracking.padEnd(20)} cash ₹${r.fare}  wallet credit ₹${r.credited} -> reverse`
        );
      }
      console.log(`     balance ₹${before} -> ₹${before - total}\n`);
    }
  }

  if (closeOuts.length) {
    console.log(`${closeOuts.length} cash debt(s) to close out (balance already correct):\n`);
    for (const c of closeOuts) {
      console.log(`     ${c.tracking.padEnd(20)} ${c.riderName} — ₹${c.amount} no longer due`);
    }
    console.log();
  }

  if (!APPLY) {
    console.log("Re-run with --apply to make these changes.\n");
    process.exit(0);
  }

  for (const r of reversals) {
    await db
      .collection("riderEarnings")
      .doc(r.riderId)
      .collection("transactions")
      .doc(`codadj_${r.bookingId}`)
      .set({
        riderId: r.riderId,
        type: "cod_adjustment",
        amount: -r.credited,
        bookingId: r.bookingId,
        note: `Correction: ₹${r.fare} was collected in cash on ${r.tracking} and is already yours — the matching wallet credit of ₹${r.credited} is reversed`,
        status: "completed",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    await db
      .collection("riderWallets")
      .doc(r.riderId)
      .set({ balance: admin.firestore.FieldValue.increment(-r.credited) }, { merge: true });

    await db.collection("bookings").doc(r.bookingId).update({
      codSettlementStatus: "not_applicable",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`  ✓ ${r.tracking}  ${r.riderName}  -₹${r.credited}`);
  }

  for (const c of closeOuts) {
    await db.collection("bookings").doc(c.bookingId).update({
      codSettlementStatus: "not_applicable",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Leaving this "pending" would show a debt in the passbook that no one is
    // ever going to clear.
    const dedRef = db
      .collection("riderEarnings")
      .doc(c.riderId)
      .collection("transactions")
      .doc(`cod_${c.bookingId}`);
    if ((await dedRef.get()).exists) {
      await dedRef.update({
        status: "completed",
        note: `Cash collected ₹${c.amount} on ${c.tracking} — kept by you as earnings, nothing due`,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    console.log(`  ✓ ${c.tracking}  ${c.riderName}  cash debt closed`);
  }

  const touched = new Set([
    ...reversals.map((r) => r.riderId),
    ...closeOuts.map((c) => c.riderId),
  ]);
  console.log(`\nResulting balances:`);
  for (const riderId of touched) {
    const bal = (await db.collection("riderWallets").doc(riderId).get()).data()?.balance ?? 0;
    console.log(`  ${(await riderName(riderId)).padEnd(22)} ₹${bal}`);
  }
  console.log();
  process.exit(0);
})().catch((e) => {
  console.error("✗", e?.message || e);
  process.exit(1);
});
