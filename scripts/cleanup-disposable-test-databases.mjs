import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("MONGODB_TEST_URI is required for disposable database cleanup");

const disposableDatabasePatterns = [
  /^st_[a-f0-9]{32}$/,
  /^stci_[a-f0-9]{32}$/,
  /^p9_[a-f0-9]{32}$/,
  /^p9src_[a-f0-9]{20}$/,
  /^phase9_restore_[a-f0-9]{20}$/
];

const client = new MongoClient(uri, {
  appName: "strong-think-disposable-atlas-cleanup",
  serverSelectionTimeoutMS: 10_000
});

try {
  await client.connect();
  const { databases = [] } = await client.db("admin").admin().listDatabases({ nameOnly: true });
  const targets = databases
    .map((database) => database.name)
    .filter((name) => disposableDatabasePatterns.some((pattern) => pattern.test(name)))
    .sort();

  for (const databaseName of targets) {
    await client.db(databaseName).dropDatabase();
    console.log("Removed abandoned disposable test database:", databaseName);
  }
  console.log(JSON.stringify({ cleanup: "passed", databasesRemoved: targets.length }));
} finally {
  await client.close().catch(() => {});
}
