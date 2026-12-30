// Matched before the booking handlers, including on old links and cached forms.
module.exports = function servicePaused(req, res) {
  const message = "New appointments are paused. For warranty help, visit https://www.dryerdudes.com/";
  res.setHeader("Cache-Control", "no-store");
  return res.status(403).json({ ok: false, code: "warranty_only", error: message, message });
};
