/**
 * The location heartbeat must not reverse-geocode on every beat.
 *
 * Riders heartbeat every 12 seconds while online. A lookup on each one is 300
 * Google calls an hour per rider, billed, for a rider standing still — a cost
 * that scales with how long people stay logged in and not with orders.
 *
 * The throttle used to key on the last *success*, and wrote nothing when a
 * lookup produced no city. Any rider whose position would not resolve
 * therefore never satisfied the guard and geocoded forever. That is the case
 * this suite exists to keep closed, so it counts real calls rather than
 * asserting on the shape of the code.
 *
 *   npx tsx scripts/test-geocode-throttle.ts
 */

import "../src/config/env";
import * as admin from "firebase-admin";
import axios from "axios";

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

/**
 * Each section uses its own coordinates.
 *
 * googleReverseGeocode caches on the position rounded to five decimals for ten
 * minutes, so reusing a point across sections would serve the previous
 * section's answer and count no call — which looked like the throttle working
 * when it was really just the cache.
 */
const SPOT_A = { lat: 23.3315, lon: 75.0367 };
const SPOT_B = { lat: 23.3415, lon: 75.0467 };
const SPOT_C = { lat: 23.3515, lon: 75.0567 };
/** ~12 km north of SPOT_B — past CITY_REFRESH_KM. */
const FAR_FROM_B = { lat: 23.4495, lon: 75.0467 };
/** ~12 km north of SPOT_C. */
const FAR_FROM_C = { lat: 23.4595, lon: 75.0567 };

const main = async () => {
  const { db } = await import("../src/config/firebase");

  // Counted at the network layer, not by swapping the function out. An ES
  // module namespace is frozen, so the export cannot be replaced — and
  // counting the actual HTTP call is the better measure anyway, because it is
  // the thing Google bills for. googlePlacesService shares the default axios
  // instance, so stubbing get() intercepts it without reaching the network.
  const realGet = axios.get;
  let calls = 0;
  let resolveTo: string | null = "Ratlam";

  (axios as any).get = async (url: string, config?: any) => {
    if (String(url).includes("/maps/api/geocode/json")) {
      calls++;
      return {
        data: resolveTo
          ? {
              status: "OK",
              results: [
                {
                  formatted_address: `${resolveTo}, Madhya Pradesh, India`,
                  address_components: [
                    { long_name: resolveTo, types: ["locality"] },
                    { long_name: "Madhya Pradesh", types: ["administrative_area_level_1"] },
                  ],
                  geometry: { location: { lat: 0, lng: 0 } },
                },
              ],
            }
          : { status: "ZERO_RESULTS", results: [] },
      };
    }
    return realGet(url, config);
  };

  const riderService = await import("../src/services/riderService");
  const riderId = `test-geo-rider-${Date.now()}`;

  const seed = async (extra: Record<string, unknown> = {}) => {
    await db.collection("riders").doc(riderId).set({
      name: "Geocode Test Captain",
      phone: "+919999966666",
      city: "Ratlam",
      isActive: true,
      isOnline: true,
      ...extra,
    });
  };

  /** Imitate `n` heartbeats at one spot. */
  const beat = async (n: number, at = SPOT_A) => {
    for (let i = 0; i < n; i++) {
      await riderService.updateRiderLocation(riderId, at.lat, at.lon);
      // updateRiderLocation fires the refresh without awaiting it, so each beat
      // has to be given time to land before the next one reads the record.
      // Production beats are twelve seconds apart; this only has to be longer
      // than one Firestore round trip.
      await new Promise((r) => setTimeout(r, 600));
    }
  };

  try {
    // ── a rider whose position resolves ────────────────────────────────────
    section("position resolves to a city");
    await seed();
    calls = 0;
    resolveTo = "Ratlam";

    await beat(5, SPOT_A);
    check("5 heartbeats at one spot cause exactly 1 lookup", calls === 1, calls);

    let r: any = (await db.collection("riders").doc(riderId).get()).data();
    check("the city was stored", r.currentCity === "Ratlam", r.currentCity);
    check("and so was where it was looked up", r.currentCityAt?.lat != null, r.currentCityAt);

    await beat(5, SPOT_A);
    check("5 more at the same spot cause none", calls === 1, calls);

    // ── the leak: a position that resolves to nothing ──────────────────────
    section("position resolves to nothing (the leak)");
    await db.collection("riders").doc(riderId).delete();
    await seed();
    calls = 0;
    resolveTo = null; // Google returns no city, or refuses the call

    await beat(6, SPOT_B);
    check(
      "6 heartbeats cause 1 lookup, not 6 — the failure is recorded too",
      calls === 1,
      calls
    );

    r = (await db.collection("riders").doc(riderId).get()).data();
    check(
      "the attempt is stamped even though no city was found",
      r.currentCityAt?.lat != null,
      r.currentCityAt
    );
    check("and no city was invented", !r.currentCity, r.currentCity);

    await beat(10, SPOT_B);
    check("10 more heartbeats still cause none", calls === 1, calls);

    // ── it must still recover ──────────────────────────────────────────────
    section("recovery");
    resolveTo = "Jaora";
    await beat(1, FAR_FROM_B);
    check("moving 12 km triggers a fresh lookup", calls === 2, calls);

    r = (await db.collection("riders").doc(riderId).get()).data();
    check("the new city is picked up", r.currentCity === "Jaora", r.currentCity);

    // A transient failure must heal on its own, without waiting for movement.
    await db.collection("riders").doc(riderId).update({
      currentCity: admin.firestore.FieldValue.delete(),
      currentCityAt: { lat: SPOT_C.lat, lon: SPOT_C.lon, at: new Date(Date.now() - 31 * 60_000) },
    });
    calls = 0;
    resolveTo = "Jaora";
    await beat(1, SPOT_C);
    check(
      "a cityless rider retries once the cooldown has passed, without moving",
      calls === 1,
      calls
    );

    await db.collection("riders").doc(riderId).update({
      currentCity: admin.firestore.FieldValue.delete(),
      currentCityAt: { lat: FAR_FROM_C.lat, lon: FAR_FROM_C.lon, at: new Date() },
    });
    calls = 0;
    await beat(5, FAR_FROM_C);
    check("but not before it — 5 heartbeats inside the cooldown cause none", calls === 0, calls);

    // ── the cost, stated ───────────────────────────────────────────────────
    section("what this is worth");
    const beforeFix = (12 * 3600) / 12; // every heartbeat, 12h online
    console.log(`    before: ${beforeFix.toLocaleString()} lookups per cityless rider per 12h online`);
    console.log(`    after:  at most ${Math.ceil((12 * 60) / 30)} (one per 30-minute cooldown)`);
  } finally {
    (axios as any).get = realGet;
    await db.collection("riders").doc(riderId).delete().catch(() => {});
    console.log("\ncleaned up the test rider");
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
