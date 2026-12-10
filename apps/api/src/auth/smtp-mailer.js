export function createSmtpMailer({
  host,
  port = 465,
  secure = true,
  user,
  appPassword,
  from,
  createTransport
}) {
  if (!host || !user || !appPassword) throw new Error("SMTP credentials are not configured");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT is invalid");
  if (secure !== true) throw new Error("SMTP transport must use TLS");
  if (typeof from !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new Error("EMAIL_FROM must be a valid sender address");
  }

  let transportPromise;
  async function getTransport() {
    if (!transportPromise) {
      transportPromise = (async () => {
        const factory = createTransport ?? (await import("nodemailer")).default.createTransport;
        return factory({
          host,
          port,
          secure: true,
          auth: { user, pass: appPassword },
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 15_000,
          pool: false,
          disableFileAccess: true,
          disableUrlAccess: true
        });
      })();
    }
    return transportPromise;
  }

  return Object.freeze({
    async sendVerification({ to, otp, language = "en" }) {
      if (typeof to !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        throw new TypeError("A valid recipient email is required");
      }
      const { renderVerificationEmail } = await import("./email-template.js");
      const email = renderVerificationEmail({ otp, language });
      try {
        const transport = await getTransport();
        const result = await transport.sendMail({
          from,
          to,
          subject: email.subject,
          text: email.text,
          html: email.html
        });
        const acceptedRecipients = Array.isArray(result?.accepted) ? result.accepted : [];
        const rejectedRecipients = Array.isArray(result?.rejected) ? result.rejected : [];
        const accepted = acceptedRecipients.some((recipient) => String(recipient).toLowerCase() === to.toLowerCase());
        const rejected = rejectedRecipients.some((recipient) => String(recipient).toLowerCase() === to.toLowerCase());
        if (!accepted || rejected) throw new Error("Recipient was not accepted by the SMTP server");
        return { accepted: true };
      } catch {
        throw new Error("SMTP email delivery failed");
      }
    }
  });
}
