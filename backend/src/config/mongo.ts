/**
 * MongoDB connection.
 *
 * One client for the whole process. The driver keeps its own pool, so opening a
 * client per request would build a second pool on top of the one that already
 * exists and exhaust the cluster's connection limit under load — the usual way
 * an Atlas shared tier falls over.
 *
 * Connected lazily and awaited through a single promise, so the first few
 * requests after boot queue behind one connect rather than racing to start
 * several.
 */

import { MongoClient, Db } from "mongodb";

const uri = process.env.MONGODB_URI || "";

/**
 * The database name.
 *
 * Taken from the URI when it carries one. A connection string that ends at the
 * host — which is what Atlas hands you when you copy it from the UI — has no
 * database in it, and the driver then defaults to `test`. Naming it here means
 * a pasted URI cannot quietly put production data somewhere nobody looks.
 */
const DEFAULT_DB = "parcelwalah";

let client: MongoClient | null = null;
let connecting: Promise<Db> | null = null;
let database: Db | null = null;

const dbNameFromUri = (u: string): string | null => {
  // mongodb+srv://user:pass@host/<name>?opts  — the path segment, if any.
  const m = u.match(/mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/);
  const name = m?.[1]?.trim();
  return name ? decodeURIComponent(name) : null;
};

export const connectMongo = async (): Promise<Db> => {
  if (database) return database;
  if (connecting) return connecting;

  if (!uri) {
    throw new Error(
      "MONGODB_URI is not set. The backend cannot start without a database."
    );
  }

  connecting = (async () => {
    client = new MongoClient(uri, {
      // Fail fast and loudly at boot rather than hanging a request for 30s.
      serverSelectionTimeoutMS: 15_000,
      // Atlas shared tiers cap connections; this leaves headroom for the
      // migration script and a second instance during a deploy.
      maxPoolSize: 20,
      minPoolSize: 2,
      retryWrites: true,
    });

    await client.connect();
    const name = dbNameFromUri(uri) || DEFAULT_DB;
    database = client.db(name);

    // Proves the credentials work now, at boot, instead of on the first write.
    await database.command({ ping: 1 });
    console.log(`[Mongo] ✅ connected — database "${name}"`);

    return database;
  })();

  try {
    return await connecting;
  } catch (e) {
    // Let the next caller try again rather than caching a failed promise.
    connecting = null;
    client = null;
    database = null;
    throw e;
  }
};

/**
 * The database, for code that runs after boot.
 *
 * Throws rather than returning null: every caller here needs a database, and a
 * null that silently flows into a query surfaces as a confusing error three
 * frames away from the cause.
 */
export const getDb = (): Db => {
  if (!database) {
    throw new Error("MongoDB is not connected yet — call connectMongo() first.");
  }
  return database;
};

/** The client, for sessions and transactions. */
export const getClient = (): MongoClient => {
  if (!client) {
    throw new Error("MongoDB is not connected yet — call connectMongo() first.");
  }
  return client;
};

export const closeMongo = async (): Promise<void> => {
  await client?.close();
  client = null;
  database = null;
  connecting = null;
};
