import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../apps/web/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../apps/web/styles.css", import.meta.url), "utf8");
const js = await readFile(new URL("../apps/web/app.js", import.meta.url), "utf8");
const previewHtml = await readFile(new URL("../apps/web/store-preview.html", import.meta.url), "utf8");
const previewJs = await readFile(new URL("../apps/web/store-preview.js", import.meta.url), "utf8");
const previewCss = await readFile(new URL("../apps/web/store-preview.css", import.meta.url), "utf8");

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

assert.ok(previewHtml.includes('id="products"'), "Interactive storefront product grid is required");
assert.ok(previewHtml.includes('id="checkout-form"'), "Demo checkout is required");
assert.ok(previewJs.includes("renderCart") && previewJs.includes("render"), "Storefront interactions are required");
assert.ok(previewCss.includes("@media(max-width:520px)"), "Storefront mobile layout is required");
assert.ok(js.includes("store-preview.html?theme="), "Theme cards must link to interactive demos");
console.log("Strong Think marketing and interactive storefront preview checks passed.");
