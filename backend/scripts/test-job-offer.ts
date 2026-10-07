/**
 * Send a test job offer to one rider's device.
 *
 * Exercises the real notification path — same FCM payload, channel and notifee
 * rendering as a genuine offer — WITHOUT creating a booking in the live database
 * or entering the dispatch pool, so no other rider is disturbed.
 *
 *   npx ts-node scripts/test-job-offer.ts +919589708682          # inspect only
 *   npx ts-node scripts/test-job-offer.ts +919589708682 --send   # actually push
 */

import "../src/config/env";
import "../src/config/firebase";
import * as admin from "firebase-admin";
import { db } from "../src/config/firebase";


const normalizePhone = (p: string) => {
  const d = p.replace(/\D/g, "");
  if (d.startsWith("91") && d.length === 12) return `+91${d.slice(2)}`;
  if (d.length === 10) return `+91${d}`;
  return p.startsWith("+") ? p : `+91${p}`;
};

async function main() {
  const phoneArg = process.argv[2];
  const doSend = process.argv.includes("--send");

  if (!phoneArg) {
    console.error("Usage: npx ts-node scripts/test-job-offer.ts <phone> [--send]");
    process.exit(1);
  }

  const phone = normalizePhone(phoneArg);
  console.log(`\nLooking up rider ${phone}…\n`);

  const userSnap = await db
    .collection("users")
    .where("phoneNumber", "==", phone)
    .limit(1)
    .get();

  if (userSnap.empty) {
    console.error(`✗ No user found for ${phone}`);
    process.exit(1);
  }

  const userId = userSnap.docs[0].id;
  const user = userSnap.docs[0].data();
  console.log(`user      : ${user.name} (${userId}) role=${user.role}`);

  const riderDoc = await db.collection("riders").doc(userId).get();
  if (!riderDoc.exists) {
    console.error("✗ No rider profile — this account has never completed rider setup.");
    process.exit(1);
  }
  const rider = riderDoc.data()!;

  const loc = rider.lastLocation;
  const locAge = loc?.updatedAt?.toDate
    ? Math.round((Date.now() - loc.updatedAt.toDate().getTime()) / 1000)
    : null;

  console.log(`kycStatus : ${rider.kycStatus}`);
  console.log(`isActive  : ${rider.isActive}`);
  console.log(`isOnline  : ${rider.isOnline}`);
  console.log(`city      : ${rider.city ?? "—"}`);
  console.log(
    `location  : ${loc ? `${loc.lat}, ${loc.lon}` : "NONE"}${
      locAge != null ? ` (${locAge}s ago)` : ""
    }`
  );
  console.log(`fcmToken  : ${rider.fcmToken ? `…${String(rider.fcmToken).slice(-14)}` : "MISSING"}`);

  // Everything that must be true for a real offer to reach this device.
  const problems: string[] = [];
  if (!rider.fcmToken) problems.push("no FCM token — the app has never registered on this device");
  if (rider.kycStatus !== "approved") problems.push(`kycStatus is "${rider.kycStatus}", not approved`);
  if (rider.isActive === false) problems.push("account is inactive");
  if (!rider.isOnline) problems.push("rider is OFFLINE — real dispatch would skip them");
  if (!loc) problems.push("no last location — real dispatch cannot match them to a pickup");

  console.log();
  if (problems.length) {
    console.log("Issues that would block a REAL offer:");
    problems.forEach((p) => console.log(`  ✗ ${p}`));
  } else {
    console.log("✓ This rider would receive real offers.");
  }

  if (!doSend) {
    console.log("\n(inspect only — re-run with --send to push a test notification)\n");
    process.exit(0);
  }

  if (!rider.fcmToken) {
    console.error("\n✗ Cannot send: no FCM token on this rider.\n");
    process.exit(1);
  }

  // Mirrors sendJobOfferViaFCM exactly: data drives the rich notifee card, the
  // notification block is the fallback Android draws when JS can't run.
  const fakeBookingId = `TEST-${Date.now()}`;
  console.log(`\nSending test offer (bookingId=${fakeBookingId})…`);

  // Build a pickup ~1.1 km from the rider's real position so the distances and
  // ETAs in the notification are believable rather than hardcoded.
  const riderLat = loc?.lat ?? 23.1765;
  const riderLon = loc?.lon ?? 75.7885;
  const pickupLat = riderLat + 0.010;   // ~1.1 km north
  const pickupLon = riderLon + 0.004;
  const dropLat = riderLat - 0.028;     // ~3.5 km the other side
  const dropLon = riderLon + 0.022;

  const city = rider.city || "Your area";

  // Data-only, matching production. A notification block here would make Android
  // draw its own banner alongside notifee's rich card — two notifications, and
  // the first one swallows the channel's alert sound.
  const res = await admin.messaging().send({
    token: rider.fcmToken,
    data: {
      type: "job_offer",
      bookingId: fakeBookingId,
      trackingNumber: "TEST0001",
      fare: "120",
      paymentMethod: "cod",
      pickupCity: city,
      dropCity: city,
      pickupAddress: `Test pickup near you, ${city}`,
      dropAddress: `Test drop, ${city}`,
      distanceKm: "1.1",
      pickupToDropKm: "3.5",
      pickupEtaMin: "4",
      dropEtaMin: "14",
      parcelType: "Package",
      parcelWeight: "2",
      parcelNote: "Test offer — not a real booking",
      pickupLat: String(pickupLat),
      pickupLon: String(pickupLon),
      dropLat: String(dropLat),
      dropLon: String(dropLon),
    },
    // Data-only, matching production exactly.
    android: {
      priority: "high",
      ttl: 600000,
    },
  });

  console.log(`✓ FCM accepted the message: ${res}`);
  console.log("\nWatch the device and the Metro terminal for [notif] lines.");
  console.log("Background the app first — a foreground app shows the in-app sheet instead.\n");
  process.exit(0);
}

main().catch((e) => {
  console.error("\n✗ Failed:", e?.message || e);
  process.exit(1);
});
