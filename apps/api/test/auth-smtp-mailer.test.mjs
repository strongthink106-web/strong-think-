import test from "node:test";
import assert from "node:assert/strict";
import { createSmtpMailer } from "../src/auth/smtp-mailer.js";

test("SMTP mailer sends bilingual verification email using TLS and app-password auth", async () => {
  let options;
  let message;
  const mailer = createSmtpMailer({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    user: "sender@gmail.com",
    appPassword: "gmail-app-password",
    from: "sender@gmail.com",
    createTransport(value) {
      options = value;
      return { async sendMail(value) { message = value; return { accepted: [value.to] }; } };
    }
  });
  const result = await mailer.sendVerification({ to: "customer@example.com", otp: "123456", language: "bn" });
  assert.deepEqual(result, { accepted: true });
  assert.equal(options.host, "smtp.gmail.com");
  assert.equal(options.port, 465);
  assert.equal(options.secure, true);
  assert.deepEqual(options.auth, { user: "sender@gmail.com", pass: "gmail-app-password" });
  assert.equal(message.to, "customer@example.com");
  assert.match(message.subject, /অ্যাকাউন্ট যাচাই/);
  assert.match(message.text, /123456/);
});

test("SMTP mailer lazily creates one transport and reuses it", async () => {
  let count = 0;
  const mailer = createSmtpMailer({
    host: "smtp.gmail.com", user: "sender@gmail.com", appPassword: "app-password",
    from: "sender@gmail.com",
    createTransport() {
      count += 1;
      return { async sendMail(message) { return { accepted: [message.to] }; } };
    }
  });
  await mailer.sendVerification({ to: "a@example.com", otp: "111111" });
  await mailer.sendVerification({ to: "b@example.com", otp: "222222" });
  assert.equal(count, 1);
});

test("SMTP mailer rejects insecure transport and invalid recipients", async () => {
  assert.throws(() => createSmtpMailer({
    host: "smtp.gmail.com", user: "sender@gmail.com", appPassword: "x", from: "sender@gmail.com", secure: false
  }), /must use TLS/);
  const mailer = createSmtpMailer({
    host: "smtp.gmail.com", user: "sender@gmail.com", appPassword: "x", from: "sender@gmail.com",
    createTransport: () => ({ async sendMail() { return { accepted: [] }; } })
  });
  await assert.rejects(mailer.sendVerification({ to: "bad-address", otp: "123456" }), /valid recipient/);
});

test("SMTP provider errors are redacted from callers", async () => {
  const mailer = createSmtpMailer({
    host: "smtp.gmail.com", user: "sender@gmail.com", appPassword: "secret-app-password", from: "sender@gmail.com",
    createTransport: () => ({ async sendMail() { throw new Error("auth secret secret-app-password"); } })
  });
  await assert.rejects(
    mailer.sendVerification({ to: "customer@example.com", otp: "123456" }),
    (error) => error.message === "SMTP email delivery failed" && !error.message.includes("secret-app-password")
  );
});


test("SMTP mailer fails closed when the provider does not accept the recipient", async () => {
  const mailer = createSmtpMailer({
    host: "smtp.gmail.com",
    user: "sender@gmail.com",
    appPassword: "app-password",
    from: "sender@gmail.com",
    createTransport: () => ({ async sendMail() { return { accepted: [], rejected: [] }; } })
  });
  await assert.rejects(
    mailer.sendVerification({ to: "customer@example.com", otp: "123456" }),
    (error) => error.message === "SMTP email delivery failed"
  );
});
