/**
 * Copy every Firestore collection into MongoDB.
 *
 * Reads from Firestore, writes to Mongo, and changes nothing in Firestore — so
 * it can be run as many times as needed, and the old database stays intact as
 * the fallback until the new one has been trusted in production for a while.
 *
 * Three conversions matter:
 *
 *   Timestamp  → Date       so date filters and sorts keep working
 *   GeoPoint   → {lat, lon} the shape the rest of this codebase already uses
 *   doc.id     → _id        Mongo's primary key, kept as the same string so
 *                           every id stored in another document still resolves
 *
 * Document ids are preserved deliberately. Bookings reference riders by id,
 * wallet rows reference bookings by id, and settlements reference orders by id;
 * letting Mongo mint new ObjectIds would break every one of those references
 * silently.
 *
 *   npx tsx scripts/migrate-firestore-to-mongo.ts            # dry run
 *   npx tsx scripts/migrate-firestore-to-mongo.ts --apply    # write
 *   npx tsx scripts/migrate-firestore-to-mongo.ts --apply --only bookings,users
 */

import "../src/config/env";
import * as admin from "firebase-admin";
import { MongoClient, Db } from "mongodb";

const APPLY = process.argv.includes("--apply");
const onlyArg = process.argv.indexOf("--only");
const ONLY = onlyArg > -1 ? process.argv[onlyArg + 1].split(",").map((s) => s.trim()) : null;

/** Firestore types have no meaning in Mongo; everything else passes through. */
const convert = (value: any): any => {
  if (value === null || value === undefined) return value;

  // Timestamp → Date. Checked by shape rather than instanceof: documents read
  // through different admin-sdk versions do not always share a prototype.
  if (typeof value?.toDate === "function") return value.toDate();

  if (value instanceof admin.firestore.GeoPoint) {
    return { lat: value.latitude, lon: value.longitude };
  }
  if (value?._latitude !== undefined && value?._longitude !== undefined) {
    return { lat: value._latitude, lon: value._longitude };
  }

  // A reference is only ever used here to point at another document; the path
  // is what survives a move between databases.
  if (value?.path && typeof value?.id === "string" && value?.firestore) {
    return value.id;
  }

  if (Array.isArray(value)) return value.map(convert);

  if (typeof value === "object" && value.constructor === Object) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = convert(v);
    return out;
  }

  return value;
};

type Stat = { collection: string; docs: number; subcollections: number };

const migrateCollection = async (
  fsRef: admin.firestore.CollectionReference | admin.firestore.Query,
  mongo: Db,
  name: string,
  stats: Stat[],
  parentPath = ""
): Promise<void> => {
  const collection = fsRef as admin.firestore.CollectionReference;
  const snap = await collection.get();
  const full = parentPath ? `${parentPath}.${name}` : name;

  const docs = snap.docs.map((d) => ({ _id: d.id as any, ...convert(d.data()) }));

  if (APPLY) {
    const col = mongo.collection(full);
    // Replace rather than insert, so a re-run updates instead of colliding on
    // ids that are already there.
    const ops = docs.map((doc) => ({
      replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true },
    }));
    // Chunked: one bulk op per 500 keeps each request well under Mongo's 16 MB
    // command limit even with large booking documents.
    for (let i = 0; i < ops.length; i += 500) {
      await col.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    }
  }

  // Subcollections.
  //
  // listDocuments(), not the snapshot. A Firestore document can exist purely as
  // the parent of a subcollection, holding no fields of its own — get() does not
  // return it, so riderEarnings looks empty while every rider's transactions sit
  // underneath it. Walking the snapshot would have silently dropped the whole
  // earnings ledger.
  const refs = await collection.listDocuments();

  // Twenty at a time. One listCollections() round trip per document is 495 of
  // them on `users` alone, and sequentially that is several minutes of waiting
  // to be told there is nothing there.
  const withSubs: { ref: admin.firestore.DocumentReference; subs: admin.firestore.CollectionReference[] }[] = [];
  for (let i = 0; i < refs.length; i += 20) {
    const chunk = refs.slice(i, i + 20);
    const found = await Promise.all(
      chunk.map(async (ref) => ({ ref, subs: await ref.listCollections() }))
    );
    found.forEach((f) => {
      if (f.subs.length) withSubs.push(f);
    });
  }

  let subCount = 0;
  for (const { ref: doc, subs } of withSubs) {
    for (const sub of subs) {
      subCount++;
      // Flattened to "<parent>_<id>_<sub>" would be unqueryable; instead the
      // owner id is carried on the row and everything lands in one collection,
      // which is how the rest of this codebase already queries it.
      const subSnap = await sub.get();
      if (subSnap.empty) continue;
      // The owner id is carried onto every row, because a subcollection flattens
      // into one Mongo collection and would otherwise lose which rider or
      // booking it belonged to. riderEarnings/{riderId}/transactions already
      // stores riderId on each row, so this is a no-op there — but it is not
      // true of every subcollection, and losing the owner is unrecoverable.
      const ownerField = `${name.replace(/s$/, "")}Id`;
      const subDocs = subSnap.docs.map((s) => ({
        _id: s.id as any,
        [ownerField]: doc.id,
        ...convert(s.data()),
      }));
      if (APPLY) {
        const col = mongo.collection(sub.id);
        await col.bulkWrite(
          subDocs.map((d) => ({
            replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
          })),
          { ordered: false }
        );
      }
      stats.push({ collection: `${full}/${sub.id}`, docs: subDocs.length, subcollections: 0 });
    }
  }

  stats.push({ collection: full, docs: docs.length, subcollections: subCount });
};

const main = async () => {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not set in backend/.env");
    process.exit(1);
  }

  const { db: firestore } = await import("../src/config/firebase");

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  const dbName =
    uri.match(/mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/)?.[1] || "parcelwalah";
  const mongo = client.db(dbName);
  await mongo.command({ ping: 1 });
  console.log(`Mongo: connected to "${dbName}"`);
  console.log(APPLY ? "mode: APPLY (writing)\n" : "mode: dry run (nothing written)\n");

  const collections = await firestore.listCollections();
  const stats: Stat[] = [];

  for (const col of collections) {
    if (ONLY && !ONLY.includes(col.id)) continue;
    process.stdout.write(`  ${col.id} … `);
    await migrateCollection(col, mongo, col.id, stats);
    const s = stats.filter((x) => x.collection === col.id)[0];
    console.log(`${s?.docs ?? 0} docs`);
  }

  console.log("\n────────────────────────────────────────");
  let total = 0;
  stats
    .sort((a, b) => b.docs - a.docs)
    .forEach((s) => {
      total += s.docs;
      console.log(`${String(s.docs).padStart(7)}  ${s.collection}`);
    });
  console.log(`${String(total).padStart(7)}  TOTAL`);

  if (APPLY) {
    console.log("\nverifying counts in Mongo:");
    let mismatch = 0;

    // A subcollection is reported once per parent document, so riderEarnings
    // appears once per rider. They all land in one Mongo collection, so the
    // expected count has to be the sum across parents — comparing against a
    // single rider's slice would pass on almost any number.
    const expected = new Map<string, number>();
    stats.forEach((st) => {
      const target = st.collection.includes("/")
        ? st.collection.split("/").pop()!
        : st.collection;
      expected.set(target, (expected.get(target) ?? 0) + st.docs);
    });

    for (const [name, want] of [...expected.entries()].sort()) {
      const n = await mongo.collection(name).countDocuments();
      // Exact, not "at least". A run that copied fewer documents than it read
      // is the failure this check exists to catch, and >= calls that a success
      // every time.
      const ok = n === want;
      if (!ok) mismatch++;
      console.log(
        `  ${ok ? "✓" : "✗"} ${name}: ${n} in Mongo, ${want} expected`
      );
    }
    console.log(
      mismatch === 0
        ? "\nevery collection copied"
        : `\n${mismatch} collection(s) short — re-run before switching over`
    );
  } else {
    console.log("\nnothing was written. Re-run with --apply to copy.");
  }

  await client.close();
  process.exit(0);
};

main().catch((e) => {
  console.error("\nmigration failed:", e);
  process.exit(1);
});
