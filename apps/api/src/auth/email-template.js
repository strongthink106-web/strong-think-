export function renderVerificationEmail({ otp, language = "en" }) {
  if (!/^\d{6}$/.test(String(otp))) throw new TypeError("OTP must be a six-digit code");
  if (language === "bn") {
    return {
      subject: "Strong Think অ্যাকাউন্ট যাচাই করুন",
      text: [
        "আপনার Strong Think অ্যাকাউন্ট যাচাই করার কোড:",
        otp,
        "এই কোডটি ১০ মিনিটের মধ্যে ব্যবহার করুন।",
        "এই OTP শুধুমাত্র Strong Think Account Verification-এর জন্য।",
        "কাউকে OTP শেয়ার করবেন না। Strong Think কখনো আপনার Gmail Password চাইবে না।",
        "আপনি অনুরোধ না করলে এই ইমেইল উপেক্ষা করুন।"
      ].join("\n"),
      html: "<!doctype html><html lang=\"bn\"><meta charset=\"utf-8\"><body><main><h1>Strong Think অ্যাকাউন্ট যাচাই</h1><p>আপনার যাচাইকরণ কোড:</p><p style=\"font-size:32px;font-weight:700;letter-spacing:8px\">" + otp + "</p><p>কোডটি ১০ মিনিটের মধ্যে ব্যবহার করুন।</p><p>এই OTP শুধুমাত্র Strong Think Account Verification-এর জন্য। কাউকে OTP শেয়ার করবেন না। Strong Think কখনো আপনার Gmail Password চাইবে না।</p><p>আপনি অনুরোধ না করলে এই ইমেইল উপেক্ষা করুন।</p></main></body></html>"
    };
  }
  return {
    subject: "Verify your Strong Think account",
    text: [
      "Your Strong Think account verification code:",
      otp,
      "Use this code within 10 minutes.",
      "This OTP is only for Strong Think Account Verification.",
      "Never share this OTP. Strong Think will never ask for your Gmail password.",
      "If you did not request this code, ignore this email."
    ].join("\n"),
    html: "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><body><main><h1>Verify your Strong Think account</h1><p>Your verification code:</p><p style=\"font-size:32px;font-weight:700;letter-spacing:8px\">" + otp + "</p><p>Use this code within 10 minutes.</p><p>This OTP is only for Strong Think Account Verification. Never share this OTP. Strong Think will never ask for your Gmail password.</p><p>If you did not request this code, ignore this email.</p></main></body></html>"
  };
}
