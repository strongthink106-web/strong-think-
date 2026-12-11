import test from "node:test";
import assert from "node:assert/strict";
import { renderVerificationEmail } from "../src/auth/email-template.js";

test("English verification email contains OTP safety guidance", () => {
  const email = renderVerificationEmail({ otp: "012345", language: "en" });
  assert.match(email.subject, /Verify your Strong Think account/);
  assert.match(email.text, /012345/);
  assert.match(email.text, /within 10 minutes/);
  assert.match(email.text, /Never share this OTP/);
  assert.match(email.text, /will never ask for your Gmail password/);
});

test("Bangla verification email contains OTP safety guidance", () => {
  const email = renderVerificationEmail({ otp: "654321", language: "bn" });
  assert.match(email.subject, /অ্যাকাউন্ট যাচাই/);
  assert.match(email.text, /654321/);
  assert.match(email.text, /১০ মিনিট/);
  assert.match(email.text, /কাউকে OTP শেয়ার করবেন না/);
  assert.match(email.text, /Gmail Password চাইবে না/);
});

test("verification email rejects malformed OTPs", () => {
  assert.throws(() => renderVerificationEmail({ otp: "12345" }), /six-digit/);
});
