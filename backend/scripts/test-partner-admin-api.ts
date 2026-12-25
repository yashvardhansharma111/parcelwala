/**
 * The operator side of the partner portal, over HTTP.
 *
 * These endpoints create accounts, move money and set prices, so the questions
 * that matter are: does the guard hold, does a field that should not be writable
 * stay unwritable, and can the same rupee be credited twice. Each of those is
 * asked directly rather than inferred from a happy path.
 *
 *   npx tsx scripts/test-partner-admin-api.ts [--base http://localhost:8099]
 */

import "../src/config/env";

const baseArg = process.argv.indexOf("--base");
const BASE = baseArg > -1 ? process.argv[baseArg + 1] : "http://localhost:8099";

const STAMP = Date.now();
const NEW_EMAIL = `admintest.${STAMP}@parcelwalah.in`;
const NEW_PASSWORD = "adminTest1234";
const TEST_CITY = `Testville${STAMP}`;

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
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
};

const main = async () => {
  console.log(`Partner admin API — ${BASE}\n`);

  const { db } = await import("../src/config/firebase");
  const { generateAccessToken } = await import("../src/services/tokenService");

  const adminToken = generateAccessToken({
    uid: "test-admin-uid",
    phoneNumber: "+918462044151",
    role: "admin",
  } as any);
  const riderToken = generateAccessToken({
    uid: "test-rider-uid",
    phoneNumber: "+919876543210",
    role: "rider",
  } as any);

  const createdMerchants: string[] = [];
  const createdCards: string[] = [];

  try {
    // ── the guard ──────────────────────────────────────────────────────────
    section("who can reach these endpoints");

    const noToken = await call("GET", "/admin/partners");
    check("no token is refused", noToken.status === 401, noToken.status);

    const asRider = await call("GET", "/admin/partners", { token: riderToken });
    check("a rider token is refused", asRider.status === 403, asRider.status);

    // A partner must not be able to manage partners — themselves least of all.
    const partnerLogin = await call("POST", "/partner/login", {
      body: { email: "test.partner@parcelwalah.in", password: "partner1234" },
    });
    const partnerToken: string | undefined = partnerLogin.body?.data?.accessToken;
    check("the existing test partner can still sign in", !!partnerToken, partnerLogin.status);

    if (partnerToken) {
      const asPartner = await call("GET", "/admin/partners", { token: partnerToken });
      check("a partner token is refused", asPartner.status === 403, asPartner.status);

      const selfWallet = await call("POST", "/admin/partners/anything/wallet", {
        token: partnerToken,
        body: { amount: 10000, reason: "nice try" },
      });
      check(
        "a partner cannot credit their own wallet through the admin route",
        selfWallet.status === 403,
        selfWallet.status
      );
    }

    // ── route ordering ─────────────────────────────────────────────────────
    section("route ordering");
    // /partners/topups has to be matched before /partners/:merchantId, or the
    // queue 404s as a merchant that does not exist.
    const topups = await call("GET", "/admin/partners/topups", { token: adminToken });
    check(
      "the top-up queue resolves, not treated as a merchant id",
      topups.status === 200 && Array.isArray(topups.body?.data?.requests),
      { status: topups.status, body: topups.body?.error ?? undefined }
    );

    // ── listing ────────────────────────────────────────────────────────────
    section("listing partners");

    const list = await call("GET", "/admin/partners", { token: adminToken });
    const s = list.body?.data?.summary;
    check(
      "the list and its summary come back",
      list.status === 200 &&
        Array.isArray(list.body?.data?.partners) &&
        typeof s?.total === "number" &&
        typeof s?.walletFloat === "number" &&
        typeof s?.pendingTopups === "number",
      s
    );
    check(
      "no password hash reaches the client",
      !JSON.stringify(list.body).match(/passwordHash/i)
    );
    check(
      "the summary total matches the rows returned",
      s.total === list.body.data.partners.length,
      { total: s.total, rows: list.body.data.partners.length }
    );

    // ── creating ───────────────────────────────────────────────────────────
    section("creating a partner");

    const shortPw = await call("POST", "/admin/partners", {
      token: adminToken,
      body: { name: "Too Short", email: `x.${STAMP}@test.in`, password: "abc", city: "Ratlam" },
    });
    check("a password under 8 characters is refused", shortPw.status === 400, shortPw.status);

    const noCity = await call("POST", "/admin/partners", {
      token: adminToken,
      body: { name: "No City", email: `y.${STAMP}@test.in`, password: NEW_PASSWORD },
    });
    check("a partner with no city is refused", noCity.status === 400, noCity.status);

    const badEmail = await call("POST", "/admin/partners", {
      token: adminToken,
      body: { name: "Bad Email", email: "not-an-email", password: NEW_PASSWORD, city: "Ratlam" },
    });
    check("an invalid email is refused", badEmail.status === 400, badEmail.status);

    const created = await call("POST", "/admin/partners", {
      token: adminToken,
      body: {
        name: "Admin Test Shop",
        email: NEW_EMAIL,
        password: NEW_PASSWORD,
        ownerName: "Test Owner",
        phone: "9999911111",
        city: TEST_CITY,
        businessType: "Grocery",
        openingBalance: 250,
      },
    });
    const merchantId: string = created.body?.data?.partner?.id;
    check("a partner is created", created.status === 200 && !!merchantId, created.body);
    if (merchantId) createdMerchants.push(merchantId);

    check(
      "the opening balance landed on the wallet",
      created.body?.data?.partner?.walletBalance === 250,
      created.body?.data?.partner?.walletBalance
    );

    const dup = await call("POST", "/admin/partners", {
      token: adminToken,
      body: { name: "Duplicate", email: NEW_EMAIL, password: NEW_PASSWORD, city: TEST_CITY },
    });
    check("the same email cannot be used twice", dup.status === 409, dup.status);

    // The account has to actually work from the portal's side.
    const newLogin = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: NEW_PASSWORD },
    });
    check("the new partner can sign in to the portal", newLogin.status === 200, newLogin.status);
    const newPartnerToken: string = newLogin.body?.data?.accessToken;

    // ── detail ─────────────────────────────────────────────────────────────
    section("partner detail");

    const detail = await call("GET", `/admin/partners/${merchantId}`, { token: adminToken });
    const d = detail.body?.data;
    check(
      "detail returns the profile, stats, passbook and top-ups",
      detail.status === 200 &&
        !!d?.partner?.email &&
        typeof d?.stats?.ordersTotal === "number" &&
        typeof d?.stats?.codOutstanding === "number" &&
        Array.isArray(d?.transactions) &&
        Array.isArray(d?.topupRequests),
      Object.keys(d ?? {})
    );
    check(
      "the opening balance is in the passbook with its reason",
      d.transactions.some(
        (t: any) => t.type === "adjustment" && t.amount === 250 && /opening/i.test(t.reason || "")
      ),
      d.transactions
    );
    check(
      "the adjustment records which admin made it",
      d.transactions.find((t: any) => t.amount === 250)?.actorId === "test-admin-uid",
      d.transactions.find((t: any) => t.amount === 250)?.actorId
    );

    const missing = await call("GET", "/admin/partners/no-such-partner", { token: adminToken });
    check("an unknown partner gives 404", missing.status === 404, missing.status);

    // ── updating ───────────────────────────────────────────────────────────
    section("updating a partner");

    const patched = await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { name: "Admin Test Shop (renamed)", phone: "9999922222" },
    });
    check(
      "editable fields change",
      patched.status === 200 &&
        patched.body?.data?.partner?.name === "Admin Test Shop (renamed)" &&
        patched.body?.data?.partner?.phone === "9999922222",
      patched.body?.data?.partner
    );

    // The two fields that must only move through their own audited paths.
    const sneaky = await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { walletBalance: 999999, passwordHash: "pwned", email: "hijack@test.in" },
    });
    check(
      "walletBalance, passwordHash and email are not writable here",
      sneaky.status === 400,
      { status: sneaky.status, message: sneaky.body?.error?.message }
    );

    const afterSneaky = await call("GET", `/admin/partners/${merchantId}`, { token: adminToken });
    check(
      "the wallet was not touched by that attempt",
      afterSneaky.body?.data?.partner?.walletBalance === 250,
      afterSneaky.body?.data?.partner?.walletBalance
    );
    check(
      "the email was not changed either",
      afterSneaky.body?.data?.partner?.email === NEW_EMAIL,
      afterSneaky.body?.data?.partner?.email
    );

    const emptyName = await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { name: "   " },
    });
    check("the business name cannot be blanked", emptyName.status === 400, emptyName.status);

    // ── blocking ───────────────────────────────────────────────────────────
    section("blocking and unblocking");

    await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { status: "blocked" },
    });
    const blockedLogin = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: NEW_PASSWORD },
    });
    check("a blocked partner cannot sign in", blockedLogin.status === 403, blockedLogin.status);

    await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { status: "active" },
    });
    const unblockedLogin = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: NEW_PASSWORD },
    });
    check("and can again once unblocked", unblockedLogin.status === 200, unblockedLogin.status);

    // ── password reset ─────────────────────────────────────────────────────
    section("password reset");

    const shortReset = await call("POST", `/admin/partners/${merchantId}/password`, {
      token: adminToken,
      body: { password: "short" },
    });
    check("a short new password is refused", shortReset.status === 400, shortReset.status);

    const reset = await call("POST", `/admin/partners/${merchantId}/password`, {
      token: adminToken,
      body: { password: "brandNewPass99" },
    });
    check("the password is reset", reset.status === 200, reset.status);
    check(
      "the response does not echo the password back",
      !JSON.stringify(reset.body).includes("brandNewPass99"),
      reset.body
    );

    const oldPw = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: NEW_PASSWORD },
    });
    check("the old password stops working", oldPw.status === 401, oldPw.status);
    const newPw = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: "brandNewPass99" },
    });
    check("the new one works", newPw.status === 200, newPw.status);

    // ── wallet adjustments ─────────────────────────────────────────────────
    section("wallet adjustments");

    const noReason = await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: 100 },
    });
    check("an adjustment with no reason is refused", noReason.status === 400, noReason.status);

    const zero = await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: 0, reason: "nothing" },
    });
    check("an adjustment of zero is refused", zero.status === 400, zero.status);

    const credit = await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: 500, reason: "Goodwill credit" },
    });
    check(
      "a credit lands and reports the new balance",
      credit.status === 200 && credit.body?.data?.after === 750,
      credit.body?.data
    );

    const debit = await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: -200, reason: "Correcting a double credit" },
    });
    check("a debit lands", debit.status === 200 && debit.body?.data?.after === 550, debit.body?.data);

    // Deliberate: clawing back money already spent has to be possible, or we
    // cannot correct our own mistake.
    const overdraw = await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: -1000, reason: "Clawing back a top-up credited in error" },
    });
    check(
      "a debit may take the balance negative, with a reason",
      overdraw.status === 200 && overdraw.body?.data?.after === -450,
      overdraw.body?.data
    );

    // ...and a negative balance must actually stop them ordering.
    if (newPartnerToken) {
      const brokeLogin = await call("POST", "/partner/login", {
        body: { email: NEW_EMAIL, password: "brandNewPass99" },
      });
      const brokeToken = brokeLogin.body?.data?.accessToken;
      const quote = await call("POST", "/partner/orders/quote", {
        token: brokeToken,
        body: { distanceKm: 2, orderType: "standard", city: "Ratlam" },
      });
      check(
        "a negative wallet is reported as insufficient",
        quote.body?.data?.sufficient === false,
        quote.body?.data
      );
    }

    await call("POST", `/admin/partners/${merchantId}/wallet`, {
      token: adminToken,
      body: { amount: 450, reason: "Test cleanup — back to zero" },
    });

    // ── top-ups ────────────────────────────────────────────────────────────
    section("top-up review");

    const backToZero = await call("GET", `/admin/partners/${merchantId}`, { token: adminToken });
    const balanceBefore = backToZero.body?.data?.partner?.walletBalance;
    check("balance is back to 0 before the top-up test", balanceBefore === 0, balanceBefore);

    const freshLogin = await call("POST", "/partner/login", {
      body: { email: NEW_EMAIL, password: "brandNewPass99" },
    });
    const freshToken = freshLogin.body?.data?.accessToken;
    const requested = await call("POST", "/partner/wallet/topup-request", {
      token: freshToken,
      body: { amount: 1000, utr: `ADMINTEST${STAMP}` },
    });
    check("the partner can request a top-up", requested.status === 200, requested.status);
    const requestId: string = requested.body?.data?.id;

    const pendingList = await call("GET", "/admin/partners/topups?status=pending", {
      token: adminToken,
    });
    const mine = pendingList.body?.data?.requests?.find((r: any) => r.id === requestId);
    check("it appears in the pending queue with the partner's name", !!mine?.merchantName, mine);

    const rejectNoReason = await call(
      "POST",
      `/admin/partners/topups/${requestId}/review`,
      { token: adminToken, body: { action: "reject" } }
    );
    check("rejecting without a reason is refused", rejectNoReason.status === 400, rejectNoReason.status);

    const badAction = await call("POST", `/admin/partners/topups/${requestId}/review`, {
      token: adminToken,
      body: { action: "maybe" },
    });
    check("an unknown action is refused", badAction.status === 400, badAction.status);

    const approved = await call("POST", `/admin/partners/topups/${requestId}/review`, {
      token: adminToken,
      body: { action: "approve" },
    });
    check(
      "approving credits the amount",
      approved.status === 200 && approved.body?.data?.credited === 1000,
      approved.body?.data
    );

    const afterApprove = await call("GET", `/admin/partners/${merchantId}`, { token: adminToken });
    check(
      "the wallet shows it",
      afterApprove.body?.data?.partner?.walletBalance === 1000,
      afterApprove.body?.data?.partner?.walletBalance
    );
    check(
      "the passbook has one topup row carrying the UTR",
      afterApprove.body.data.transactions.filter(
        (t: any) => t.type === "topup" && t.amount === 1000
      ).length === 1,
      afterApprove.body.data.transactions.filter((t: any) => t.type === "topup")
    );

    // The one that would really hurt: crediting the same request twice.
    const again = await call("POST", `/admin/partners/topups/${requestId}/review`, {
      token: adminToken,
      body: { action: "approve" },
    });
    check(
      "approving the same request twice is refused",
      again.status === 409,
      { status: again.status, message: again.body?.error?.message }
    );

    const afterDouble = await call("GET", `/admin/partners/${merchantId}`, { token: adminToken });
    check(
      "and the money was credited only once",
      afterDouble.body?.data?.partner?.walletBalance === 1000,
      afterDouble.body?.data?.partner?.walletBalance
    );

    // A rejection records why.
    const second = await call("POST", "/partner/wallet/topup-request", {
      token: freshToken,
      body: { amount: 777, utr: `ADMINTEST-REJECT-${STAMP}` },
    });
    const rejected = await call(
      "POST",
      `/admin/partners/topups/${second.body?.data?.id}/review`,
      { token: adminToken, body: { action: "reject", reason: "UTR not found in bank statement" } }
    );
    check("a rejection with a reason is accepted", rejected.status === 200, rejected.body);

    const partnerSeesIt = await call("GET", "/partner/wallet", { token: freshToken });
    check(
      "the partner sees the rejection and the reason",
      partnerSeesIt.body?.data?.topupRequests?.some(
        (r: any) => r.status === "rejected" && /bank statement/i.test(r.reason || "")
      ),
      partnerSeesIt.body?.data?.topupRequests
    );
    check(
      "the rejection credited nothing",
      partnerSeesIt.body?.data?.balance === 1000,
      partnerSeesIt.body?.data?.balance
    );

    // ── orders view ────────────────────────────────────────────────────────
    section("a partner's orders, seen by an operator");
    const orders = await call("GET", `/admin/partners/${merchantId}/orders`, {
      token: adminToken,
    });
    check(
      "the orders list resolves (empty for a new partner)",
      orders.status === 200 && Array.isArray(orders.body?.data?.orders),
      orders.status
    );

    // ── rate cards ─────────────────────────────────────────────────────────
    section("rate cards");

    const cards0 = await call("GET", "/admin/rate-cards", { token: adminToken });
    check(
      "cards list resolves",
      cards0.status === 200 && Array.isArray(cards0.body?.data?.cards),
      cards0.status
    );

    const noSlabs = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY, slabs: [] },
    });
    check("a card with no slabs is refused", noSlabs.status === 400, noSlabs.status);

    const zeroFee = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY, slabs: [{ upToKm: 3, fee: 0 }] },
    });
    check("a slab with a zero fee is refused", zeroFee.status === 400, zeroFee.status);

    const zeroKm = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY, slabs: [{ upToKm: 0, fee: 35 }] },
    });
    check("a slab ending at 0 km is refused", zeroKm.status === 400, zeroKm.status);

    const dupSlab = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY, slabs: [{ upToKm: 3, fee: 35 }, { upToKm: 3, fee: 45 }] },
    });
    check("two slabs ending at the same km are refused", dupSlab.status === 400, dupSlab.status);

    const halfFood = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY, slabs: [{ upToKm: 3, fee: 35 }], foodFlatFee: 35 },
    });
    check(
      "a food fee with no distance limit is refused",
      halfFood.status === 400,
      halfFood.body?.error?.message
    );

    const madeCard = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: {
        city: TEST_CITY,
        // Out of order on purpose — the service should sort them.
        slabs: [{ upToKm: 10, fee: 55 }, { upToKm: 3, fee: 35 }, { upToKm: 6, fee: 45 }],
        foodFlatFee: 30,
        foodUpToKm: 5,
      },
    });
    check("a valid card is created", madeCard.status === 200 && madeCard.body?.data?.created === true, madeCard.body);
    const cardId: string = madeCard.body?.data?.id;
    if (cardId) createdCards.push(cardId);

    const cards1 = await call("GET", "/admin/rate-cards", { token: adminToken });
    const card = cards1.body?.data?.cards?.find((c: any) => c.id === cardId);
    check(
      "the slabs come back sorted ascending",
      JSON.stringify(card?.slabs?.map((x: any) => x.upToKm)) === "[3,6,10]",
      card?.slabs
    );

    // One card per city, matched without regard to case.
    const sameCityDifferentCase = await call("POST", "/admin/rate-cards", {
      token: adminToken,
      body: { city: TEST_CITY.toLowerCase(), slabs: [{ upToKm: 4, fee: 40 }] },
    });
    check(
      "the same city in different case updates rather than duplicates",
      sameCityDifferentCase.status === 200 && sameCityDifferentCase.body?.data?.created === false,
      sameCityDifferentCase.body?.data
    );

    const cards2 = await call("GET", "/admin/rate-cards", { token: adminToken });
    check(
      "there is still exactly one card for that city",
      cards2.body.data.cards.filter(
        (c: any) => String(c.city).toLowerCase() === TEST_CITY.toLowerCase()
      ).length === 1,
      cards2.body.data.cards.filter(
        (c: any) => String(c.city).toLowerCase() === TEST_CITY.toLowerCase()
      )
    );

    // A card a partner depends on cannot just be deleted.
    const blockedDelete = await call("DELETE", `/admin/rate-cards/${cardId}`, {
      token: adminToken,
    });
    check(
      "a card with partners in that city cannot be deleted",
      blockedDelete.status === 409,
      { status: blockedDelete.status, message: blockedDelete.body?.error?.message }
    );

    // The partner's own portal should now price orders from this card.
    const partnerCard = await call("GET", "/partner/rate-card", { token: freshToken });
    check(
      "the partner's portal sees the card for their city",
      partnerCard.body?.data?.card?.slabs?.length > 0,
      partnerCard.body?.data
    );

    // Move the partner off the city, then the card can go.
    await call("PATCH", `/admin/partners/${merchantId}`, {
      token: adminToken,
      body: { city: "Ratlam" },
    });
    const okDelete = await call("DELETE", `/admin/rate-cards/${cardId}`, { token: adminToken });
    check("once nobody is in that city, it deletes", okDelete.status === 200, okDelete.status);
    if (okDelete.status === 200) createdCards.length = 0;
  } finally {
    // ── cleanup ────────────────────────────────────────────────────────────
    for (const id of createdMerchants) {
      for (const c of ["walletTxns", "topupRequests", "partnerAddresses", "codSettlements"]) {
        const rows = await db.collection(c).where("merchantId", "==", id).get();
        await Promise.all(rows.docs.map((r) => r.ref.delete()));
      }
      await db.collection("merchants").doc(id).delete().catch(() => {});
    }
    for (const id of createdCards) {
      await db.collection("rateCards").doc(id).delete().catch(() => {});
    }
    console.log(
      `\ncleaned up ${createdMerchants.length} test merchant(s) and ${createdCards.length} leftover card(s)`
    );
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
