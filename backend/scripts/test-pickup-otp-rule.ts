/**
 * The one-OTP pickup rule.
 *
 * The rule: a captain inside ARRIVAL_RADIUS_M of the pickup pin is never asked
 * for a code, one further away is asked exactly once, and a pickup we cannot
 * locate at all is still asked. That last case is the one worth testing hardest
 * — it is the direction in which a mistake silently removes the check rather
 * than annoying someone.
 *
 * Driven at the service layer, because the whole decision lives in
 * advanceRiderTrip and the rider HTTP surface is covered by its own suite. Each
 * case builds a real booking and a real rider heartbeat, so the distance is
 * measured the same way it is in production.
 *
 *   npx tsx scripts/test-pickup-otp-rule.ts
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

/** Runs `fn` and reports the thrown error rather than letting it escape. */
const attempt = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return { ok: true as const };
  } catch (e: any) {
    return { ok: false as const, status: e?.statusCode ?? e?.status, message: e?.message };
  }
};

const PICKUP = { lat: 23.3315, lon: 75.0367 }; // Ratlam
const OTP = "4321";

const main = async () => {
  const { db } = await import("../src/config/firebase");
  const booking = await import("../src/services/bookingService");

  console.log(`ARRIVAL_RADIUS_M = ${booking.ARRIVAL_RADIUS_M}\n`);

  const madeBookings: string[] = [];
  const riderId = `test-otp-rider-${Date.now()}`;

  /** A rider whose last heartbeat was `metres` from the pickup pin, just now. */
  const placeRider = async (metres: number | null) => {
    const payload: any = {
      name: "OTP Test Captain",
      phone: "+919999988888",
      isOnline: true,
      city: "Ratlam",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (metres == null) {
      payload.lastLocation = admin.firestore.FieldValue.delete();
    } else {
      // ~1 degree of latitude is 111_320 m.
      payload.lastLocation = {
        lat: PICKUP.lat + metres / 111_320,
        lon: PICKUP.lon,
        updatedAt: new Date().toISOString(),
      };
    }
    await db.collection("riders").doc(riderId).set(payload, { merge: true });
  };

  /** A Created booking already assigned to our test rider. */
  const makeBooking = async (opts: { pinned: boolean }) => {
    const ref = db.collection("bookings").doc();
    const data: any = {
      userId: "test-otp-user",
      source: "Portal",
      merchantId: "test-otp-merchant",
      pickup: {
        name: "Test Shop",
        phone: "+919999900000",
        address: "Test pickup",
        city: "Ratlam",
        lat: opts.pinned ? PICKUP.lat : null,
        lon: opts.pinned ? PICKUP.lon : null,
      },
      drop: {
        name: "Test Receiver",
        phone: "+919876543210",
        address: "Test drop",
        city: "Ratlam",
      },
      parcelDetails: { type: "Package", weight: 1 },
      status: "Created",
      assignmentStatus: "assigned",
      serviceType: "hyperlocal",
      riderId,
      riderName: "OTP Test Captain",
      riderPhase: "assigned",
      pickupOtp: OTP,
      dropOtp: "8765",
      pickupOtpVerified: false,
      dropOtpVerified: false,
      trackingNumber: `TEST-OTP-${madeBookings.length + 1}`,
      fare: 35,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    // pickupOtpRequired is deliberately absent: a fresh booking has not been
    // arrived at yet, so nothing has decided whether a code is owed.
    await ref.set(data);
    madeBookings.push(ref.id);
    return ref.id;
  };

  const read = async (id: string) => (await db.collection("bookings").doc(id).get()).data() as any;

  try {
    // ── inside the radius: no code at all ───────────────────────────────────
    section("captain is at the shop (40 m from the pin)");
    await placeRider(40);
    let id = await makeBooking({ pinned: true });

    let r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup"));
    check("Arrived is accepted with no OTP", r.ok, r);

    let b = await read(id);
    check("the booking records that no OTP is owed", b.pickupOtpRequired === false, {
      pickupOtpRequired: b.pickupOtpRequired,
      arrivalMode: b.arrivalMode,
      arrivedDistanceM: b.arrivedDistanceM,
    });
    check("the measured distance is inside the radius", b.arrivedDistanceM <= booking.ARRIVAL_RADIUS_M, b.arrivedDistanceM);
    check("arrival mode is on_site", b.arrivalMode === "on_site", b.arrivalMode);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp"));
    check("the parcel can be collected with NO code — this is the whole point", r.ok, r);

    b = await read(id);
    check("the order moved to Picked", b.status === "Picked", b.status);
    check("the phase is pickup_verified", b.riderPhase === "pickup_verified", b.riderPhase);
    check(
      "the timeline says why no code was needed",
      (b.timeline ?? []).some((t: any) => /no OTP needed/i.test(t.note || "")),
      (b.timeline ?? []).map((t: any) => t.note)
    );

    // ── outside the radius: exactly one code ────────────────────────────────
    section("captain is 2 km away");
    await placeRider(2000);
    id = await makeBooking({ pinned: true });

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup"));
    check("Arrived with no OTP is refused", !r.ok && r.status === 428, r);
    check(
      "the refusal says how far away they are",
      !r.ok && /\d+m from the pickup/.test(r.message || ""),
      r.message
    );

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup", "0000"));
    check("Arrived with the wrong OTP is refused", !r.ok && r.status === 428, r);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup", OTP));
    check("Arrived with the right OTP is accepted", r.ok, r);

    b = await read(id);
    check("the booking records that an OTP was owed", b.pickupOtpRequired === true, b.pickupOtpRequired);
    check("and that it has been satisfied", b.pickupOtpVerified === true, b.pickupOtpVerified);
    check("arrival mode is remote", b.arrivalMode === "remote", b.arrivalMode);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp"));
    check("collecting does NOT ask for a second code", r.ok, r);

    b = await read(id);
    check("the order moved to Picked", b.status === "Picked", b.status);
    check(
      "the timeline records it was already verified on arrival",
      (b.timeline ?? []).some((t: any) => /already verified on arrival/i.test(t.note || "")),
      (b.timeline ?? []).map((t: any) => t.note)
    );

    // ── no pin: fail closed ─────────────────────────────────────────────────
    section("pickup has no map pin (we cannot see where they are)");
    await placeRider(40); // standing right there, but there is nothing to compare to
    id = await makeBooking({ pinned: false });

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup"));
    check("Arrived is still accepted (unchanged behaviour)", r.ok, r);

    b = await read(id);
    check(
      "an OTP IS owed — an unlocatable pickup must not waive the check",
      b.pickupOtpRequired === true,
      { pickupOtpRequired: b.pickupOtpRequired, arrivalMode: b.arrivalMode }
    );
    check("arrival mode is unknown", b.arrivalMode === "unknown", b.arrivalMode);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp"));
    check("collecting with no code is refused", !r.ok && r.status === 422, r);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp", "0000"));
    check("collecting with the wrong code is refused", !r.ok && r.status === 422, r);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp", OTP));
    check("collecting with the right code is accepted", r.ok, r);

    // ── rider location unknown ──────────────────────────────────────────────
    section("pickup is pinned but the captain's location is unknown");
    await placeRider(null);
    id = await makeBooking({ pinned: true });

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup"));
    check("Arrived with no OTP is refused", !r.ok && r.status === 428, r);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "arrived_pickup", OTP));
    check("Arrived with the OTP is accepted", r.ok, r);
    b = await read(id);
    check("an OTP was owed", b.pickupOtpRequired === true, b.pickupOtpRequired);

    // Request-body coordinates are the fallback when the heartbeat is missing.
    id = await makeBooking({ pinned: true });
    r = await attempt(() =>
      booking.advanceRiderTrip(id, riderId, "arrived_pickup", undefined, {
        lat: PICKUP.lat + 50 / 111_320,
        lon: PICKUP.lon,
      })
    );
    check("coordinates sent with the request are used when there is no heartbeat", r.ok, r);
    b = await read(id);
    check("and they can waive the OTP", b.pickupOtpRequired === false, {
      pickupOtpRequired: b.pickupOtpRequired,
      arrivedDistanceM: b.arrivedDistanceM,
    });

    // ── a booking from before the rule ──────────────────────────────────────
    section("a booking that predates the rule");
    await placeRider(40);
    id = await makeBooking({ pinned: true });
    // Arrived normally, then the field is removed to imitate an arrival recorded
    // by the old code — the exact state a deploy leaves mid-delivery.
    await booking.advanceRiderTrip(id, riderId, "arrived_pickup");
    await db.collection("bookings").doc(id).update({
      pickupOtpRequired: admin.firestore.FieldValue.delete(),
      pickupOtpVerified: false,
    });

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp"));
    check(
      "a missing field means the code is asked for, not waived",
      !r.ok && r.status === 422,
      r
    );
    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp", OTP));
    check("and the code still works", r.ok, r);

    // ── ordering is still enforced ──────────────────────────────────────────
    section("the steps still have to happen in order");
    id = await makeBooking({ pinned: true });
    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "verify_pickup_otp", OTP));
    check("collecting before marking Arrived is refused", !r.ok, r);

    r = await attempt(() => booking.advanceRiderTrip(id, riderId, "started"));
    check("starting the trip before collecting is refused", !r.ok, r);
  } finally {
    // ── cleanup ─────────────────────────────────────────────────────────────
    for (const id of madeBookings) {
      await db.collection("bookings").doc(id).delete().catch(() => {});
    }
    await db.collection("riders").doc(riderId).delete().catch(() => {});
    console.log(`\ncleaned up ${madeBookings.length} test bookings and 1 test rider`);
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
