import test from "node:test";
import assert from "node:assert/strict";
import { createResendMailer } from "../src/auth/resend-mailer.js";

test("Resend adapter sends bilingual verification email through the API", async () => {
  let request;
  const mailer = createResendMailer({
    apiKey: "re_test_api_key",
    from: "verify@example.test",
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return { ok: true, status: 200, json: async () => ({ id: "email-message-123" }) };
    }
  });
  const result = await mailer.sendVerification({ to: "customer@example.test", otp: "012345", language: "bn" });
  assert.deepEqual(result, { accepted: true, messageId: "email-message-123" });
  assert.equal(request.url, "https://api.resend.com/emails");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers.authorization, "Bearer re_test_api_key");
  assert.deepEqual(request.body.to, ["customer@example.test"]);
  assert.match(request.body.subject, /অ্যাকাউন্ট যাচাই/);
  assert.match(request.body.text, /012345/);
});

test("Resend adapter rejects missing credentials and malformed OTPs", async () => {
  assert.throws(() => createResendMailer({ apiKey: "", from: "verify@example.test" }), /RESEND_API_KEY/);
  assert.throws(() => createResendMailer({ apiKey: "re_test", from: "not-an-email" }), /EMAIL_FROM/);
  const mailer = createResendMailer({
    apiKey: "re_test",
    from: "verify@example.test",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: "email-message-456" }) })
  });
  await assert.rejects(mailer.sendVerification({ to: "customer@example.test", otp: "123" }), /six-digit/);
});

test("Resend provider errors are surfaced without leaking response body", async () => {
  const mailer = createResendMailer({
    apiKey: "re_test",
    from: "verify@example.test",
    fetchImpl: async () => ({ ok: false, status: 403, text: async () => "private provider details" })
  });
  await assert.rejects(
    mailer.sendVerification({ to: "customer@example.test", otp: "123456" }),
    (error) => error.message.includes("HTTP 403") && !error.message.includes("private")
  );
});


test("Resend adapter rejects a success HTTP status without a message id", async () => {
  const mailer = createResendMailer({
    apiKey: "re_test",
    from: "verify@example.test",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) })
  });
  await assert.rejects(
    mailer.sendVerification({ to: "customer@example.test", otp: "123456" }),
    /did not confirm message acceptance/
  );
});
