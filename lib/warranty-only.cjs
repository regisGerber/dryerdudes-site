const phoneReply = "Dryer Dudes is taking warranty requests only. For help with a previous repair, visit https://www.dryerdudes.com/ with your job number. Reply STOP to opt out.";

// Both possible UTC noon slots are scheduled. Skip the other before any I/O.
const pacificHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23"
});
function isPacificNoon(now = Date.now()) {
  return pacificHour.format(now) === "12";
}

module.exports = { phoneReply, isPacificNoon };
