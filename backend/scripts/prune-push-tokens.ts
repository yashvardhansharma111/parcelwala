/**
 * One-time cleanup of duplicate and dead OneSignal subscriptions.
 *
 * Keeps the newest valid subscription per person. Deletes the rest, including
 * subscriptions OneSignal has already marked invalid. Then makes Firestore
 * agree: one player id on one user, and that id is the one we kept.
 *
 * Prints counts only.
 */
import "dotenv/config";
import axios from "axios";
import * as admin from "firebase-admin";
import { db } from "../src/config/firebase";
import { AppCreds } from "../src/config/creds";

type Player = {
  id: string;
  invalid_identifier?: boolean;
  external_user_id?: string | null;
  last_active?: number;
};

const auth = () => {
  const key = AppCreds.onesignal.restApiKey || "";
  return key.startsWith("os_v2_") ? `Key ${key}` : `Basic ${key}`;
};

const fetchPlayers = async (): Promise<Player[]> => {
  const appId = AppCreds.onesignal.appId;
  const players: Player[] = [];
  let offset = 0;
  for (let page = 0; page < 40; page++) {
    const { data } = await axios.get("https://onesignal.com/api/v1/players", {
      params: { app_id: appId, limit: 300, offset },
      headers: { Authorization: auth() },
      timeout: 20000,
    });
    const batch: Player[] = data.players || [];
    players.push(...batch);
    if (batch.length === 0) break;
    offset += batch.length;
    if (data.total_count && offset >= data.total_count) break;
  }
  return players;
};

const deletePlayer = async (id: string): Promise<boolean> => {
  const appId = AppCreds.onesignal.appId;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await axios.delete(
        `https://onesignal.com/api/v1/players/${id}?app_id=${appId}`,
        { headers: { Authorization: auth() }, timeout: 15000 }
      );
      return true;
    } catch (e: any) {
      const status = e?.response?.status;
      if (status === 404) return true;
      if (status === 429 || status >= 500) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      return false;
    }
  }
  return false;
};

const run = async () => {
  const players = await fetchPlayers();
  const byExternal = new Map<string, Player[]>();
  const deleteIds = new Set<string>();
  const keeperByUser = new Map<string, string>();

  for (const p of players) {
    if (!p.id) continue;
    if (p.external_user_id) {
      const list = byExternal.get(p.external_user_id) || [];
      list.push(p);
      byExternal.set(p.external_user_id, list);
    } else if (p.invalid_identifier) {
      deleteIds.add(p.id);
    }
  }

  let usersWithExtras = 0;
  for (const [userId, list] of byExternal) {
    const valid = list.filter((p) => !p.invalid_identifier);
    const ranked = [...valid].sort(
      (a, b) => (b.last_active || 0) - (a.last_active || 0)
    );
    const keep = ranked[0];
    if (keep) keeperByUser.set(userId, keep.id);
    if (list.length > 1) usersWithExtras++;
    for (const p of list) {
      if (!keep || p.id !== keep.id) deleteIds.add(p.id);
    }
  }

  console.log(
    JSON.stringify({
      players: players.length,
      people: byExternal.size,
      peopleWithExtras: usersWithExtras,
      deleting: deleteIds.size,
      keeping: keeperByUser.size,
    })
  );

  let deleted = 0;
  let failed = 0;
  const ids = [...deleteIds];
  const workers = 6;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        const ok = await deletePlayer(id);
        if (ok) deleted++;
        else failed++;
        if ((deleted + failed) % 250 === 0) {
          console.log(JSON.stringify({ progress: deleted + failed, of: ids.length, deleted, failed }));
        }
      }
    })
  );

  // Firestore: one subscription, one account.
  const users = await db.collection("users").get();
  let cleared = 0;
  let retargeted = 0;
  let sharedCleared = 0;
  const alreadyHandled = new Set<string>();
  const byStored = new Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>();

  for (const doc of users.docs) {
    const stored = doc.data().oneSignalPlayerId;
    if (typeof stored !== "string" || !stored) continue;
    const list = byStored.get(stored) || [];
    list.push(doc);
    byStored.set(stored, list);

    if (deleteIds.has(stored)) {
      alreadyHandled.add(doc.id);
      const keeper = keeperByUser.get(doc.id);
      if (keeper && keeper !== stored && !deleteIds.has(keeper)) {
        await doc.ref.update({
          oneSignalPlayerId: keeper,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        retargeted++;
      } else {
        await doc.ref.update({
          oneSignalPlayerId: admin.firestore.FieldValue.delete(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        cleared++;
      }
    }
  }

  for (const [, docs] of byStored) {
    if (docs.length < 2) continue;
    const ranked = [...docs].sort((a, b) => {
      const au = a.data().updatedAt?.toMillis?.() || 0;
      const bu = b.data().updatedAt?.toMillis?.() || 0;
      return bu - au;
    });
    for (const doc of ranked.slice(1)) {
      if (alreadyHandled.has(doc.id)) continue;
      if (!doc.data().oneSignalPlayerId) continue;
      await doc.ref.update({
        oneSignalPlayerId: admin.firestore.FieldValue.delete(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      sharedCleared++;
    }
  }

  const liveIds = new Set(
    players.filter((p) => p.id && !deleteIds.has(p.id)).map((p) => p.id)
  );
  let orphansCleared = 0;
  for (const doc of users.docs) {
    if (alreadyHandled.has(doc.id)) continue;
    const stored = doc.data().oneSignalPlayerId;
    if (typeof stored !== "string" || !stored || liveIds.has(stored)) continue;
    const keeper = keeperByUser.get(doc.id);
    if (keeper && liveIds.has(keeper)) {
      await doc.ref.update({
        oneSignalPlayerId: keeper,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      retargeted++;
    } else {
      await doc.ref.update({
        oneSignalPlayerId: admin.firestore.FieldValue.delete(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      orphansCleared++;
    }
  }

  console.log(
    JSON.stringify({
      deleted,
      failed,
      cleared,
      retargeted,
      sharedCleared,
      orphansCleared,
    })
  );
  process.exit(0);
};

run().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
