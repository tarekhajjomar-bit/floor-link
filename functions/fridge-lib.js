// Fridge temperature rounds (Jan 2027) — pure logic, no Firebase, so it can be unit-tested.
const TZ = "Asia/Beirut";
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function parts(d) {
  const p = {}; fmt.formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return { ymd: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const slotMin = (s) => { const a = String(s).split(":"); return Number(a[0]) * 60 + Number(a[1]); };
const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const REMIND_AT = [0, 15, 30, 45];   // minutes after a round opens (the job runs every 5 minutes)
const TICK = 5;

/**
 * Decides what to send right now. Returns [{key, to:"supervisor"|"manager", userId?, title, body}].
 *  fridges: [{id,name,company,active}], temps: [{fridgeId, at:Date}] (today's), supervisors: [{id,company}]
 *  key makes each message once-only (the caller stores it as a marker).
 */
function fridgeTick({ now, cfg, fridges, temps, supervisors }) {
  const slots = ((cfg && cfg.slots) || []).filter((s) => /^\d\d:\d\d$/.test(s)).sort();
  const win = (cfg && cfg.windowMin) > 0 ? cfg.windowMin : 60;
  if (!slots.length) return [];
  const np = parts(now), out = [];
  const active = (fridges || []).filter((f) => f.active !== false);
  for (const s of slots) {
    const start = slotMin(s), m0 = np.min - start;
    if (m0 < 0 || m0 >= win + TICK) continue;
    // fridges that still have no reading inside this round's window
    const done = new Set((temps || []).filter((t) => { const p = parts(t.at); return p.ymd === np.ymd && p.min >= start && p.min <= start + win; }).map((t) => t.fridgeId));
    const missing = active.filter((f) => !done.has(f.id));
    if (!missing.length) continue;
    const k = REMIND_AT.find((r) => m0 >= r && m0 < r + TICK);
    if (k !== undefined) {
      const who = cfg && cfg.assign && typeof cfg.assign[s] === "string" ? cfg.assign[s] : "";
      for (const u of (supervisors || []).filter((x) => !who || x.id === who)) {
        const mine = missing.filter((f) => !f.company || !u.company || f.company === u.company);
        if (!mine.length) continue;
        out.push({
          key: `${np.ymd}_${s}_r${k}_${u.id}`, to: "supervisor", userId: u.id,
          title: k === 0 ? "🌡️ حان وقت حرارات البرادات" : "🔴 تذكير: حرارات البرادات لسا ناقصة",
          body: `جولة ${s} — ناقص: ${mine.map((f) => f.name).slice(0, 6).join("، ")} — مفتوحة لحد ${hhmm(start + win)}`,
        });
      }
    } else if (m0 >= win && m0 < win + TICK) {
      out.push({
        key: `${np.ymd}_${s}_missed`, to: "manager",
        title: `⚠️ فاتت جولة حرارات ${s}`,
        body: `ما انسجلت: ${missing.map((f) => f.name).slice(0, 8).join("، ")}`,
      });
    }
  }
  return out;
}
module.exports = { fridgeTick, parts, slotMin };
