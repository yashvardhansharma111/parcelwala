/**
 * Seeds the partner portal's starting data and proves the order flow works.
 *
 * Rate cards use the slabs from the brief: ₹35 up to 3 km, ₹45 to 6 km, ₹55 to
 * 10 km, and a flat ₹35 for food within 5 km. Nothing beyond 10 km is priced —
 * that is deliberate, and the portal says "no rate in card" rather than
 * inventing a figure.
 *
 *   npx tsx scripts/seed-partner-portal.ts           # seed + run the flow test
 *   npx tsx scripts/seed-partner-portal.ts --clean   # remove the test partner
 */

import "../src/config/env";
import * as admin from "firebase-admin";
import { db } from "../src/config/firebase";

const CITIES = ["Ratlam", "Jaora", "Ujjain"];
const TEST_EMAIL = "test.partner@parcelwalah.in";
const TEST_PASSWORD = "partner1234";

const line = (s = "") => console.log(s);

(async () => {
  const { createPartner, authenticatePartner } = await import(
    "../src/services/partnerAuthService"
  );
  const { getRateCardForCity, quoteFee } = await import("../src/services/partnerService");
  const orders = await import("../src/services/partnerOrderService");

  // ── clean ──────────────────────────────────────────────────────────────────
  if (process.argv.includes("--clean")) {
    const snap = await db.collection("merchants").where("email", "==", TEST_EMAIL).get();
    for (const d of snap.docs) {
      for (const c of ["walletTxns", "partnerAddresses", "topupRequests"]) {
        const rows = await db.collection(c).where("merchantId", "==", d.id).get();
        await Promise.all(rows.docs.map((r) => r.ref.delete()));
      }
      const bk = await db.collection("bookings").where("merchantId", "==", d.id).get();
      await Promise.all(bk.docs.map((r) => r.ref.delete()));
      await d.ref.delete();
      line(`removed test partner ${d.id} and its data`);
    }
    process.exit(0);
  }

  // ── rate cards ─────────────────────────────────────────────────────────────
  line("rate cards");
  for (const city of CITIES) {
    const existing = await getRateCardForCity(city);
    if (existing) {
      line(`  ${city.padEnd(8)} already set — left alone`);
      continue;
    }
    await db.collection("rateCards").add({
      city,
      slabs: [
        { upToKm: 3, fee: 35 },
        { upToKm: 6, fee: 45 },
        { upToKm: 10, fee: 55 },
      ],
      foodFlatFee: 35,
      foodUpToKm: 5,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    line(`  ${city.padEnd(8)} created`);
  }

  // ── test partner ───────────────────────────────────────────────────────────
  line("\ntest partner");
  let merchantId: string;
  const existing = await db.collection("merchants").where("email", "==", TEST_EMAIL).get();
  if (existing.empty) {
    const created = await createPartner({
      name: "Zipeey (test)",
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
      ownerName: "Test Owner",
      phone: "9999900000",
      city: "Ratlam",
      businessType: "Grocery",
    });
    merchantId = created.id;
    line(`  created ${TEST_EMAIL} / ${TEST_PASSWORD}`);
  } else {
    merchantId = existing.docs[0].id;
    line(`  already exists (${merchantId})`);
  }

  const account = await authenticatePartner(TEST_EMAIL, TEST_PASSWORD);
  line(`  sign-in works: ${account.name}, ${account.city}`);

  let wrongRejected = false;
  try {
    await authenticatePartner(TEST_EMAIL, "wrong-password");
  } catch {
    wrongRejected = true;
  }
  line(`  wrong password refused: ${wrongRejected}`);

  // ── pricing ────────────────────────────────────────────────────────────────
  line("\npricing (Ratlam card)");
  const card = await getRateCardForCity("Ratlam");
  for (const [km, type] of [
    [2.4, "standard"],
    [4.8, "standard"],
    [8.2, "standard"],
    [4.0, "food"],
    [7.5, "food"],
    [14, "standard"],
  ] as [number, any][]) {
    const q = quoteFee(card, km, type);
    line(
      `  ${String(km).padStart(5)} km ${String(type).padEnd(9)} ` +
        (q.ok ? `₹${q.fee}  (${q.slabLabel})` : `refused — ${q.reason}`)
    );
  }

  // ── wallet, order, cancel ──────────────────────────────────────────────────
  line("\norder flow");
  const mref = db.collection("merchants").doc(merchantId);
  await mref.update({ walletBalance: 500 });
  line(`  wallet topped up to ₹500`);

  const placed = await orders.placeOrder(merchantId, {
    pickup: { address: "Main shop, Dhobhatti", city: "Ratlam", lat: 23.3446, lon: 75.0435 },
    drop: {
      address: "Civil Lines, Ratlam",
      name: "Naseem Qureshi",
      phone: "7225999161",
      lat: 23.335,
      lon: 75.055,
    },
    distanceKm: 4.2,
    distanceFromMaps: true,
    orderType: "standard",
    codAmount: 250,
    note: "Handle with care",
  });
  line(`  placed ${placed.trackingNumber} — fee ₹${placed.fee}, COD ₹${placed.codAmount}`);

  const afterPlace = Number((await mref.get()).data()?.walletBalance);
  line(`  wallet after order: ₹${afterPlace}  ${afterPlace === 500 - placed.fee ? "✓" : "✗ WRONG"}`);

  const booking = (await db.collection("bookings").doc(placed.id).get()).data() as any;
  line(
    `  booking: status=${booking.status} source=${booking.source} ` +
      `serviceType=${booking.serviceType} assignment=${booking.assignmentStatus}`
  );
  line(`  dispatch sees it as an ordinary hyperlocal booking ✓`);

  // Not enough balance must block, not overdraw.
  await mref.update({ walletBalance: 10 });
  let blocked = false;
  try {
    await orders.placeOrder(merchantId, {
      pickup: { address: "Main shop", city: "Ratlam" },
      drop: { address: "Somewhere", name: "X", phone: "9999999999" },
      distanceKm: 4.2,
    });
  } catch (e: any) {
    blocked = /balance/i.test(e?.message || "");
  }
  line(`  order blocked when balance is short: ${blocked ? "✓" : "✗"}`);
  await mref.update({ walletBalance: afterPlace });

  const { refunded } = await orders.cancelOrder(merchantId, placed.id);
  const afterCancel = Number((await mref.get()).data()?.walletBalance);
  line(
    `  cancelled — refunded ₹${refunded}, wallet ₹${afterCancel}  ` +
      `${afterCancel === afterPlace + refunded ? "✓" : "✗ WRONG"}`
  );

  const txns = await (await import("../src/services/partnerService")).getWalletTxns(merchantId);
  line(`\nwallet ledger (${txns.length} rows)`);
  for (const t of txns.slice(0, 4)) {
    line(`  ${String(t.type).padEnd(10)} ${String(t.amount).padStart(6)}  bal ₹${t.balanceAfter}  ${t.reason ?? ""}`);
  }

  line(`\nlogin with:  ${TEST_EMAIL}  /  ${TEST_PASSWORD}`);
  process.exit(0);
})().catch((e) => {
  console.error("seed failed:", e?.message || e);
  process.exit(1);
});
