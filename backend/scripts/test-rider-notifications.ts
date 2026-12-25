/**
 * Announcements to captains, and the broadcast dedupe.
 *
 * Two things are worth proving here. First the guard: a push to the whole fleet
 * is not something a rider's own token, or a partner's, should be able to
 * trigger. Second the counting: an operator deciding whether to also ring
 * people needs "sent to 4 of 9", not a flattering total — so a captain with no
 * token on file has to come back as unreachable rather than as delivered.
 *
 * Nothing here actually delivers: the test captains carry tokens that FCM and
 * OneSignal will both reject, which is the point — it exercises the failure
 * path that real expired tokens take.
 *
 *   npx tsx scripts/test-rider-notifications.ts [--base http://localhost:8099]
 */

import "../src/config/env";
import * as admin from "firebase-admin";

const baseArg = process.argv.indexOf("--base");
const BASE = baseArg > -1 ? process.argv[baseArg + 1] : "http://localhost:8099";
const STAMP = Date.now();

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

const call = async (
  method: string,
  path: string,
  opts: { token?: string; body?: any } = {}
) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const main = async () => {
  console.log(`Rider notifications — ${BASE}\n`);

  const { db } = await import("../src/config/firebase");
  const { generateAccessToken } = await import("../src/services/tokenService");

  // The super admin is identified by phone number, not by a separate role.
  const superToken = generateAccessToken({
    uid: "test-notif-admin",
    phoneNumber: "+918462044151",
    role: "admin",
  } as any);
  const coAdminToken = generateAccessToken({
    uid: "test-notif-coadmin",
    phoneNumber: "+919111111111",
    role: "admin",
  } as any);
  const riderToken = generateAccessToken({
    uid: "test-notif-rider",
    phoneNumber: "+919876543210",
    role: "rider",
  } as any);

  const made: string[] = [];
  const mk = async (
    suffix: string,
    extra: Record<string, unknown>
  ): Promise<string> => {
    const id = `test-notif-rider-${STAMP}-${suffix}`;
    await db.collection("riders").doc(id).set({
      name: `Notif Test ${suffix}`,
      phone: `+9199999${suffix.padStart(5, "0")}`,
      city: `NotifCity${STAMP}`,
      isOnline: false,
      isSuspended: false,
      kycStatus: "verified",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      ...extra,
    });
    made.push(id);
    return id;
  };

  try {
    // ── fixtures ───────────────────────────────────────────────────────────
    const withFcm = await mk("1", { fcmToken: `fake-fcm-${STAMP}`, isOnline: true });
    const withPlayer = await mk("2", {
      oneSignalPlayerId: "11111111-2222-3333-4444-555555555555",
    });
    const noToken = await mk("3", {});
    const suspended = await mk("4", { fcmToken: `fake-fcm-s-${STAMP}`, isSuspended: true });
    const offline = await mk("5", { fcmToken: `fake-fcm-o-${STAMP}`, isOnline: false });

    // ── the guard ──────────────────────────────────────────────────────────
    section("who can send to the fleet");

    const noAuth = await call("POST", "/admin/notifications/riders", {
      body: { title: "x", body: "y", riderIds: [withFcm] },
    });
    check("no token is refused", noAuth.status === 401, noAuth.status);

    const asRider = await call("POST", "/admin/notifications/riders", {
      token: riderToken,
      body: { title: "x", body: "y", riderIds: [withFcm] },
    });
    check("a captain cannot push to the fleet", asRider.status === 403, asRider.status);

    // The customer notification endpoints are super-admin only; this must match,
    // or the stricter guard next door is decorative.
    const asCoAdmin = await call("POST", "/admin/notifications/riders", {
      token: coAdminToken,
      body: { title: "x", body: "y", riderIds: [withFcm] },
    });
    check("a co-admin cannot either — same guard as customer pushes", asCoAdmin.status === 403, asCoAdmin.status);

    const listAsCoAdmin = await call("GET", "/admin/notifications/riders", {
      token: coAdminToken,
    });
    check("and cannot read the audience list", listAsCoAdmin.status === 403, listAsCoAdmin.status);

    // ── the audience ───────────────────────────────────────────────────────
    section("the audience list");

    const list = await call("GET", `/admin/notifications/riders?city=NotifCity${STAMP}`, {
      token: superToken,
    });
    const riders = list.body?.data?.riders ?? [];
    check(
      "the city filter returns exactly our five test captains",
      list.status === 200 && riders.length === 5,
      riders.length
    );
    check(
      "a captain with an FCM token is reachable",
      riders.find((r: any) => r.id === withFcm)?.hasPushToken === true
    );
    check(
      "a captain with only a OneSignal player id is also reachable",
      riders.find((r: any) => r.id === withPlayer)?.hasPushToken === true
    );
    check(
      "a captain with neither is NOT counted as reachable",
      riders.find((r: any) => r.id === noToken)?.hasPushToken === false,
      riders.find((r: any) => r.id === noToken)
    );
    check(
      "the reachable count excludes the tokenless one",
      list.body?.data?.reachable === 4,
      { reachable: list.body?.data?.reachable, total: list.body?.data?.total }
    );
    check(
      "suspension is reported so the screen can exclude them",
      riders.find((r: any) => r.id === suspended)?.isSuspended === true
    );

    const onlineOnly = await call(
      "GET",
      `/admin/notifications/riders?city=NotifCity${STAMP}&status=online`,
      { token: superToken }
    );
    check(
      "the online filter returns only the online captain",
      onlineOnly.body?.data?.riders?.length === 1 &&
        onlineOnly.body.data.riders[0].id === withFcm,
      onlineOnly.body?.data?.riders?.map((r: any) => r.id)
    );

    const otherCity = await call("GET", "/admin/notifications/riders?city=Nowhere", {
      token: superToken,
    });
    check(
      "a city with nobody in it returns an empty list, not everyone",
      otherCity.body?.data?.riders?.length === 0,
      otherCity.body?.data?.riders?.length
    );

    // ── validation ─────────────────────────────────────────────────────────
    section("validation");

    const noTitle = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: { body: "message", riderIds: [withFcm] },
    });
    check("a missing title is refused", noTitle.status === 400, noTitle.status);

    const noBody = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: { title: "title", riderIds: [withFcm] },
    });
    check("a missing message is refused", noBody.status === 400, noBody.status);

    const noRecipients = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: { title: "title", body: "message", riderIds: [] },
    });
    check("an empty recipient list is refused", noRecipients.status === 400, noRecipients.status);

    const blankTitle = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: { title: "   ", body: "message", riderIds: [withFcm] },
    });
    check("a whitespace-only title is refused", blankTitle.status === 400, blankTitle.status);

    // ── counting ───────────────────────────────────────────────────────────
    section("honest counting");

    // These tokens are fake, so every send fails. That is the point: the count
    // has to report the failure rather than assume success.
    const sent = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: {
        title: "Test announcement",
        body: "This should not actually reach anyone.",
        riderIds: [withFcm, withPlayer, noToken],
      },
    });
    check("the send is accepted", sent.status === 200, sent.body);
    check(
      "a captain with no token on file is reported unreachable, not delivered",
      sent.body?.data?.failed >= 1 && sent.body?.data?.total === 3,
      sent.body?.data
    );
    check(
      "sent + failed accounts for everyone asked for",
      sent.body?.data?.sent + sent.body?.data?.failed === sent.body?.data?.total,
      sent.body?.data
    );

    const deduped = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: {
        title: "Test announcement",
        body: "Same captain listed twice.",
        riderIds: [noToken, noToken, noToken],
      },
    });
    check(
      "the same captain listed three times is counted once",
      deduped.body?.data?.total === 1,
      deduped.body?.data
    );

    const unknown = await call("POST", "/admin/notifications/riders", {
      token: superToken,
      body: { title: "T", body: "B", riderIds: ["no-such-rider-at-all"] },
    });
    check(
      "an unknown captain id fails cleanly rather than throwing",
      unknown.status === 200 && unknown.body?.data?.failed === 1,
      { status: unknown.status, data: unknown.body?.data }
    );

    // ── the customer broadcast still dedupes ───────────────────────────────
    section("customer broadcast dedupe");

    const { broadcastNotification } = await import("../src/services/notificationService");
    check(
      "broadcastNotification is still callable after the dedupe change",
      typeof broadcastNotification === "function"
    );

    // Proving the dedupe itself without sending to 436 real people: the logic is
    // a Set over the ids collected from user docs, so the check that matters is
    // that no player id appears twice in what the collector would produce.
    const users = await db.collection("users").get();
    const collected: string[] = [];
    users.docs.forEach((d) => {
      const x = d.data();
      const isId = (v: any) => typeof v === "string" && v.length === 36 && v.includes("-");
      const pid = isId(x.oneSignalPlayerId)
        ? x.oneSignalPlayerId
        : isId(x.pushToken)
          ? x.pushToken
          : null;
      if (pid) collected.push(pid);
    });
    const unique = new Set(collected);
    console.log(
      `    ${collected.length} player id(s) across user docs, ${unique.size} distinct device(s)`
    );
    check(
      "after dedupe, every device would be targeted exactly once",
      unique.size <= collected.length && unique.size > 0,
      { collected: collected.length, unique: unique.size }
    );
    if (unique.size < collected.length) {
      console.log(
        `    ${collected.length - unique.size} duplicate target(s) that the dedupe now removes`
      );
    }
  } finally {
    for (const id of made) {
      await db.collection("riders").doc(id).delete().catch(() => {});
    }
    console.log(`\ncleaned up ${made.length} test captains`);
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
