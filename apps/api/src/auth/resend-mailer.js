const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function createResendMailer({ apiKey, from, fetchImpl = fetch }) {
  if (typeof apiKey !== "string" || !apiKey.startsWith("re_")) {
    throw new Error("RESEND_API_KEY is not configured");
  }
  if (typeof from !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new Error("EMAIL_FROM must be a verified sender email address");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");

  return Object.freeze({
    async sendVerification({ to, otp, language = "en" }) {
      if (typeof to !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        throw new TypeError("A valid recipient email is required");
      }
      const { renderVerificationEmail } = await import("./email-template.js");
      const email = renderVerificationEmail({ otp, language });
      let response;
      try {
        response = await fetchImpl(RESEND_ENDPOINT, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json"
          },
          body: JSON.stringify({ from, to: [to], subject: email.subject, html: email.html, text: email.text }),
          signal: AbortSignal.timeout(10_000)
        });
      } catch {
        throw new Error("Email provider request failed");
      }
      if (!response.ok) {
        throw new Error(`Email provider rejected the request (HTTP ${response.status})`);
      }
      let payload;
      try { payload = await response.json(); } catch { throw new Error("Email provider returned an invalid response"); }
      if (typeof payload?.id !== "string" || !payload.id) {
        throw new Error("Email provider did not confirm message acceptance");
      }
      return { accepted: true, messageId: payload.id };
    }
  });
}
