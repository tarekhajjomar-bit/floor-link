// Drivers leaderboard (Dec 2026). Runs every 10 minutes from GitHub Actions with the admin SDK.
// Counts delivered orders per driver of each store (never money) for today / this week / this month,
// Beirut time. Writes:
//   delivery_board/{company}   -> the first three of each period (all that store's drivers see it)
//   delivery_board_me/{uid}    -> one driver's own numbers, this period and the last one (only he sees it),
//                                 and his place and the gap to the next one only when he is in the first three.
const admin = require("firebase-admin");
const sharp = require("sharp");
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
  // 27 Dec (his rules): morning and night drivers are ranked apart (the morning has more orders), the day shown
  // is yesterday once the shifts are closed (a work day runs 03:00 → 03:00, so a night past 1 am stays on its
  // night), and each month starts from zero, with the month's winners kept.
  const wdOf = (at) => ymd(new Date(at - 3 * 36e5));   // the night shift ends about 1 am: until 3 am it is still that night
  const prevDay = (d) => ymd(new Date(new Date(d + "T12:00:00Z") - dayMs));
  const curWD = wdOf(now), yWD = prevDay(curWD), y2WD = prevDay(yWD);
  const mon = curWD.slice(0, 7);
  const lmD = new Date(mon + "-15T12:00:00Z"); lmD.setUTCMonth(lmD.getUTCMonth() - 1);
  const lastMon = lmD.toISOString().slice(0, 7);
  const shiftOfHour = (at) => { const h = hourOf(at); return h >= 8 && h < 17 ? "am" : "pm"; };
  const per = {}; // uid -> { all: {wd: n}, am: {wd: n}, pm: {wd: n} }
  q.docs.forEach((d) => {
    const r = d.data(); if (!r.driverUid || !drivers[r.driverUid] || !r.deliveredAt || r.deliveredAt < since) return;
    const at = new Date(r.deliveredAt), wd = wdOf(at), sh = shiftOfHour(at);
    const c = (per[r.driverUid] = per[r.driverUid] || { all: {}, am: {}, pm: {} });
    c.all[wd] = (c.all[wd] || 0) + 1; c[sh][wd] = (c[sh][wd] || 0) + 1;
  });
  const sum = (o, f) => Object.keys(o || {}).filter(f).reduce((a, k) => a + o[k], 0);
  // his shift: the one set in the book, otherwise the one he delivered most in (this month and the last)
  const shiftOf = (uid) => {
    if (mainShift[uid] === "صبح") return "am"; if (mainShift[uid] === "ليل") return "pm";
    const c = per[uid] || {}; const recent = (k) => k.slice(0, 7) >= lastMon;
    return sum(c.pm, recent) > sum(c.am, recent) ? "pm" : "am";
  };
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
    // Photos (from Floor Link) go in the board itself as small pictures, so the phones never load them from
    // another site: on some iPhones the Storage links showed as broken images. Made again only when one changes.
    const oldBoard = (await db.doc("delivery_board/" + co).get()).data() || {}, old = oldBoard.pics || {};
    board.pics = {};
    for (const d of team) {
      if (!d.photo) continue;
      if (old[d.uid] && old[d.uid].s === d.photo && old[d.uid].v === 2) { board.pics[d.uid] = old[d.uid]; continue; }
      try {
        const r = await fetch(d.photo); if (!r.ok) throw new Error("HTTP " + r.status);
        const small = await sharp(Buffer.from(await r.arrayBuffer())).rotate().resize(112, 112, { fit: "cover" }).jpeg({ quality: 70, mozjpeg: true }).toBuffer();
        board.pics[d.uid] = { v: 2, s: d.photo, i: "data:image/jpeg;base64," + small.toString("base64") };
      } catch (e) { console.log("PHOTO failed for", d.uid.slice(0, 4), e.message); }
    }
    const inRange = { day: (k) => k === yWD, month: (k) => k.slice(0, 7) === mon, last: (k) => k.slice(0, 7) === lastMon };
    const onlyLive = (f) => f;   // 27 Dec: the month counts all its days (BOARD_FROM only held the leaders back until the 26th)
    const rank = (p, sh) => team.filter((d) => shiftOf(d.uid) === sh)
      .map((d) => ({ uid: d.uid, name: d.name, n: sum((per[d.uid] || {})[sh], onlyLive(inRange[p])) }))
      .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const ranked = {};
    for (const p of ["day", "month"]) {
      ranked[p] = { am: rank(p, "am"), pm: rank(p, "pm") };
      board[p] = ready ? { am: ranked[p].am.slice(0, 3), pm: ranked[p].pm.slice(0, 3) } : { am: [], pm: [] };
    }
    board.day.wd = yWD; board.month.m = mon;
    // the winners of each finished month stay on the board
    board.champs = (oldBoard.champs || []).filter((c) => c && c.m);
    if (lastMon >= BOARD_FROM.slice(0, 7) && !board.champs.some((c) => c.m === lastMon)) {
      const w = (sh) => { const r = rank("last", sh)[0]; return r ? { uid: r.uid, name: r.name, n: r.n } : null; };
      board.champs.unshift({ m: lastMon, am: w("am"), pm: w("pm") });
    }
    board.champs = board.champs.slice(0, 12);
    batch.set(db.doc("delivery_board/" + co), board);
    for (const d of team) {
      const c = per[d.uid] || {}, sh = shiftOf(d.uid);
      const me = { updatedAt, company: co, shift: sh, pic: (board.pics[d.uid] || {}).i || "",
        day: { n: (c.all || {})[yWD] || 0, prev: (c.all || {})[y2WD] || 0 },
        month: { n: sum(c.all, inRange.month), prev: sum(c.all, inRange.last) } };
      for (const p of ["day", "month"]) {
        const L = ranked[p][sh], i = L.findIndex((x) => x.uid === d.uid);
        if (ready && i >= 0 && i < 3) { me[p].place = i + 1; if (i > 0) { me[p].ahead = L[i - 1].name; me[p].gap = L[i - 1].n - L[i].n + 1; } }
      }
      batch.set(db.doc("delivery_board_me/" + d.uid), me);
    }
    console.log("BOARD", co, "| drivers:", team.length, "| with photo:", Object.keys(board.pics).length, "| photos KB:", Math.round(JSON.stringify(board.pics).length / 1024), "| month am:", board.month.am.map((x) => x.n).join(","), "| month pm:", board.month.pm.map((x) => x.n).join(","), "| yesterday", yWD, "am:", board.day.am.map((x) => x.n).join(","), "pm:", board.day.pm.map((x) => x.n).join(","), "| champs:", board.champs.length);
  }
  await batch.commit();
})().catch((e) => { console.error(e); process.exit(1); });
