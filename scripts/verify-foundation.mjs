import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const gitignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
const envExample = await readFile(new URL("../.env.example", import.meta.url), "utf8");

assert.equal(packageJson.private, true, "The root package must remain private");
assert.equal(packageJson.engines.node, ">=26 <27", "The project must target Node.js 26 LTS");
assert.ok(packageJson.scripts.test, "A test script must be configured");
assert.ok(gitignore.split(/\r?\n/).includes(".env"), "The .env file must be ignored by Git");
assert.ok(gitignore.split(/\r?\n/).includes("!.env.example"), ".env.example must remain shareable");
assert.ok(envExample.includes("MONGODB_URI="), "The environment template must document the future database variable");
assert.ok(!/mongodb\+srv:\/\/[^\s]+/.test(envExample), "The example environment must not contain a real database URI");

console.log("Foundation configuration checks passed.");
