import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const js = await readFile(new URL("../app.js", import.meta.url), "utf8");

test("marketing page includes all ten planned store theme concepts", () => {
  const themeCards = html.match(/class="theme-card"/g) ?? [];
  assert.equal(themeCards.length, 10);

  for (const theme of [
    "Fashion", "Cosmetics", "Electronics", "Restaurant", "Grocery",
    "Jewellery", "Footwear", "Home &amp; Decor", "Perfume", "General Store"
  ]) {
    assert.ok(html.includes(theme), `Missing theme concept: ${theme}`);
  }
});

test("main navigation and marketing sections have valid anchor targets", () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const duplicates = [...html.matchAll(/\bid="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((id, index, all) => all.indexOf(id) !== index);

  assert.deepEqual(duplicates, [], "HTML IDs must be unique");

  const hashLinks = [...html.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
  for (const target of hashLinks) {
    assert.ok(ids.has(target), `Anchor target #${target} does not exist`);
  }
});

test("theme showcase provides accessible filters and preview controls", () => {
  assert.match(html, /aria-label="Filter store themes"/);
  assert.match(html, /aria-pressed="true"/);
  assert.equal((html.match(/data-preview="/g) ?? []).length, 10);
  assert.match(html, /<dialog[^>]*id="theme-dialog"/);
  assert.match(js, /setAttribute\("aria-pressed"/);
  assert.match(js, /showModal\(\)/);
});

test("responsive and reduced-motion styles are present", () => {
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:focus-visible/);
});

test("page loads local assets and does not claim registration is already live", () => {
  assert.match(html, /href="\.\/styles\.css"/);
  assert.match(html, /src="\.\/app\.js"/);
  assert.match(html, /CLIENT REGISTRATION IS COMING IN A FUTURE RELEASE/);
});
