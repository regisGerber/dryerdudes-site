// /api/twilio-voice.js
// Dryer Dudes incoming call greeting.
// No voicemail. No recording.
// Direct callers to the warranty form during the service pause.

function checkWebhookToken(req) {
  const required = process.env.TWILIO_WEBHOOK_TOKEN || "";
  if (!required) return true;

  const url = new URL(req.url || "", "https://example.com");
  return url.searchParams.get("k") === required;
}

module.exports = async function handler(req, res) {
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).send("Method Not Allowed");
  }

  if (!checkWebhookToken(req)) {
    return res.status(403).send("Forbidden");
  }

  // About 2 rings. Ring timing varies by carrier, so adjust 6–10 seconds if needed.
  const ringDelaySeconds = 8;

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="${ringDelaySeconds}"/>
  <Say>Thanks for calling Dryer Dudes. We are temporarily taking warranty requests only. If the same issue has returned, please visit dryer dudes dot com with your job number and the email you used to book. Thank you.</Say>
  <Hangup/>
</Response>`;

  res.setHeader("Content-Type", "text/xml");
  return res.status(200).send(twiml);
};
