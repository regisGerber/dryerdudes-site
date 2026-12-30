const { timingSafeEqual } = require("node:crypto");
const { isPacificNoon } = require("../lib/warranty-only.cjs");
const warrantySms = require("../lib/warranty-sms.cjs");

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(String(req.headers?.authorization || ""));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }
  if (!authorized(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  try {
    if (req.method === "GET") {
      if (!isPacificNoon()) {
        return res.status(200).json({ ok: true, skipped: "outside_pacific_noon" });
      }
      const result = await warrantySms.processWarrantyAlerts();
      return res.status(200).json({ ok: true, result });
    }

    // Maintenance checks always use the configured owner number. No caller can
    // choose an SMS recipient or supply message text through this endpoint.
    if (req.body?.action === "test") {
      const message = await warrantySms.sendTestAlert();
      return res.status(200).json({ ok: true, message });
    }
    if (req.body?.action === "test-status" && /^(SM|MM)[a-f0-9]{32}$/i.test(req.body?.sid || "")) {
      const message = await warrantySms.getDeliveryStatus(req.body.sid);
      return res.status(200).json({ ok: true, message });
    }
    return res.status(400).json({ ok: false, error: "Invalid action" });
  } catch {
    console.error("Warranty SMS worker failed; inspect warranty_sms_alerts delivery state.");
    return res.status(500).json({ ok: false, error: "Warranty alert processing failed" });
  }
};
