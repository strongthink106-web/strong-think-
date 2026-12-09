import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
const html=await readFile(new URL("../store-preview.html",import.meta.url),"utf8");
const css=await readFile(new URL("../store-preview.css",import.meta.url),"utf8");
const js=await readFile(new URL("../store-preview.js",import.meta.url),"utf8");
test("interactive demo clearly prevents real orders and payments",()=>{assert.match(html,/INTERACTIVE DEMO/);assert.match(html,/No real orders or payments/);assert.match(html,/will not save personal details or create a real order/);assert.doesNotMatch(html,/stripe|bkash|nagad/i)});
test("all ten planned categories have their own store configuration and theme",()=>{for(const k of ["fashion","cosmetics","electronics","restaurant","grocery","jewellery","footwear","home","perfume","general"]){assert.ok(js.includes(k+":{"),"Missing data for "+k);assert.ok(css.includes("data-theme="+k),"Missing visual theme "+k)}});
test("product discovery, filtering, sorting, cart and demo checkout are wired",()=>{for(const s of ["renderCart","add(i)","detail(i)","checkout-form","data-cat","data-qty","data-remove"])assert.ok(js.includes(s),"Missing interaction "+s);assert.match(html,/id="products"/);assert.match(html,/id="cart"/)});
test("preview supports mobile layouts and reduced motion",()=>{assert.match(css,/@media\(max-width:800px\)/);assert.match(css,/@media\(max-width:520px\)/);assert.match(css,/@media\(prefers-reduced-motion:reduce\)/)});


test("demo checkout cannot submit personal details to the network",()=>{
  assert.match(html,/<dialog id="checkout-modal"/);
  assert.match(html,/<form id="checkout-form" method="dialog">/);
  assert.match(html,/No order is submitted and no payment is collected/);
  assert.match(js,/\$\("#checkout-modal"\)\.showModal\(\)/);
  assert.doesNotMatch(js,/\bfetch\s*\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage/);
});

test("product and checkout overlays use native dialogs",()=>{
  assert.match(html,/<dialog id="product-modal"/);
  assert.match(html,/<dialog id="checkout-modal"/);
  assert.match(js,/modal\.addEventListener\("close"/);
});
