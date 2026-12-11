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

  if (targets.length > 100) throw new Error("Refusing to clean more than 100 disposable test databases in one run");
  let collectionsRemoved = 0;
  for (const databaseName of targets) {
    const db = client.db(databaseName);
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) {
      await db.collection(name).drop().catch((error) => {
        if (error?.codeName !== "NamespaceNotFound" && error?.code !== 26) throw error;
      });
      collectionsRemoved += 1;
    }
    console.log("Cleared abandoned disposable test database:", databaseName, "collections:", collections.length);
  }
  console.log(JSON.stringify({ cleanup: "passed", databasesScanned: targets.length, collectionsRemoved }));
} finally {
  await client.close().catch(() => {});
}
