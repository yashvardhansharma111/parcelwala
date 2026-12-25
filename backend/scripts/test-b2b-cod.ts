/**
 * Cash collected on a portal order, and what it does to the rider's wallet.
 *
 * Two things are called COD and they settle in opposite directions:
 *
 *   a customer booking paid in cash — the cash IS the fare, the rider keeps
 *   their share, nothing is owed back;
 *
 *   a portal order's codAmount — the merchant's goods money, which the rider
 *   carries in full and owes back in full, so it comes off their wallet the
 *   moment they take it.
 *
 * The failure worth guarding against is the two being conflated: a rider
 * credited for money they handed over, or free to withdraw a balance that is
 * really a shop's takings. Both directions are checked here.
 *
 *   npx tsx scripts/test-b2b-cod.ts
 */

import "../src/config/env";
import * as admin from "firebase-admin";

let pass = 0;
let fail = 0;
const failures: string[] = [];

const check = (label: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  }
};
const section = (s: string) => console.log(`\n${s}`);

const attempt = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return { ok: true as const };
  } catch (e: any) {
    return { ok: false as const, status: e?.statusCode ?? e?.status, message: e?.message };
  }
};

const FEE = 45;
const COD = 250;

const main = async () => {
  const { db } = await import("../src/config/firebase");
  const booking = await import("../src/services/bookingService");
  const earnings = await import("../src/services/earningsService");

  const riderId = `test-cod-rider-${Date.now()}`;
  const made: string[] = [];

  const walletBalance = async (): Promise<number> => {
    const d = await db.collection("riderWallets").doc(riderId).get();
    return Number(d.data()?.balance) || 0;
  };

  /** A booking already at the point of delivery, with the drop OTP verified. */
  const makeBooking = async (opts: {
    portal: boolean;
    codAmount?: number;
  }): Promise<string> => {
    const ref = db.collection("bookings").doc();
    await ref.set({
      userId: "test-cod-user",
      ...(opts.portal ? { source: "Portal", merchantId: "test-cod-merchant" } : {}),
      pickup: { name: "Shop", phone: "+919999900000", address: "P", city: "Ratlam" },
      drop: { name: "Receiver", phone: "+919876543210", address: "D", city: "Ratlam" },
      parcelDetails: { type: "Package", weight: 1 },
      status: "Shipped",
      assignmentStatus: "assigned",
      riderId,
      riderName: "COD Test Captain",
      riderPhase: "drop_verified",
      dropOtpVerified: true,
      podSignature: "data:image/png;base64,iVBORw0KGgo=",
      podSignedBy: "Receiver",
      fare: FEE,
      trackingNumber: `TEST-COD-${made.length + 1}`,
      // A portal order is prepaid: the fee left the merchant's wallet before
      // the job was offered. A customer cash booking is the opposite.
      paymentStatus: opts.portal ? "paid" : "pending",
      paymentMethod: opts.portal ? "online" : "cod",
      ...(opts.codAmount ? { codAmount: opts.codAmount, codStage: "pending" } : {}),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    made.push(ref.id);
    return ref.id;
  };

  const read = async (id: string) =>
    (await db.collection("bookings").doc(id).get()).data() as any;

  try {
    await db.collection("riders").doc(riderId).set({
      name: "COD Test Captain",
      phone: "+919999977777",
      city: "Ratlam",
      isOnline: true,
    });

    const startWallet = await walletBalance();
    console.log(`rider wallet at start: ₹${startWallet}\n`);

    // ── a portal order with cash at the door ───────────────────────────────
    section(`portal order — ₹${FEE} fee prepaid, ₹${COD} cash to collect`);

    let id = await makeBooking({ portal: true, codAmount: COD });
    let b = await read(id);
    check(
      "the order is NOT flagged as a cash fare",
      b.paymentMethod !== "cod",
      b.paymentMethod
    );
    check("but it does carry cash to collect", b.codAmount === COD, b.codAmount);

    // The guard that used to be missing entirely.
    let r = await attempt(() =>
      booking.updateBookingStatusByRider(id, riderId, "Delivered")
    );
    check(
      "delivering without collecting the cash is refused",
      !r.ok && /collect/i.test(r.message || ""),
      r
    );
    check(
      "and the refusal names the amount",
      !r.ok && (r.message || "").includes(String(COD)),
      r.message
    );

    const beforeCollect = await walletBalance();
    await booking.markCodCollectedByRider(id, riderId);
    const afterCollect = await walletBalance();

    check(
      `collecting takes ₹${COD} off the wallet (₹${beforeCollect} → ₹${beforeCollect - COD})`,
      afterCollect === beforeCollect - COD,
      { before: beforeCollect, after: afterCollect }
    );

    b = await read(id);
    check("the booking records the collection", b.codCollected === true);
    check(
      "it is owed back, so a deposit is expected",
      b.codSettlementStatus === "pending",
      b.codSettlementStatus
    );
    check(
      "paymentStatus is left alone — this cash did not pay for the delivery",
      b.paymentStatus === "paid",
      b.paymentStatus
    );

    // Collecting twice must not debit twice.
    await booking.markCodCollectedByRider(id, riderId).catch(() => {});
    check(
      "collecting again does not take the money twice",
      (await walletBalance()) === afterCollect,
      await walletBalance()
    );

    // ── delivering, and the earning ────────────────────────────────────────
    section("delivering it");

    const beforeDeliver = await walletBalance();
    r = await attempt(() => booking.updateBookingStatusByRider(id, riderId, "Delivered"));
    check("delivery is allowed once the cash is collected", r.ok, r);

    const afterDeliver = await walletBalance();
    check(
      `the ₹${FEE} fee is credited to the wallet, not treated as cash in hand`,
      afterDeliver === beforeDeliver + FEE,
      { before: beforeDeliver, after: afterDeliver }
    );

    const txns = await db
      .collection("riderEarnings")
      .doc(riderId)
      .collection("transactions")
      .get();
    const rows = txns.docs.map((d) => d.data());

    check(
      "there is a cod_deduction for the full cash amount",
      rows.some((t) => t.type === "cod_deduction" && t.amount === -COD),
      rows.map((t) => `${t.type}:${t.amount}`)
    );
    check(
      "the fee was booked as a trip earning, not a cash earning",
      rows.some((t) => t.type === "trip_earning") &&
        !rows.some((t) => t.type === "cash_earning"),
      rows.map((t) => t.type)
    );
    check(
      "no platform commission was charged on money the rider never earned",
      !rows.some((t) => t.type === "commission_due"),
      rows.filter((t) => t.type === "commission_due")
    );

    // ── depositing it ──────────────────────────────────────────────────────
    section("the rider deposits the cash");

    const unsettled = await earnings.getUnsettledCod();
    check(
      "it shows up in the operator's unsettled list",
      unsettled.some((x: any) => x.id === id || x.bookingId === id),
      unsettled.length
    );

    const beforeSettle = await walletBalance();
    await earnings.settleCod(riderId, id, "test-admin-uid");
    const afterSettle = await walletBalance();

    check(
      `settling puts the ₹${COD} back (₹${beforeSettle} → ₹${beforeSettle + COD})`,
      afterSettle === beforeSettle + COD,
      { before: beforeSettle, after: afterSettle }
    );
    check(
      "and the wallet is now just the earnings",
      afterSettle === startWallet + FEE,
      { wallet: afterSettle, expected: startWallet + FEE }
    );

    const twice = await attempt(() => earnings.settleCod(riderId, id, "test-admin-uid"));
    check("settling the same cash twice is refused", !twice.ok, twice);

    // ── a portal order with no cash ────────────────────────────────────────
    section("portal order with nothing to collect");

    id = await makeBooking({ portal: true });
    const beforeNoCod = await walletBalance();
    r = await attempt(() => booking.updateBookingStatusByRider(id, riderId, "Delivered"));
    check("it delivers with no collection step", r.ok, r);
    check(
      `only the ₹${FEE} fee moves`,
      (await walletBalance()) === beforeNoCod + FEE,
      { before: beforeNoCod, after: await walletBalance() }
    );

    const noCash = await attempt(() => booking.markCodCollectedByRider(id, riderId));
    check(
      "and there is nothing to mark collected",
      !noCash.ok && /no cash/i.test(noCash.message || ""),
      noCash
    );

    // ── a customer cash booking still behaves as before ────────────────────
    section("customer booking paid in cash — unchanged");

    id = await makeBooking({ portal: false });
    const beforeC2C = await walletBalance();
    await booking.markCodCollectedByRider(id, riderId);
    const afterC2CCollect = await walletBalance();

    check(
      "collecting a cash fare does NOT move the wallet — the rider already has it",
      afterC2CCollect === beforeC2C,
      { before: beforeC2C, after: afterC2CCollect }
    );

    b = await read(id);
    check(
      "there is no deposit to confirm for it",
      b.codSettlementStatus === "not_applicable",
      b.codSettlementStatus
    );
    check("and it counts as paid", b.paymentStatus === "paid", b.paymentStatus);

    r = await attempt(() => booking.updateBookingStatusByRider(id, riderId, "Delivered"));
    check("it delivers", r.ok, r);

    const c2cRows = (
      await db.collection("riderEarnings").doc(riderId).collection("transactions").get()
    ).docs.map((d) => d.data());
    check(
      "the cash fare is recorded as a cash earning, not credited to the wallet",
      c2cRows.some((t) => t.type === "cash_earning" && t.bookingId === id),
      c2cRows.filter((t) => t.bookingId === id).map((t) => t.type)
    );
    check(
      "no cod_deduction was raised against a fare the rider keeps",
      !c2cRows.some((t) => t.type === "cod_deduction" && t.bookingId === id),
      c2cRows.filter((t) => t.bookingId === id).map((t) => t.type)
    );
  } finally {
    for (const id of made) {
      await db.collection("bookings").doc(id).delete().catch(() => {});
    }
    const txns = await db
      .collection("riderEarnings")
      .doc(riderId)
      .collection("transactions")
      .get();
    await Promise.all(txns.docs.map((d) => d.ref.delete()));
    await db.collection("riderEarnings").doc(riderId).delete().catch(() => {});
    await db.collection("riderWallets").doc(riderId).delete().catch(() => {});
    await db.collection("riders").doc(riderId).delete().catch(() => {});
    console.log(`\ncleaned up ${made.length} bookings and the test rider's books`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    console.log("\nfailed:");
    failures.forEach((f) => console.log(`  - ${f}`));
  }
  process.exit(fail > 0 ? 1 : 0);
};

main().catch((e) => {
  console.error("\nthe run itself broke:", e);
  process.exit(1);
});
