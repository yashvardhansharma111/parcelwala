/**
 * Creates one real booking, dispatches it through the normal path, and watches
 * whether a decline sticks.
 *
 *   npx ts-node scripts/qa-decline-test.ts <phone>          # create + offer
 *   npx ts-node scripts/qa-decline-test.ts <phone> --delay 15  # background the app first
 *   npx ts-node scripts/qa-decline-test.ts <phone> --check  # did the decline hold?
 *   npx ts-node scripts/qa-decline-test.ts <phone> --clean  # remove test bookings
 */
import "../src/config/env";
import { db } from "../src/config/firebase";
import * as admin from "firebase-admin";

const PREFIX = "QA-DECLINE";

const norm = (p: string) => {
  const d = p.replace(/\D/g, "");
  return d.length === 10 ? `+91${d}` : d.startsWith("91") ? `+${d}` : p;
};

(async () => {
  const phone = norm(process.argv[2] || "+919589708682");
  const snap = await db.collection("users").where("phoneNumber", "==", phone).limit(1).get();
  if (snap.empty) throw new Error(`no user for ${phone}`);
  const riderId = snap.docs[0].id;

  const existing = await db.collection("bookings").get();
  const mine = existing.docs.filter((d) => d.id.startsWith(PREFIX));

  if (process.argv.includes("--clean")) {
    for (const d of mine) { await d.ref.delete(); console.log(`  deleted ${d.id}`); }
    if (!mine.length) console.log("  nothing to clean");
    process.exit(0);
  }

  if (process.argv.includes("--check")) {
    const { listOpenJobsForRider } = await import("../src/services/dispatchService");
    const jobs = await listOpenJobsForRider(riderId);
    for (const d of mine) {
      const b: any = d.data();
      const declined = (b.declinedBy || []).includes(riderId);
      const visible = jobs.some((j: any) => j.id === d.id);
      console.log(`\n  ${d.id}`);
      console.log(`    status           ${b.status} / ${b.assignmentStatus}`);
      console.log(`    declinedBy you   ${declined ? "YES ✓" : "no"}`);
      console.log(`    offeredTo you    ${(b.offeredTo || []).includes(riderId) ? "yes" : "no"}`);
      console.log(`    still offered?   ${visible ? "YES ✗ (came back)" : "no ✓"}`);
      console.log(`    VERDICT          ${declined && !visible ? "✓ decline held" : declined ? "✗ recorded but reappeared" : "— not declined yet"}`);
    }
    if (!mine.length) console.log("  no test booking — run without --check first");
    process.exit(0);
  }

  const r: any = (await db.collection("riders").doc(riderId).get()).data();
  const { lat, lon } = r.lastLocation;
  const id = `${PREFIX}-${Date.now()}`;

  await db.collection("bookings").doc(id).set({
    userId: "qa-test", status: "Created", assignmentStatus: "unassigned",
    serviceType: "hyperlocal", paymentMethod: "cod", paymentStatus: "pending",
    fare: 64, trackingNumber: "QADECL01",
    pickupOtp: "1234", dropOtp: "5678",
    pickup: { name: "QA Sender", phone: "+919999999999", address: "Test pickup near you", city: r.currentCity || r.city, lat: lat + 0.009, lon: lon + 0.004 },
    drop:   { name: "QA Receiver", phone: "+919999999998", address: "Test drop", city: r.currentCity || r.city, lat: lat - 0.02, lon: lon + 0.015 },
    parcelDetails: { type: "Package", weight: 2, description: "QA decline test — safe to delete" },
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const { offerBookingToNearbyRiders } = await import("../src/services/dispatchService");

  // --delay exists for testing the floating overlay, which only draws from the
  // headless FCM handler — i.e. only when the push lands while the app is NOT in
  // the foreground. Without a delay there is no way to background the app
  // between creating the booking and the push going out, so the offer kept
  // arriving in the foreground and the in-app sheet answered it instead.
  const delayArg = process.argv.find((a) => a.startsWith("--delay"));
  const delaySec = delayArg
    ? Number(delayArg.split("=")[1] || process.argv[process.argv.indexOf(delayArg) + 1] || 15)
    : 0;
  if (delaySec > 0) {
    console.log(`
  created ${id} — pushing in ${delaySec}s.`);
    console.log(`  PUT THE RIDER APP IN THE BACKGROUND NOW (home button) and leave it there.
`);
    for (let left = delaySec; left > 0; left--) {
      process.stdout.write(`  ${left}s… `);
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`  pushing now.      `);
  }

  await offerBookingToNearbyRiders(id);

  const after: any = (await db.collection("bookings").doc(id).get()).data();
  console.log(`\n  created ${id} (₹64, hyperlocal)`);
  console.log(`  offered to ${(after.offeredTo || []).length} rider(s); you included: ${(after.offeredTo || []).includes(riderId)}`);
  console.log(`\n  Decline it on your phone, then run:`);
  console.log(`    npx ts-node scripts/qa-decline-test.ts ${phone} --check\n`);
  process.exit(0);
})().catch((e) => { console.error("✗", e?.message || e); process.exit(1); });
