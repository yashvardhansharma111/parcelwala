/**
 * Read-only OneSignal subscription audit. Counts only.
 */
import "dotenv/config";
import axios from "axios";
import { AppCreds } from "../src/config/creds";
import { db } from "../src/config/firebase";

const run = async () => {
  const appId = AppCreds.onesignal.appId;
  const key = AppCreds.onesignal.restApiKey;
  if (!appId || !key) {
    console.log("OneSignal not configured");
    process.exit(1);
  }

  type Player = {
    id?: string;
    invalid_identifier?: boolean;
    notification_types?: number;
    external_user_id?: string | null;
    identifier?: string | null;
    device_type?: number;
  };

  const players: Player[] = [];
  let offset = 0;
  const limit = 300;
  for (let page = 0; page < 40; page++) {
    const { data } = await axios.get("https://onesignal.com/api/v1/players", {
      params: { app_id: appId, limit, offset },
      headers: { Authorization: `Key ${key}` },
      timeout: 20000,
    });
    if (page === 0) {
      console.log(
        "v1 meta",
        JSON.stringify({
          total_count: data.total_count,
          players: (data.players || []).length,
          keys: Object.keys(data),
        })
      );
    }
    const batch: Player[] = data.players || [];
    if (page === 0 && batch[0]) {
      console.log("player keys", Object.keys(batch[0]).join(","));
    }
    players.push(...batch);
    if (batch.length === 0) break;
    offset += batch.length;
    if (data.total_count && offset >= data.total_count) break;
  }

  const byExternal = new Map<string, Player[]>();
  const byIdentifier = new Map<string, number>();
  let withExternal = 0;
  let invalid = 0;
  let unsubscribed = 0;

  for (const p of players) {
    if (p.invalid_identifier) invalid++;
    if (p.notification_types === -2 || p.notification_types === 0) unsubscribed++;
    if (p.external_user_id) {
      withExternal++;
      const list = byExternal.get(p.external_user_id) || [];
      list.push(p);
      byExternal.set(p.external_user_id, list);
    }
    if (p.identifier) {
      byIdentifier.set(p.identifier, (byIdentifier.get(p.identifier) || 0) + 1);
    }
  }

  let usersWithDupSubs = 0;
  let extraSubs = 0;
  const hist: Record<string, number> = {};
  for (const list of byExternal.values()) {
    const n = String(list.length);
    hist[n] = (hist[n] || 0) + 1;
    if (list.length > 1) {
      usersWithDupSubs++;
      extraSubs += list.length - 1;
    }
  }

  let identifiersShared = 0;
  for (const n of byIdentifier.values()) {
    if (n > 1) identifiersShared++;
  }

  console.log(
    JSON.stringify(
      {
        players: players.length,
        withExternalUserId: withExternal,
        distinctExternalUsers: byExternal.size,
        usersWithMultipleSubscriptions: usersWithDupSubs,
        extraSubscriptions: extraSubs,
        subscriptionsPerUser: hist,
        invalidIdentifier: invalid,
        unsubscribedOrZero: unsubscribed,
        pushTokensSharedAcrossPlayers: identifiersShared,
        distinctPushTokens: byIdentifier.size,
      },
      null,
      2
    )
  );

  const sample = await db
    .collection("users")
    .where("role", "==", "customer")
    .limit(1)
    .get();
  const sampleId = sample.docs[0]?.id;
  if (sampleId) {
    try {
      const userRes = await axios.get(
        `https://api.onesignal.com/apps/${appId}/users/by/external_id/${sampleId}`,
        { headers: { Authorization: `Key ${key}` }, timeout: 15000 }
      );
      const subs = userRes.data?.subscriptions || [];
      console.log(
        "sample user subscriptions",
        JSON.stringify({
          count: subs.length,
          enabled: subs.filter((s: any) => s.enabled !== false).length,
          types: subs.map((s: any) => s.type),
        })
      );
    } catch (e: any) {
      console.log(
        "sample user lookup",
        e?.response?.status,
        JSON.stringify(e?.response?.data)?.slice(0, 300)
      );
    }
  }

  process.exit(0);
};

run().catch((e) => {
  console.error(e?.response?.status, e?.response?.data?.errors || e?.message || e);
  process.exit(1);
});
