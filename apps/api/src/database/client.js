import { MongoClient } from "mongodb";

export function createDatabase({ uri, databaseName, log, mongoClientFactory = (connectionString, options) => new MongoClient(connectionString, options) }) {
  let client;
  let database;
  let connected = false;
  let schemaReady = false;

  async function connect() {
    if (!uri) throw new Error("MONGODB_URI is not configured");
    if (connected) return database;

    client ??= mongoClientFactory(uri, {
      appName: "strong-think-mastermind-api",
      maxPoolSize: 20,
      minPoolSize: 0,
      maxIdleTimeMS: 60_000,
      connectTimeoutMS: 10_000,
      serverSelectionTimeoutMS: 5_000
    });

    await client.connect();
    database = client.db(databaseName);
    await database.command({ ping: 1 });
    connected = true;
    log.info("MongoDB connection established", { database: databaseName });
    return database;
  }

  function markSchemaReady() {
    if (!connected) throw new Error("Cannot mark MongoDB schema ready before connecting");
    schemaReady = true;
  }

  async function readiness() {
    if (!client || !connected || !schemaReady) return { database: "unavailable" };
    try {
      await database.command({ ping: 1, maxTimeMS: 2_000 });
      return { database: "ok" };
    } catch {
      // A transient ping failure must not permanently clear the established
      // client/schema state; the MongoDB driver can reconnect on the next ping.
      return { database: "unavailable" };
    }
  }

  async function close() {
    connected = false;
    schemaReady = false;
    database = undefined;
    if (client) await client.close();
    client = undefined;
  }

  return Object.freeze({ connect, readiness, close, getDb: () => database, markSchemaReady });
}
