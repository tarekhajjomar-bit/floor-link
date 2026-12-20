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
    drivers[d.id] = { uid: d.id, name: u.fullName || u.name || "درايفر", company: u.company || "shoppies" }; });

  const q = await db.collection("delivery_requests").where("status", "==", "delivered").get();
  const periods = { day: [today, null], week: [weekStart, null], month: [monthStart, null] };
  const prev = { day: [yesterday, today], week: [lastWeekStart, weekStart], month: [lastMonthStart, monthStart] };
  const count = {}; // uid -> {day, week, month, pday, pweek, pmonth}
  q.docs.forEach((d) => {
    const r = d.data(); if (!r.driverUid || !drivers[r.driverUid] || !r.deliveredAt || r.deliveredAt < since) return;
    const day = ymd(new Date(r.deliveredAt));
    const c = (count[r.driverUid] = count[r.driverUid] || { day: 0, week: 0, month: 0, pday: 0, pweek: 0, pmonth: 0 });
    for (const p of ["day", "week", "month"]) {
      if (day >= periods[p][0]) c[p]++;
      if (day >= prev[p][0] && day < prev[p][1]) c["p" + p]++;
    }
  });

  // He asked (20 Dec 2026): no leaders for the first week, until there is enough to compare.
  // Until then each driver still sees his own numbers, without any place.
  const BOARD_FROM = "2026-12-27";
  const ready = today >= BOARD_FROM;
  const companies = [...new Set(Object.values(drivers).map((d) => d.company))];
  const updatedAt = now.toISOString();
  const batch = db.batch();
  for (const co of companies) {
    const team = Object.values(drivers).filter((d) => d.company === co);
    const board = { updatedAt, company: co, size: team.length, startsAt: ready ? null : BOARD_FROM };
    const ranked = {};
    for (const p of ["day", "week", "month"]) {
      ranked[p] = team.map((d) => ({ uid: d.uid, name: d.name, n: (count[d.uid] || {})[p] || 0 }))
        .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
      board[p] = ready ? ranked[p].slice(0, 3) : [];
    }
    batch.set(db.doc("delivery_board/" + co), board);
    for (const d of team) {
      const c = count[d.uid] || {}, me = { updatedAt, company: co };
      for (const p of ["day", "week", "month"]) {
        const i = ranked[p].findIndex((x) => x.uid === d.uid);
        const m = { n: c[p] || 0, prev: c["p" + p] || 0 };
        if (ready && i >= 0 && i < 3) { m.place = i + 1; if (i > 0) { m.ahead = ranked[p][i - 1].name; m.gap = ranked[p][i - 1].n - ranked[p][i].n + 1; } }
        me[p] = m;
      }
      batch.set(db.doc("delivery_board_me/" + d.uid), me);
    }
    console.log("BOARD", co, "| drivers:", team.length, "| week top:", board.week.map((x) => x.n).join(","));
  }
  await batch.commit();
})().catch((e) => { console.error(e); process.exit(1); });
