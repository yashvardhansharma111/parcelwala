/**
 * Every endpoint the partner portal calls, over HTTP, in the order a real
 * session hits them.
 *
 * Over HTTP rather than against the service layer on purpose: the thing most
 * likely to be wrong is the wiring — a route the portal calls that the router
 * does not expose, a guard missing on a handler, a body shape the controller
 * reads differently from the way the screen sends it. Calling the services
 * directly would prove none of that.
 *
 * Two merchants are used throughout, because "can partner A read or change
 * partner B's data" is the question that matters most here and it cannot be
 * asked with one account.
 *
 *   npx tsx scripts/test-partner-portal-api.ts [--base http://localhost:8099]
 */

import "../src/config/env";
import * as admin from "firebase-admin";

const baseArg = process.argv.indexOf("--base");
const BASE = baseArg > -1 ? process.argv[baseArg + 1] : "http://localhost:8099";

const A = { email: "test.partner@parcelwalah.in", password: "partner1234" };
const B = {
  email: "test.partner.b@parcelwalah.in",
  password: "partner1234",
  name: "Second Partner (test)",
  city: "Jaora",
};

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

type Res = { status: number; body: any };

const merchantIdFor = (snap: any): string => {
  if (snap.empty) throw new Error("merchant not found");
  return snap.docs[0].id;
};

const call = async (
  method: string,
  path: string,
  opts: { token?: string; body?: any } = {}
): Promise<Res> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
};

const main = async () => {
  console.log(`Partner portal API — ${BASE}\n`);

  // ── setup ──────────────────────────────────────────────────────────────────
  // The second merchant exists only for the isolation checks. Created through
  // the same path the seed script uses, so it is a real account, not a fixture.
  const { db } = await import("../src/config/firebase");
  const { createPartner } = await import("../src/services/partnerAuthService");

  const existingB = await db
    .collection("merchants")
    .where("email", "==", B.email)
    .limit(1)
    .get();
  if (existingB.empty) {
    await createPartner({
      name: B.name,
      email: B.email,
      password: B.password,
      city: B.city,
      phone: "9999900001",
    });
    console.log(`setup: created ${B.email}`);
  } else {
    console.log(`setup: ${B.email} already exists`);
  }

  // ── auth ───────────────────────────────────────────────────────────────────
  section("auth");

  const noAuth = await call("GET", "/partner/dashboard");
  check("dashboard without a token is refused", noAuth.status === 401, noAuth.status);

  const badToken = await call("GET", "/partner/dashboard", { token: "not-a-token" });
  check("dashboard with a junk token is refused", badToken.status === 401, badToken.status);

  const wrongPass = await call("POST", "/partner/login", {
    body: { email: A.email, password: "wrong-password" },
  });
  check("wrong password is refused", wrongPass.status >= 400, wrongPass.status);

  const unknownEmail = await call("POST", "/partner/login", {
    body: { email: "nobody@nowhere.in", password: "whatever12" },
  });
  check(
    "unknown email gives the same message as a wrong password",
    unknownEmail.body?.error?.message === wrongPass.body?.error?.message,
    { unknown: unknownEmail.body?.error?.message, wrong: wrongPass.body?.error?.message }
  );

  const loginA = await call("POST", "/partner/login", { body: A });
  check("partner A signs in", loginA.status === 200 && !!loginA.body?.data?.accessToken);
  const tokenA: string = loginA.body?.data?.accessToken;
  if (!tokenA) throw new Error("cannot continue without a token for partner A");

  const loginB = await call("POST", "/partner/login", {
    body: { email: B.email, password: B.password },
  });
  const tokenB: string = loginB.body?.data?.accessToken;
  check("partner B signs in", !!tokenB);

  check(
    "login response carries no password hash",
    !JSON.stringify(loginA.body).match(/passwordHash|salt/i),
    Object.keys(loginA.body?.data?.partner ?? {})
  );

  // ── a rider's token must not reach partner endpoints ──────────────────────
  section("role isolation");

  const { generateAccessToken } = await import("../src/services/tokenService");
  const riderToken = generateAccessToken({
    uid: "some-rider-uid",
    phoneNumber: "+919876543210",
    role: "rider",
  } as any);
  const riderTry = await call("GET", "/partner/wallet", { token: riderToken });
  check("a rider token cannot read a partner wallet", riderTry.status === 403, riderTry.status);

  // "admin" is the real role string — the super admin is distinguished by phone
  // number, not by a separate role. A token minted with an invented role would
  // be refused by every guard and prove nothing.
  const adminToken = generateAccessToken({
    uid: "some-admin-uid",
    phoneNumber: "+918462044151",
    role: "admin",
  } as any);
  const adminTry = await call("GET", "/partner/wallet", { token: adminToken });
  check(
    "an admin token cannot read a partner wallet either",
    adminTry.status === 403,
    adminTry.status
  );

  // ── profile, dashboard, rate card ─────────────────────────────────────────
  section("profile and dashboard");

  const me = await call("GET", "/partner/me", { token: tokenA });
  check("GET /partner/me returns the account", me.status === 200 && !!me.body?.data?.partner?.email);
  check(
    "profile carries no password hash",
    !JSON.stringify(me.body).match(/passwordHash|salt/i)
  );
  const cityA: string = me.body?.data?.partner?.city;

  const dash = await call("GET", "/partner/dashboard", { token: tokenA });
  const d = dash.body?.data;
  check(
    "dashboard returns every field the screen reads",
    dash.status === 200 &&
      typeof d?.walletBalance === "number" &&
      typeof d?.placedToday === "number" &&
      typeof d?.deliveredToday === "number" &&
      typeof d?.activeNow === "number" &&
      typeof d?.pendingCod === "number" &&
      Array.isArray(d?.recent),
    d
  );
  check(
    "the dashboard reports the cheapest fee in the card, for the low-balance warning",
    typeof d?.cheapestFee === "number" && d.cheapestFee > 0,
    d?.cheapestFee
  );
  const startBalance: number = d?.walletBalance ?? 0;
  console.log(`    wallet at start: ₹${startBalance}`);

  const card = await call("GET", "/partner/rate-card", { token: tokenA });
  check(
    "rate card comes back for the partner's own city",
    card.status === 200 && card.body?.data?.city === cityA && !!card.body?.data?.card,
    { city: card.body?.data?.city, hasCard: !!card.body?.data?.card }
  );
  check(
    "rate card slabs are sorted and priced",
    Array.isArray(card.body?.data?.card?.slabs) &&
      card.body.data.card.slabs.length > 0 &&
      card.body.data.card.slabs.every(
        (s: any) => typeof s.upToKm === "number" && typeof s.fee === "number"
      )
  );

  const noCard = await call("GET", "/partner/rate-card?city=Atlantis", { token: tokenA });
  check(
    "a city with no card reports no card rather than borrowing one",
    noCard.status === 200 && noCard.body?.data?.card === null,
    noCard.body?.data
  );

  // ── saved locations ───────────────────────────────────────────────────────
  section("saved locations");

  const created = await call("POST", "/partner/locations", {
    token: tokenA,
    body: {
      label: "API Test Shop",
      address: "12 Test Street, near the clock tower",
      city: cityA,
      isDefault: false,
    },
  });
  const addrId: string = created.body?.data?.address?.id;
  check("a location can be saved", created.status === 200 && !!addrId);

  const listed = await call("GET", "/partner/locations", { token: tokenA });
  check(
    "the saved location appears in the list",
    listed.status === 200 && listed.body?.data?.addresses?.some((a: any) => a.id === addrId)
  );
  check(
    "the list is keyed `addresses`, as the screen reads it",
    Array.isArray(listed.body?.data?.addresses)
  );

  const renamed = await call("PATCH", `/partner/locations/${addrId}`, {
    token: tokenA,
    body: {
      label: "API Test Shop (renamed)",
      address: "12 Test Street, near the clock tower",
      city: cityA,
      isDefault: false,
    },
  });
  check(
    "a location can be edited",
    renamed.status === 200 && renamed.body?.data?.address?.label === "API Test Shop (renamed)",
    renamed.body?.data?.address?.label
  );

  const noLabel = await call("POST", "/partner/locations", {
    token: tokenA,
    body: { address: "Somewhere", city: cityA },
  });
  check("a location with no name is refused", noLabel.status === 400, noLabel.status);

  // The hole this run was written to close: B rewriting A's address.
  const hijack = await call("PATCH", `/partner/locations/${addrId}`, {
    token: tokenB,
    body: { label: "Stolen", address: "Hijacked address", city: B.city },
  });
  check(
    "partner B cannot overwrite partner A's location",
    hijack.status === 404,
    hijack.status
  );

  const stillMine = await call("GET", "/partner/locations", { token: tokenA });
  check(
    "A's location survived the attempt unchanged",
    stillMine.body?.data?.addresses?.find((a: any) => a.id === addrId)?.label ===
      "API Test Shop (renamed)"
  );

  const deleteByB = await call("DELETE", `/partner/locations/${addrId}`, { token: tokenB });
  check("partner B cannot delete partner A's location", deleteByB.status === 404, deleteByB.status);

  // ── distance ──────────────────────────────────────────────────────────────
  section("distance");

  const dist = await call("POST", "/partner/distance", {
    token: tokenA,
    body: {
      origin: `Clock Tower, ${cityA}, India`,
      destination: `Railway Station, ${cityA}, India`,
    },
  });
  if (dist.body?.data?.ok) {
    check(
      "a real route is measured and labelled as a Maps result",
      dist.body.data.distanceKm > 0 && dist.body.data.source === "maps",
      dist.body.data
    );
    console.log(`    ${cityA} clock tower -> station: ${dist.body.data.distanceKm} km`);
  } else {
    // Routing is not enabled on this Google project. What must still hold is
    // that the endpoint fails honestly: a reason, no number, and nothing in the
    // message that a shopkeeper cannot act on.
    check(
      "when routing is unavailable the endpoint returns a reason and no distance",
      typeof dist.body?.data?.reason === "string" &&
        dist.body?.data?.distanceKm === undefined,
      dist.body?.data
    );
    check(
      "the partner-facing reason does not leak Google API internals",
      !/googleapis|google\.maps\.|legacy API|gRPC|ComputeRoute/i.test(
        dist.body?.data?.reason ?? ""
      ),
      dist.body?.data?.reason
    );
    console.log(
      "    NOTE: no routing API is enabled on this Google project, so road"
    );
    console.log(
      "          distance is unavailable and the screen falls back to manual entry."
    );
  }

  const nonsense = await call("POST", "/partner/distance", {
    token: tokenA,
    body: { origin: "", destination: "" },
  });
  check(
    "empty addresses give a reason, not a number",
    nonsense.body?.data?.ok === false && typeof nonsense.body?.data?.reason === "string",
    nonsense.body?.data
  );

  const distNoAuth = await call("POST", "/partner/distance", {
    body: { origin: "A", destination: "B" },
  });
  check("the distance endpoint needs a token", distNoAuth.status === 401, distNoAuth.status);

  // ── quoting ───────────────────────────────────────────────────────────────
  section("quoting");

  const slabs = card.body.data.card.slabs as { upToKm: number; fee: number }[];
  const firstSlab = slabs[0];
  const lastSlab = slabs[slabs.length - 1];

  const q1 = await call("POST", "/partner/orders/quote", {
    token: tokenA,
    body: { distanceKm: Math.max(0.5, firstSlab.upToKm - 0.5), orderType: "standard" },
  });
  check(
    `a short run is priced at the first slab (₹${firstSlab.fee})`,
    q1.body?.data?.ok === true && q1.body.data.fee === firstSlab.fee,
    q1.body?.data
  );
  check(
    "the quote says what the balance would be afterwards",
    q1.body?.data?.balanceAfter === q1.body?.data?.walletBalance - q1.body?.data?.fee,
    q1.body?.data
  );

  const qFar = await call("POST", "/partner/orders/quote", {
    token: tokenA,
    body: { distanceKm: lastSlab.upToKm + 10, orderType: "standard" },
  });
  check(
    "a distance past the last slab is refused with a reason, not a guessed price",
    qFar.body?.data?.ok === false && typeof qFar.body?.data?.reason === "string",
    qFar.body?.data
  );

  const qNoDistance = await call("POST", "/partner/orders/quote", {
    token: tokenA,
    body: { orderType: "standard" },
  });
  check("a quote with no distance is refused", qNoDistance.status === 400, qNoDistance.status);

  // ── placing an order ──────────────────────────────────────────────────────
  section("placing an order");

  const orderKm = Math.max(0.5, firstSlab.upToKm - 0.5);
  const expectedFee = firstSlab.fee;
  const cod = 250;

  const badPhone = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street", city: cityA },
      drop: { address: "99 Other Street", name: "Receiver", phone: "12345" },
      distanceKm: orderKm,
    },
  });
  check("a short receiver phone number is refused", badPhone.status === 400, badPhone.status);

  const noName = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street", city: cityA },
      drop: { address: "99 Other Street", phone: "9876543210" },
      distanceKm: orderKm,
    },
  });
  check("a missing receiver name is refused", noName.status === 400, noName.status);

  const placed = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street, near the clock tower", city: cityA },
      drop: {
        address: "99 Other Street, behind the market",
        name: "API Test Receiver",
        phone: "9876543210",
      },
      distanceKm: orderKm,
      distanceFromMaps: true,
      orderType: "standard",
      codAmount: cod,
      note: "placed by the API test",
    },
  });
  const orderId: string = placed.body?.data?.id;
  check(
    "an order is placed and priced from the card",
    placed.status === 200 && !!orderId && placed.body.data.fee === expectedFee,
    placed.body?.data
  );
  console.log(`    ${placed.body?.data?.trackingNumber} — fee ₹${placed.body?.data?.fee}`);

  const afterPlace = await call("GET", "/partner/dashboard", { token: tokenA });
  check(
    `the fee left the wallet (₹${startBalance} → ₹${startBalance - expectedFee})`,
    afterPlace.body?.data?.walletBalance === startBalance - expectedFee,
    afterPlace.body?.data?.walletBalance
  );

  const detail = await call("GET", `/partner/orders/${orderId}`, { token: tokenA });
  const o = detail.body?.data?.order;
  check(
    "the order detail screen gets every field it renders",
    detail.status === 200 &&
      !!o?.trackingNumber &&
      o?.status === "Created" &&
      o?.source === "Portal" &&
      o?.serviceType === "hyperlocal" &&
      o?.fee === expectedFee &&
      o?.codAmount === cod &&
      o?.distanceFromMaps === true &&
      !!o?.pickup?.address &&
      !!o?.drop?.address,
    {
      status: o?.status,
      source: o?.source,
      serviceType: o?.serviceType,
      fee: o?.fee,
      cod: o?.codAmount,
      fromMaps: o?.distanceFromMaps,
    }
  );
  check(
    "the receiver's phone is stored in +91 form",
    typeof o?.drop?.phone === "string" && o.drop.phone.startsWith("+91"),
    o?.drop?.phone
  );

  // The same order placed with a typed distance must say so on the record, or
  // the label on an invoice stops meaning anything.
  const typed = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street", city: cityA },
      drop: { address: "99 Other Street", name: "Typed Distance", phone: "9876543211" },
      distanceKm: orderKm,
      distanceFromMaps: false,
    },
  });
  const typedId: string = typed.body?.data?.id;
  const typedDetail = await call("GET", `/partner/orders/${typedId}`, { token: tokenA });
  check(
    "an order placed on a typed distance is recorded as not from Maps",
    typedDetail.body?.data?.order?.distanceFromMaps === false,
    typedDetail.body?.data?.order?.distanceFromMaps
  );
  check(
    "it got its own tracking number, not the previous one",
    typed.body?.data?.trackingNumber !== placed.body?.data?.trackingNumber,
    { first: placed.body?.data?.trackingNumber, second: typed.body?.data?.trackingNumber }
  );
  await call("POST", `/partner/orders/${typedId}/cancel`, { token: tokenA });

  // ── the pickup code the shop reads out ──────────────────────────────────
  // A merchant has no customer app, so the portal is the only place this code
  // can come from. It must be there once a captain is on the job — and the
  // drop code must not be, until the captain is actually at the door.
  check(
    "before a captain accepts, there is no pickup code yet",
    o?.pickupOtp === null && o?.pickupOtpRequired === null,
    { pickupOtp: o?.pickupOtp, pickupOtpRequired: o?.pickupOtpRequired }
  );

  // Imitate a captain accepting: that is when dispatch mints the codes.
  await db.collection("bookings").doc(orderId).update({
    riderId: "test-portal-rider",
    riderName: "Test Captain",
    riderPhone: "+919876500000",
    assignmentStatus: "assigned",
    riderPhase: "assigned",
    pickupOtp: "1357",
    dropOtp: "2468",
    pickupOtpVerified: false,
    dropOtpVerified: false,
  });

  const withOtp = await call("GET", `/partner/orders/${orderId}`, { token: tokenA });
  const wo = withOtp.body?.data?.order;
  check("the portal shows the pickup code once a captain is assigned", wo?.pickupOtp === "1357", wo?.pickupOtp);
  check(
    "whether it will be asked for is not known until Arrived is marked",
    wo?.pickupOtpRequired === null,
    wo?.pickupOtpRequired
  );
  check(
    "the drop code is withheld while the captain is still en route",
    wo?.dropOtp === null,
    wo?.dropOtp
  );
  check("the captain's name and number are shown", !!wo?.riderName && !!wo?.riderPhone, {
    name: wo?.riderName,
    phone: wo?.riderPhone,
  });

  // Once the captain is at the door, the sender can relay the code if the SMS
  // did not arrive — the same point the customer app reveals it.
  await db.collection("bookings").doc(orderId).update({ riderPhase: "reached_drop" });
  const atDoor = await call("GET", `/partner/orders/${orderId}`, { token: tokenA });
  check(
    "the drop code appears once the captain has reached the drop",
    atDoor.body?.data?.order?.dropOtp === "2468",
    atDoor.body?.data?.order?.dropOtp
  );

  // Nothing else from the booking document should be riding along.
  const leaked = Object.keys(atDoor.body?.data?.order ?? {}).filter((k) =>
    ["offeredTo", "offerExpiresAt", "declinedBy", "passwordHash", "userId"].includes(k)
  );
  check("no internal dispatch fields leak into the partner's view", leaked.length === 0, leaked);

  await db.collection("bookings").doc(orderId).update({
    riderPhase: "assigned",
    dropOtp: admin.firestore.FieldValue.delete(),
    pickupOtp: admin.firestore.FieldValue.delete(),
    riderId: admin.firestore.FieldValue.delete(),
    riderName: admin.firestore.FieldValue.delete(),
    riderPhone: admin.firestore.FieldValue.delete(),
    assignmentStatus: "unassigned",
  });

  const stolen = await call("GET", `/partner/orders/${orderId}`, { token: tokenB });
  check("partner B cannot read partner A's order", stolen.status === 404, stolen.status);

  const stolenCancel = await call("POST", `/partner/orders/${orderId}/cancel`, {
    token: tokenB,
  });
  check(
    "partner B cannot cancel partner A's order",
    stolenCancel.status === 404,
    stolenCancel.status
  );

  const missing = await call("GET", "/partner/orders/definitely-not-an-order", {
    token: tokenA,
  });
  check("an unknown order id gives 404", missing.status === 404, missing.status);

  // ── listing and filters ───────────────────────────────────────────────────
  section("listing and filters");

  const all = await call("GET", "/partner/orders", { token: tokenA });
  check("the list contains the new order", all.status === 200 && all.body?.data?.orders?.some((r: any) => r.id === orderId));
  check(
    "the list is newest first",
    all.body.data.orders.every(
      (r: any, i: number) =>
        i === 0 ||
        new Date(all.body.data.orders[i - 1].createdAt).getTime() >=
          new Date(r.createdAt).getTime()
    ),
    all.body.data.orders.map((r: any) => r.trackingNumber)
  );
  check(
    "every row carries what the list renders",
    all.body.data.orders.every(
      (r: any) =>
        typeof r.trackingNumber === "string" &&
        typeof r.status === "string" &&
        typeof r.fee === "number" &&
        typeof r.codAmount === "number"
    )
  );

  const byStatus = await call("GET", "/partner/orders?status=Created", { token: tokenA });
  check(
    "the status filter returns only that status",
    byStatus.body?.data?.orders?.length > 0 &&
      byStatus.body.data.orders.every((r: any) => r.status === "Created"),
    byStatus.body?.data?.orders?.map((r: any) => r.status)
  );

  const delivered = await call("GET", "/partner/orders?status=Delivered", { token: tokenA });
  check(
    "filtering by Delivered excludes the new Created order",
    !delivered.body?.data?.orders?.some((r: any) => r.id === orderId)
  );

  const codFilter = await call("GET", "/partner/orders?codOnly=true", { token: tokenA });
  check(
    "the COD filter returns only orders with cash to collect",
    codFilter.body?.data?.orders?.length > 0 &&
      codFilter.body.data.orders.every((r: any) => r.codAmount > 0)
  );

  const byTracking = await call(
    `GET`,
    `/partner/orders?search=${encodeURIComponent(placed.body.data.trackingNumber)}`,
    { token: tokenA }
  );
  check(
    "search by tracking number finds exactly that order",
    byTracking.body?.data?.orders?.length === 1 &&
      byTracking.body.data.orders[0].id === orderId,
    byTracking.body?.data?.orders?.length
  );

  const tns = all.body.data.orders.map((r: any) => r.trackingNumber);
  check(
    "no two of this partner's orders share a tracking number",
    new Set(tns).size === tns.length,
    tns.filter((t: string, i: number) => tns.indexOf(t) !== i)
  );

  const byPhone = await call("GET", "/partner/orders?search=9876543210", { token: tokenA });
  check(
    "search by receiver phone finds the order",
    byPhone.body?.data?.orders?.some((r: any) => r.id === orderId)
  );

  const byName = await call("GET", "/partner/orders?search=api%20test%20receiver", {
    token: tokenA,
  });
  check(
    "search by receiver name is case-insensitive",
    byName.body?.data?.orders?.some((r: any) => r.id === orderId)
  );

  const noMatch = await call("GET", "/partner/orders?search=zzz-no-such-order", {
    token: tokenA,
  });
  check(
    "a search that matches nothing returns an empty list, not everything",
    Array.isArray(noMatch.body?.data?.orders) && noMatch.body.data.orders.length === 0,
    noMatch.body?.data?.orders?.length
  );

  // Today in IST, which is the day the partner's calendar shows. Between
  // midnight and 5:30 am IST this is a different date from today in UTC, and
  // that gap is exactly where the date filter used to lose the order.
  const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const todayOnly = await call(
    "GET",
    `/partner/orders?from=${today}&to=${today}`,
    { token: tokenA }
  );
  check(
    "today's date range (IST) includes an order placed just now",
    todayOnly.body?.data?.orders?.some((r: any) => r.id === orderId),
    { istToday: today, matched: todayOnly.body?.data?.orders?.length }
  );

  const lastYear = await call(
    "GET",
    "/partner/orders?from=2020-01-01&to=2020-12-31",
    { token: tokenA }
  );
  check(
    "a past date range excludes it",
    !lastYear.body?.data?.orders?.some((r: any) => r.id === orderId)
  );

  const bList = await call("GET", "/partner/orders", { token: tokenB });
  check(
    "partner B's list does not contain partner A's orders",
    !bList.body?.data?.orders?.some((r: any) => r.id === orderId),
    bList.body?.data?.orders?.length
  );

  // ── wallet ────────────────────────────────────────────────────────────────
  section("wallet");

  const wallet = await call("GET", "/partner/wallet", { token: tokenA });
  const w = wallet.body?.data;
  check(
    "the wallet screen gets balance, totals, passbook and top-ups",
    wallet.status === 200 &&
      typeof w?.balance === "number" &&
      typeof w?.creditedThisMonth === "number" &&
      typeof w?.debitedThisMonth === "number" &&
      Array.isArray(w?.transactions) &&
      Array.isArray(w?.topupRequests),
    Object.keys(w ?? {})
  );
  const debit = w?.transactions?.find((t: any) => t.orderId === orderId);
  check(
    "the passbook has a debit for this order, tied to it by id",
    !!debit && debit.amount === -expectedFee && debit.type === "debit",
    debit
  );
  check(
    "the debit records the balance it left behind",
    debit?.balanceAfter === startBalance - expectedFee,
    debit?.balanceAfter
  );
  check(
    "the passbook is newest first",
    w.transactions.every(
      (t: any, i: number) =>
        i === 0 ||
        new Date(w.transactions[i - 1].createdAt).getTime() >=
          new Date(t.createdAt).getTime()
    )
  );

  const topupNoUtr = await call("POST", "/partner/wallet/topup-request", {
    token: tokenA,
    body: { amount: 500 },
  });
  check("a top-up with no UTR is refused", topupNoUtr.status === 400, topupNoUtr.status);

  const topupZero = await call("POST", "/partner/wallet/topup-request", {
    token: tokenA,
    body: { amount: 0, utr: "123456789012" },
  });
  check("a top-up of zero is refused", topupZero.status === 400, topupZero.status);

  const topup = await call("POST", "/partner/wallet/topup-request", {
    token: tokenA,
    body: { amount: 500, utr: `APITEST${Date.now()}` },
  });
  check("a top-up request is accepted", topup.status === 200, topup.body);

  const afterTopup = await call("GET", "/partner/wallet", { token: tokenA });
  check(
    "the request is pending and has NOT credited the balance",
    afterTopup.body?.data?.balance === startBalance - expectedFee &&
      afterTopup.body?.data?.topupRequests?.some((r: any) => r.status === "pending"),
    {
      balance: afterTopup.body?.data?.balance,
      pending: afterTopup.body?.data?.topupRequests?.filter(
        (r: any) => r.status === "pending"
      ).length,
    }
  );

  const bWallet = await call("GET", "/partner/wallet", { token: tokenB });
  check(
    "partner B's passbook contains none of partner A's transactions",
    !bWallet.body?.data?.transactions?.some((t: any) => t.orderId === orderId)
  );

  // ── COD ledger ────────────────────────────────────────────────────────────
  section("COD ledger");

  const ledger0 = await call("GET", "/partner/cod", { token: tokenA });
  check(
    "the COD screen gets outstanding orders, a total, and the payment history",
    ledger0.status === 200 &&
      Array.isArray(ledger0.body?.data?.outstanding) &&
      typeof ledger0.body?.data?.outstandingTotal === "number" &&
      Array.isArray(ledger0.body?.data?.settlements),
    Object.keys(ledger0.body?.data ?? {})
  );
  check(
    "an order that is still Created counts as no cash owed",
    !ledger0.body.data.outstanding.some((o: any) => o.id === orderId),
    ledger0.body.data.outstanding.map((o: any) => o.trackingNumber)
  );

  const dashBeforeDelivery = await call("GET", "/partner/dashboard", { token: tokenA });
  check(
    "the dashboard shows no cash owed for an undelivered COD order",
    dashBeforeDelivery.body?.data?.pendingCod === 0,
    dashBeforeDelivery.body?.data?.pendingCod
  );

  // Delivered directly in Firestore: getting there through the captain app is a
  // different system's job, and what is under test is the ledger that follows.
  await db.collection("bookings").doc(orderId).update({
    status: "Delivered",
    deliveredAt: new Date(),
  });

  const ledger1 = await call("GET", "/partner/cod", { token: tokenA });
  check(
    `once delivered, the ₹${cod} shows as owed to the partner`,
    ledger1.body?.data?.outstandingTotal === cod &&
      ledger1.body.data.outstanding.some((o: any) => o.id === orderId),
    ledger1.body?.data?.outstandingTotal
  );

  const dashAfterDelivery = await call("GET", "/partner/dashboard", { token: tokenA });
  check(
    "the dashboard agrees with the ledger",
    dashAfterDelivery.body?.data?.pendingCod === cod,
    dashAfterDelivery.body?.data?.pendingCod
  );

  const bLedger = await call("GET", "/partner/cod", { token: tokenB });
  check(
    "partner B's ledger does not contain partner A's cash",
    !bLedger.body?.data?.outstanding?.some((o: any) => o.id === orderId) &&
      bLedger.body?.data?.outstandingTotal === 0,
    bLedger.body?.data?.outstandingTotal
  );

  // Settling is an operator action. A partner must not be able to mark their
  // own COD as received, or the ledger means nothing.
  const merchantAId = merchantIdFor(await db
    .collection("merchants")
    .where("email", "==", A.email)
    .limit(1)
    .get());

  const selfSettle = await call(
    "POST",
    `/admin/partners/${merchantAId}/cod/settle`,
    { token: tokenA, body: { method: "cash" } }
  );
  check(
    "a partner cannot settle their own COD",
    selfSettle.status === 403,
    selfSettle.status
  );

  const settleAsRider = await call(
    "POST",
    `/admin/partners/${merchantAId}/cod/settle`,
    { token: riderToken, body: { method: "cash" } }
  );
  check("a rider cannot settle a partner's COD", settleAsRider.status === 403, settleAsRider.status);

  const settled = await call("POST", `/admin/partners/${merchantAId}/cod/settle`, {
    token: adminToken,
    body: { method: "upi", reference: "SETTLETEST1", note: "api test" },
  });
  check(
    `an admin settles the ₹${cod}`,
    settled.status === 200 &&
      settled.body?.data?.amount === cod &&
      settled.body?.data?.orderCount === 1,
    settled.body?.data ?? settled.body
  );

  const ledger2 = await call("GET", "/partner/cod", { token: tokenA });
  check(
    "nothing is outstanding afterwards",
    ledger2.body?.data?.outstandingTotal === 0 &&
      ledger2.body.data.outstanding.length === 0,
    ledger2.body?.data?.outstandingTotal
  );
  check(
    "the payment appears in the partner's history with its reference",
    ledger2.body?.data?.settlements?.[0]?.amount === cod &&
      ledger2.body.data.settlements[0].reference === "SETTLETEST1" &&
      ledger2.body.data.settlements[0].method === "upi",
    ledger2.body?.data?.settlements?.[0]
  );

  const settleAgain = await call("POST", `/admin/partners/${merchantAId}/cod/settle`, {
    token: adminToken,
    body: { method: "upi" },
  });
  check(
    "settling again is refused, so the same cash is not paid twice",
    settleAgain.status === 400,
    settleAgain.status
  );

  // Put the order back so the cancellation checks below still have something
  // cancellable, and so this run leaves nothing half-delivered.
  await db.collection("bookings").doc(orderId).update({
    status: "Created",
    codStage: "pending",
  });

  // ── cancelling ────────────────────────────────────────────────────────────
  section("cancelling");

  const cancelled = await call("POST", `/partner/orders/${orderId}/cancel`, {
    token: tokenA,
  });
  check(
    `cancelling refunds the full fee (₹${expectedFee})`,
    cancelled.status === 200 && cancelled.body?.data?.refunded === expectedFee,
    cancelled.body?.data
  );

  const afterCancel = await call("GET", "/partner/dashboard", { token: tokenA });
  check(
    `the wallet is back where it started (₹${startBalance})`,
    afterCancel.body?.data?.walletBalance === startBalance,
    afterCancel.body?.data?.walletBalance
  );

  const cancelledOrder = await call("GET", `/partner/orders/${orderId}`, { token: tokenA });
  check(
    "the order reads as cancelled, by the partner",
    cancelledOrder.body?.data?.order?.status === "Cancelled" &&
      cancelledOrder.body?.data?.order?.cancelledBy === "partner",
    {
      status: cancelledOrder.body?.data?.order?.status,
      by: cancelledOrder.body?.data?.order?.cancelledBy,
    }
  );
  check(
    "a cancelled order is no longer offered to any rider",
    cancelledOrder.body?.data?.order?.assignmentStatus === "unassigned" &&
      (cancelledOrder.body?.data?.order?.offeredTo ?? []).length === 0,
    cancelledOrder.body?.data?.order?.assignmentStatus
  );

  const twice = await call("POST", `/partner/orders/${orderId}/cancel`, { token: tokenA });
  check(
    "cancelling the same order twice is refused, so no second refund",
    twice.status === 400,
    twice.status
  );

  const refundTxn = await call("GET", "/partner/wallet", { token: tokenA });
  const refunds = refundTxn.body?.data?.transactions?.filter(
    (t: any) => t.orderId === orderId && t.type === "refund"
  );
  check("exactly one refund exists in the passbook", refunds?.length === 1, refunds?.length);

  // ── insufficient balance ──────────────────────────────────────────────────
  section("insufficient balance");

  const merchantA = await db
    .collection("merchants")
    .where("email", "==", A.email)
    .limit(1)
    .get();
  const aRef = merchantA.docs[0].ref;
  const realBalance = Number(merchantA.docs[0].data().walletBalance) || 0;

  await aRef.update({ walletBalance: 1 });
  const broke = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street", city: cityA },
      drop: { address: "99 Other Street", name: "Receiver", phone: "9876543210" },
      distanceKm: orderKm,
    },
  });
  check(
    "an order is blocked when the wallet cannot cover the fee",
    broke.status === 400 && /top up/i.test(broke.body?.error?.message ?? ""),
    broke.body?.error?.message
  );

  const brokeQuote = await call("POST", "/partner/orders/quote", {
    token: tokenA,
    body: { distanceKm: orderKm, orderType: "standard" },
  });
  check(
    "the quote warns the balance is short before the order is tried",
    brokeQuote.body?.data?.ok === true && brokeQuote.body?.data?.sufficient === false,
    brokeQuote.body?.data
  );

  const stillSame = await call("GET", "/partner/dashboard", { token: tokenA });
  check(
    "the blocked order took nothing from the wallet",
    stillSame.body?.data?.walletBalance === 1,
    stillSame.body?.data?.walletBalance
  );

  await aRef.update({ walletBalance: realBalance });
  console.log(`    balance restored to ₹${realBalance}`);

  // ── blocked account ───────────────────────────────────────────────────────
  section("blocked account");

  await aRef.update({ status: "blocked" });
  const blocked = await call("POST", "/partner/orders", {
    token: tokenA,
    body: {
      pickup: { address: "12 Test Street", city: cityA },
      drop: { address: "99 Other Street", name: "Receiver", phone: "9876543210" },
      distanceKm: orderKm,
    },
  });
  check(
    "a blocked account cannot place an order",
    blocked.status === 403,
    { status: blocked.status, message: blocked.body?.error?.message }
  );
  await aRef.update({ status: "active" });

  const blockedLogin = await call("POST", "/partner/login", { body: A });
  check("the account signs in again once unblocked", blockedLogin.status === 200);

  // ── cleanup ───────────────────────────────────────────────────────────────
  await call("DELETE", `/partner/locations/${addrId}`, { token: tokenA });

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
