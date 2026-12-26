// Drivers leaderboard (Dec 2026). Runs every 10 minutes from GitHub Actions with the admin SDK.
// Counts delivered orders per driver of each store (never money) for today / this week / this month,
// Beirut time. Writes:
//   delivery_board/{company}   -> the first three of each period (all that store's drivers see it)
//   delivery_board_me/{uid}    -> one driver's own numbers, this period and the last one (only he sees it),
//                                 and his place and the gap to the next one only when he is in the first three.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();

// Beirut wall-clock helpers (no DST tables needed: we only compare dates as text).
const TZ = "Asia/Beirut";
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayMs = 864e5;

(async () => {
  const now = new Date();
  const today = ymd(now);
  const yesterday = ymd(new Date(now - dayMs));
  // week starts Monday
  const dow = (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7;
  const weekStart = ymd(new Date(new Date(today + "T12:00:00Z") - dow * dayMs));
  const lastWeekStart = ymd(new Date(new Date(weekStart + "T12:00:00Z") - 7 * dayMs));
  const monthStart = today.slice(0, 8) + "01";
  const lm = new Date(monthStart + "T12:00:00Z"); lm.setUTCMonth(lm.getUTCMonth() - 1);
  const lastMonthStart = ymd(lm);
  const since = new Date(Math.min(new Date(lastMonthStart + "T00:00:00Z") - dayMs, new Date(lastWeekStart + "T00:00:00Z") - dayMs)).toISOString();

  const users = await db.collection("users").where("role", "==", "driver").get();
  const drivers = {};
  users.docs.forEach((d) => { const u = d.data(); if (u.approved === false) return;
    drivers[d.id] = { uid: d.id, name: u.fullName || u.name || "درايفر", company: u.company || "shoppies", photo: /^https:\/\//.test(u.photoUrl || "") ? u.photoUrl : "" }; });   // photo set in Floor Link

  // Main shift per driver (set in the cash book): a driver who works a double is ranked only on his own
  // shift. Morning 08:00–16:59, night 17:00–07:59 (one driver finishes at 1 am). His own numbers count all.
  const mainShift = {};
  (await db.collection("delivery_driver_shift").get()).docs.forEach((d) => { mainShift[d.id] = d.data().mainShift || ""; });
  const hourOf = (d) => +new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(d) % 24;
  const inShift = (uid, d) => { const sh = mainShift[uid]; if (!sh) return true; const h = hourOf(d); return sh === "صبح" ? h >= 8 && h < 17 : !(h >= 8 && h < 17); };
  const q = await db.collection("delivery_requests").where("status", "==", "delivered").get();
  const periods = { day: [today, null], week: [weekStart, null], month: [monthStart, null] };
  const prev = { day: [yesterday, today], week: [lastWeekStart, weekStart], month: [lastMonthStart, monthStart] };
  const count = {}; // uid -> {day, week, month, pday, pweek, pmonth}
  q.docs.forEach((d) => {
    const r = d.data(); if (!r.driverUid || !drivers[r.driverUid] || !r.deliveredAt || r.deliveredAt < since) return;
    const at = new Date(r.deliveredAt), day = ymd(at);
    const c = (count[r.driverUid] = count[r.driverUid] || { day: 0, week: 0, month: 0, pday: 0, pweek: 0, pmonth: 0, rday: 0, rweek: 0, rmonth: 0 });
    for (const p of ["day", "week", "month"]) {
      if (day >= periods[p][0]) c[p]++;
      if (day >= prev[p][0] && day < prev[p][1]) c["p" + p]++;
    }
    // for the ranking: only his main shift, and a work day runs 08:00 → 08:00 so a night past midnight stays on its night
    if (inShift(r.driverUid, at)) { const wd = ymd(new Date(at - 8 * 36e5)); for (const p of ["day", "week", "month"]) if (wd >= periods[p][0]) c["r" + p]++; }
  });

  // He asked (20 Dec 2026): no leaders for the first week, until there is enough to compare.
  // Until then each driver still sees his own numbers, without any place.
  const BOARD_FROM = "2026-12-26";   // moved one day earlier on 26 Dec at his request
  const ready = today >= BOARD_FROM;
  const companies = [...new Set(Object.values(drivers).map((d) => d.company))];
  const updatedAt = now.toISOString();
  const batch = db.batch();
  for (const co of companies) {
    const team = Object.values(drivers).filter((d) => d.company === co);
    const board = { updatedAt, company: co, size: team.length, startsAt: ready ? null : BOARD_FROM };
    const ranked = {};
    for (const p of ["day", "week", "month"]) {
      ranked[p] = team.map((d) => ({ uid: d.uid, name: d.name, photo: d.photo, n: (count[d.uid] || {})["r" + p] || 0 }))
        .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
      board[p] = ready ? ranked[p].slice(0, 3) : [];
    }
    batch.set(db.doc("delivery_board/" + co), board);
    for (const d of team) {
      const c = count[d.uid] || {}, me = { updatedAt, company: co, photo: d.photo };
      for (const p of ["day", "week", "month"]) {
        const i = ranked[p].findIndex((x) => x.uid === d.uid);
        const m = { n: c[p] || 0, prev: c["p" + p] || 0 };
        if (ready && i >= 0 && i < 3) { m.place = i + 1; if (i > 0) { m.ahead = ranked[p][i - 1].name; m.gap = ranked[p][i - 1].n - ranked[p][i].n + 1; } }
        me[p] = m;
      }
      batch.set(db.doc("delivery_board_me/" + d.uid), me);
    }
    console.log("BOARD", co, "| drivers:", team.length, "| with photo:", team.filter((d) => d.photo).length, "| hosts:", [...new Set(team.filter((d) => d.photo).map((d) => d.photo.split("/").slice(2, 4).join("/") + " len" + d.photo.length))].join(" "), "| week top:", board.week.map((x) => x.n).join(","));
  }
  // diagnostic (26 Dec): can a phone open the photos?
  for (const d of Object.values(drivers).filter((x) => x.photo)) {
    try { const r = await fetch(d.photo, { headers: { Referer: "https://tarekhajjomar-bit.github.io/floor-link/driver.html", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", Accept: "image/webp,image/avif,image/*,*/*" } });
      const u = new URL(d.photo); console.log("PHOTO", d.uid.slice(0, 4), r.status, r.headers.get("content-type"), (await r.arrayBuffer()).byteLength, "params:", [...u.searchParams.keys()].join(","), "pathEnc:", /%2F/i.test(u.pathname), "amp:", d.photo.includes("&amp;"), "space:", /\s/.test(d.photo)); }
    catch (e) { console.log("PHOTO", d.uid.slice(0, 4), "ERR", e.message); }
  }
  await batch.commit();
})().catch((e) => { console.error(e); process.exit(1); });
