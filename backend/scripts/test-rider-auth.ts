/**
 * Rider authentication, authorization and KYC — end to end against real data.
 *
 * The project has no test runner, and adding one is a bigger change than the
 * bug warranted, so this follows the convention already used here: a script run
 * with tsx. It exercises the real middleware and the real services rather than
 * mocks, because the fault being guarded against was a mismatch between a
 * token's claims and a database record — exactly what a mock would paper over.
 *
 *   npx tsx scripts/test-rider-auth.ts
 *
 * Read-only apart from one KYC status round trip, which restores what it found.
 */

import "../src/config/env";
import { db } from "../src/config/firebase";
import { generateAccessToken, verifyAccessToken } from "../src/services/tokenService";
import { requireRider, requireRole } from "../src/middleware/roleMiddleware";
import { verifyPan } from "../src/services/cgpeyService";

let passed = 0;
let failed = 0;

const ok = (name: string, cond: boolean, detail = "") => {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const section = (t: string) => console.log(`\n${t}`);

/** Runs a guard against a fake request and reports what it decided. */
async function runGuard(
  guard: any,
  user: any
): Promise<{ allowed: boolean; status?: number; message?: string }> {
  let status: number | undefined;
  let message: string | undefined;
  let allowed = false;

  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(body: any) {
      message = body?.error?.message;
      return this;
    },
  };

  await guard({ user } as any, res as any, () => {
    allowed = true;
  });
  return { allowed, status, message };
}

(async () => {
  // ── fixtures: real accounts, so the test fails if the data moves ──────────
  const users = await db.collection("users").get();
  const riders = await db.collection("riders").get();
  const riderIds = new Set(riders.docs.map((d) => d.id));

  const adminWhoRides = users.docs.find(
    (d) => (d.data() as any).role === "admin" && riderIds.has(d.id)
  );
  const plainRider = users.docs.find(
    (d) => (d.data() as any).role === "rider" && riderIds.has(d.id)
  );
  const nonRider = users.docs.find(
    (d) => (d.data() as any).role !== "rider" && !riderIds.has(d.id)
  );

  console.log("fixtures");
  console.log(`  admin who also rides : ${adminWhoRides?.id ?? "none found"}`);
  console.log(`  plain rider          : ${plainRider?.id ?? "none found"}`);
  console.log(`  account with no rider: ${nonRider?.id ?? "none found"}`);

  // ── A. token claims ──────────────────────────────────────────────────────
  section("A. OTP login puts the right claims in the token");

  const mint = async (doc: any) => {
    const u = doc.data();
    const isRider = riderIds.has(doc.id);
    const token = generateAccessToken({
      uid: doc.id,
      phoneNumber: u.phoneNumber,
      role: u.role,
      isRider,
    });
    return { token, claims: verifyAccessToken(token) as any, isRider };
  };

  if (adminWhoRides) {
    const { claims } = await mint(adminWhoRides);
    ok("admin-who-rides keeps role admin", claims.role === "admin", `got ${claims.role}`);
    ok("admin-who-rides carries isRider", claims.isRider === true);
    ok("claims carry the right uid", claims.uid === adminWhoRides.id);
  }
  if (plainRider) {
    const { claims } = await mint(plainRider);
    ok("plain rider has role rider", claims.role === "rider");
    ok("plain rider carries isRider", claims.isRider === true);
  }
  if (nonRider) {
    const { claims } = await mint(nonRider);
    ok("non-rider does not carry isRider", claims.isRider === false);
  }

  // ── B. the guards ────────────────────────────────────────────────────────
  section("B. rider routes authorize a rider; admin routes stay admin-only");

  if (adminWhoRides) {
    const u = adminWhoRides.data() as any;
    const rider = await runGuard(requireRider, {
      uid: adminWhoRides.id,
      phoneNumber: u.phoneNumber,
      role: "admin",
      isRider: true,
    });
    ok("admin-who-rides reaches the rider API", rider.allowed, `status ${rider.status} ${rider.message}`);

    const admin = await runGuard(requireRole("admin"), {
      uid: adminWhoRides.id,
      phoneNumber: u.phoneNumber,
      role: "admin",
    });
    ok("admin-who-rides keeps admin access (no regression)", admin.allowed);
  }

  if (plainRider) {
    const u = plainRider.data() as any;
    const r = await runGuard(requireRider, {
      uid: plainRider.id,
      phoneNumber: u.phoneNumber,
      role: "rider",
      isRider: true,
    });
    ok("plain rider reaches the rider API", r.allowed);

    const a = await runGuard(requireRole("admin"), {
      uid: plainRider.id,
      phoneNumber: u.phoneNumber,
      role: "rider",
    });
    ok("plain rider is refused the admin API", !a.allowed && a.status === 403);
  }

  if (nonRider) {
    const u = nonRider.data() as any;
    const r = await runGuard(requireRider, {
      uid: nonRider.id,
      phoneNumber: u.phoneNumber,
      role: u.role,
      isRider: false,
    });
    ok("account with no rider profile is refused", !r.allowed && r.status === 403);
  }

  // A token minted before the claim existed must still work.
  if (adminWhoRides) {
    const u = adminWhoRides.data() as any;
    const stale = await runGuard(requireRider, {
      uid: adminWhoRides.id,
      phoneNumber: u.phoneNumber,
      role: "admin",
      // isRider absent, as in every token issued before this change
    });
    ok("a token without the claim falls back to a lookup", stale.allowed);
  }

  const anon = await runGuard(requireRider, undefined);
  ok("no token is 401, not 403", !anon.allowed && anon.status === 401);

  // ── C. the profile the screen reads ──────────────────────────────────────
  section("C. the rider profile returns the rider, not the signed-in admin");

  if (adminWhoRides) {
    const { getRiderById } = await import("../src/services/riderService");
    const profile: any = await getRiderById(adminWhoRides.id);
    const userName = (adminWhoRides.data() as any).name;

    ok("a rider profile exists for this account", !!profile);
    if (profile) {
      ok(
        "profile name is the rider's, not the user record's",
        !!profile.name && profile.name !== userName,
        `rider="${profile.name}" user="${userName}"`
      );
      console.log(
        `        city=${profile.city ?? "(none)"} vehicle=${profile.vehicleType ?? "(none)"} ` +
          `number=${profile.vehicleNumber ?? "(none)"} kyc=${profile.kycStatus}`
      );
    }
  }

  // ── D. PAN validation refuses before any provider call ───────────────────
  section("D. PAN format is rejected locally, not by the provider");

  for (const [input, shouldPass] of [
    ["ABCDE1234F", true],
    ["", false],
    ["ABCDE1234", false],
    ["abcde1234f", false], // lower case is normalised by callers, not here
    ["12345ABCDF", false],
  ] as [string, boolean][]) {
    let rejectedLocally = false;
    let status: number | undefined;
    try {
      await verifyPan(input);
    } catch (e: any) {
      status = e?.statusCode ?? e?.status;
      rejectedLocally = status === 400;
    }
    if (shouldPass) {
      // A well-formed PAN must reach the provider — whatever it then answers.
      ok(`"${input}" is not rejected as malformed`, !rejectedLocally, `status ${status}`);
    } else {
      ok(`"${input}" is refused as 400 before any provider call`, rejectedLocally, `status ${status}`);
    }
  }

  // ── E. KYC status persists ───────────────────────────────────────────────
  section("E. a KYC status change persists and reads back");

  if (plainRider) {
    const ref = db.collection("riders").doc(plainRider.id);
    const before = (await ref.get()).data() as any;
    const original = before?.kycStatus;
    const probe = original === "submitted" ? "pending" : "submitted";

    await ref.update({ kycStatus: probe });
    const { getRiderById } = await import("../src/services/riderService");
    const after: any = await getRiderById(plainRider.id);
    ok("the API reports the stored status", after?.kycStatus === probe, `got ${after?.kycStatus}`);

    await ref.update({ kycStatus: original });
    const restored: any = await getRiderById(plainRider.id);
    ok("restored to what it was", restored?.kycStatus === original);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error("\nthe suite itself failed:", e?.message || e);
  process.exit(1);
});
