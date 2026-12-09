import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../apps/web/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../apps/web/styles.css", import.meta.url), "utf8");
const js = await readFile(new URL("../apps/web/app.js", import.meta.url), "utf8");

const themeCount = (html.match(/class="theme-card"/g) ?? []).length;
assert.equal(themeCount, 10, "The marketing showcase must contain exactly ten theme cards");
assert.ok(html.includes('id="themes"'), "Theme showcase section is required");
assert.ok(html.includes('id="pricing"'), "Pricing section is required");
assert.ok(html.includes('id="faq"'), "FAQ section is required");
assert.ok(html.includes('id="how-it-works"'), "How-it-works section is required");
assert.ok(html.includes('id="theme-dialog"'), "Accessible theme preview dialog is required");
assert.ok(css.includes("@media (max-width: 700px)"), "Mobile layout breakpoint is required");
assert.ok(css.includes("prefers-reduced-motion"), "Reduced-motion support is required");
assert.ok(js.includes("data-preview"), "Theme preview interactions are required");

console.log("Strong Think marketing website checks passed.");
