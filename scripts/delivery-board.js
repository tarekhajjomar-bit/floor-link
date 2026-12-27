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
  // two months back (27 Dec): the "most improved" of a month compares it with the month before it
  const l2 = new Date(lastMonthStart + "T12:00:00Z"); l2.setUTCMonth(l2.getUTCMonth() - 1);
  const since = new Date(new Date(ymd(l2) + "T00:00:00Z") - dayMs).toISOString();

  const users = await db.collection("users").where("role", "==", "driver").get();
  const drivers = {};
  users.docs.forEach((d) => { const u = d.data(); if (u.approved === false) return;
    drivers[d.id] = { uid: d.id, name: u.fullName || u.name || "درايفر", bookName: u.bookName || "", company: u.company || "shoppies", photo: /^https:\/\//.test(u.photoUrl || "") ? u.photoUrl : "" }; });   // photo set in Floor Link

  // Main shift per driver (set in the cash book): a driver who works a double is ranked only on his own
  // shift. Morning 08:00–16:59, night 17:00–07:59 (one driver finishes at 1 am). His own numbers count all.
  const mainShift = {};
  (await db.collection("delivery_driver_shift").get()).docs.forEach((d) => { mainShift[d.id] = d.data().mainShift || ""; });
  const hourOf = (d) => +new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(d) % 24;
  const inShift = (uid, d) => { const sh = mainShift[uid]; if (!sh) return true; const h = hourOf(d); return sh === "صبح" ? h >= 8 && h < 17 : !(h >= 8 && h < 17); };
  const q = await db.collection("delivery_requests").where("status", "==", "delivered").get();
  // orders still open: a work day where he left one open breaks his streak
  const openDays = {};
  (await db.collection("delivery_requests").where("status", "==", "out").get()).docs.forEach((d) => {
    const r = d.data(); const t = r.outAt || r.photoAt || r.createdAt; if (!r.driverUid || !t) return;
    (openDays[r.driverUid] = openDays[r.driverUid] || new Set()).add(ymd(new Date(new Date(t) - 3 * 36e5)));
  });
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
  // 27 Dec (Tarek): orders written in the cash book count too, not only the ones taken in the app. The book holds
  // every delivery (app orders carry their app id there), so: all book orders, plus app orders the book doesn't have.
  // A book order belongs to the driver whose account name matches the name written in the book (or its first word).
  const norm = (x) => String(x || "").replace(/[\u064B-\u0652\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/\s+/g, " ").trim().toLowerCase();
  const byName = {};
  Object.values(drivers).forEach((d) => { const full = norm(d.bookName || d.name), first = full.split(" ")[0];
    [full, first].forEach((k) => { if (!k) return; const key = d.company + "|" + k; byName[key] = byName[key] === undefined ? d.uid : (byName[key] === d.uid ? d.uid : null); }); });
  const BRANCH_CO = { "shoppies": "shoppies", "شوبيز": "shoppies", "عمر الحاج عمر وأولاده": "omar_abrin", "الحاج عمر": "omar_abrin" };
  const inBook = new Set();
  let bookMatched = 0, bookUnmatched = 0;
  const sinceDay = since.slice(0, 10);
  (await db.collection("delivery_shifts").where("date", ">=", sinceDay).get()).docs.forEach((doc) => {
    const x = doc.data(), co = BRANCH_CO[x.branch] || "shoppies", wd = String(x.date || ""), sh = x.shift === "pm" ? "pm" : "am";
    if (!wd) return;
    (x.orders || []).forEach((o) => {
      const n = norm(o.driver), uid = byName[co + "|" + n] || byName[co + "|" + n.split(" ")[0]];
      if (!uid) { bookUnmatched++; return; }   // not his account: an app order of this one still counts from the app
      bookMatched++;
      if (o.req) inBook.add(o.req);
      const c = (per[uid] = per[uid] || { all: {}, am: {}, pm: {} });
      c.all[wd] = (c.all[wd] || 0) + 1; c[sh][wd] = (c[sh][wd] || 0) + 1;
    });
  });
  // app orders already written in the book were counted from the book: take them back out of the app count
  q.docs.forEach((d) => {
    if (!inBook.has(d.id)) return;
    const r = d.data(); if (!r.driverUid || !per[r.driverUid] || !r.deliveredAt || r.deliveredAt < since) return;
    const at = new Date(r.deliveredAt), wd = wdOf(at), sh = shiftOfHour(at), c = per[r.driverUid];
    if (c.all[wd]) c.all[wd]--; if (c[sh][wd]) c[sh][wd]--;
  });
  console.log("BOOK orders counted:", bookMatched, "| book orders with no matching driver account:", bookUnmatched, "| app orders also in the book:", inBook.size);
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
    // 27 Dec (Tarek): the board shows only closed work days: yesterday, this week up to yesterday, this month up to yesterday
    // (on the 1st / on Monday that is still the month / week just finished), so every night order is in before anyone is ranked.
    const wkStartOf = (k) => { const t = new Date(k + "T12:00:00Z"); return ymd(new Date(t - ((t.getUTCDay() + 6) % 7) * dayMs)); };
    const wkS = wkStartOf(yWD), wkPrevS = ymd(new Date(new Date(wkS + "T12:00:00Z") - 7 * dayMs)), monC = yWD.slice(0, 7);
    const lmC = new Date(monC + "-15T12:00:00Z"); lmC.setUTCMonth(lmC.getUTCMonth() - 1); const lastMonC = lmC.toISOString().slice(0, 7);
    const dayLim = (k, n) => { const t = +k.slice(8, 10); return t <= n; };
    const R = {
      day: (k) => k === yWD, dayPrev: (k) => k === y2WD,
      week: (k) => k >= wkS && k <= yWD, weekPrev: (k) => k >= wkPrevS && k < wkS && k <= ymd(new Date(new Date(yWD + "T12:00:00Z") - 7 * dayMs)),
      month: (k) => k.slice(0, 7) === monC && k <= yWD, monthPrev: (k) => k.slice(0, 7) === lastMonC && dayLim(k, +yWD.slice(8, 10)),
    };
    const onlyLive = (f) => f;   // 27 Dec: the month counts all its days (BOARD_FROM only held the leaders back until the 26th)
    const rank = (p, sh) => team.filter((d) => shiftOf(d.uid) === sh)
      .map((d) => ({ uid: d.uid, name: d.name, n: sum((per[d.uid] || {})[sh], onlyLive((R[p] || inRange[p]))) }))
      .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const ranked = {};
    // Only the first three of each shift are shown with their numbers. Everyone else is listed by name only, in
    // alphabetical order with no place and no number, so a slower driver is never shown as last in front of the others.
    const rest = (L) => L.slice(3).map((x) => ({ uid: x.uid, name: x.name })).sort((a, b) => a.name.localeCompare(b.name, "ar"));
    for (const p of ["day", "week", "month"]) {
      ranked[p] = { am: rank(p, "am"), pm: rank(p, "pm") };
      const all = ranked[p].am.concat(ranked[p].pm).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 3);
      board[p] = ready ? { am: ranked[p].am.slice(0, 3), pm: ranked[p].pm.slice(0, 3), amRest: rest(ranked[p].am), pmRest: rest(ranked[p].pm), all } : { am: [], pm: [], amRest: [], pmRest: [], all: [] };
    }
    board.day.wd = yWD; board.week.from = wkS; board.week.to = yWD; board.month.m = monC;
    // the winners of each finished month stay on the board
    board.champs = (oldBoard.champs || []).filter((c) => c && c.m);
    if (lastMon >= BOARD_FROM.slice(0, 7) && !board.champs.some((c) => c.m === lastMon)) {
      const w = (sh) => { const r = rank("last", sh)[0]; return r ? { uid: r.uid, name: r.name, n: r.n } : null; };
      // most improved of that month in each shift: the biggest rise over the month before it
      const l2m = ymd(l2).slice(0, 7);
      const imp = (sh) => { let best = null; team.filter((d) => shiftOf(d.uid) === sh).forEach((d) => {
        const c = (per[d.uid] || {}).all || {}; const a = sum(c, (k) => k.slice(0, 7) === lastMon), b = sum(c, (k) => k.slice(0, 7) === l2m);
        if (b > 0 && a - b > 0 && (!best || a - b > best.up)) best = { uid: d.uid, name: d.name, up: a - b }; }); return best; };
      board.champs.unshift({ m: lastMon, am: w("am"), pm: w("pm"), upAm: imp("am"), upPm: imp("pm") });
    }
    board.champs = board.champs.slice(0, 12);
    batch.set(db.doc("delivery_board/" + co), board);
    const tierLog = [];
    for (const d of team) {
      const c = per[d.uid] || {}, sh = shiftOf(d.uid);
      const me = { updatedAt, company: co, shift: sh, pic: (board.pics[d.uid] || {}).i || "",
        day: { n: (c.all || {})[yWD] || 0, prev: (c.all || {})[y2WD] || 0 },
        month: { n: sum(c.all, inRange.month), prev: sum(c.all, inRange.last) } };
      // his own place in his shift for the board periods (closed days only). Only he sees this.
      me.rank = {};
      for (const p of ["day", "week", "month"]) {
        const L = ranked[p][sh], i = L.findIndex((x) => x.uid === d.uid);
        const r = { n: sum(c[sh], R[p]), prev: sum(c[sh], R[p + "Prev"]) };
        if (ready && i >= 0 && i < 3) { r.place = i + 1; if (i > 0) { r.ahead = L[i - 1].name; r.gap = L[i - 1].n - L[i].n + 1; } }
        else if (ready && L.length >= 3) { r.toTop3 = L[2].n - r.n + 1; }
        me.rank[p] = r;
      }
      for (const p of ["day", "month"]) {
        const L = ranked[p][sh], i = L.findIndex((x) => x.uid === d.uid);
        if (ready && i >= 0 && i < 3) { me[p].place = i + 1; if (i > 0) { me[p].ahead = L[i - 1].name; me[p].gap = L[i - 1].n - L[i].n + 1; } }
      }
      // 27 Dec: his own goal, streak and medals, from his own numbers only
      const oldMe = (await db.doc("delivery_board_me/" + d.uid).get()).data() || {};
      const all = c.all || {}, worked = Object.keys(all).filter((k) => k < curWD && all[k] > 0).sort();
      const last7 = worked.slice(-7), avg = last7.length ? last7.reduce((a, k) => a + all[k], 0) / last7.length : 0;
      const best = worked.reduce((a, k) => Math.max(a, all[k]), 0);
      me.goal = { target: avg ? Math.max(Math.ceil(avg * 1.1), Math.floor(avg) + 1) : 0, avg: Math.round(avg * 10) / 10, best, wd: curWD };
      // streak: back from yesterday, days off are skipped, a day with an order left open stops it
      let streak = 0; const open = openDays[d.uid] || new Set();
      for (let k = yWD, i = 0; i < 70; i++, k = prevDay(k)) { if (open.has(k)) break; if (all[k] > 0) streak++; else if (k < (worked[0] || k)) break; }
      if ((all[curWD] || 0) > 0) streak++;   // today counts once he delivered (an order he carries now is no fault)
      me.streak = { n: streak, best: Math.max(streak, (oldMe.streak || {}).best || 0) };
      // month medals on his own level: bronze = his usual month, then silver and gold each at least 25 deliveries further (fixed from before this month when there is history)
      const before = Object.keys(all).filter((k) => k < mon + "-01" && all[k] > 0);
      const perDay = (ks) => ks.length ? ks.reduce((a, k) => a + all[k], 0) / ks.length : 0;
      const base = Math.max(26, Math.round((before.length >= 7 ? perDay(before.slice(-30)) : perDay(worked.filter((k) => k.slice(0, 7) === mon))) * 26));
      // 27 Dec (Tarek): the medals must be clearly apart, at least 25 deliveries between bronze, silver and gold
      const step = Math.max(25, Math.ceil(base * 0.1));
      me.tiers = { b: base, s: base + step, g: base + 2 * step, m: mon };
      const got = me.month.n >= me.tiers.g ? "g" : me.month.n >= me.tiers.s ? "s" : me.month.n >= me.tiers.b ? "b" : "";
      const rankT = { "": 0, b: 1, s: 2, g: 3 };
      me.medals = Object.assign({}, oldMe.medals || {});
      if (got && rankT[got] > rankT[me.medals[mon] || ""]) me.medals[mon] = got;
      const oldBest = (oldMe.goal || {}).best || 0;   // "you broke your record": a day above his best so far
      me.record = oldBest && best > oldBest ? worked[worked.length - 1] : (oldMe.record || "");
      me.life = (await db.collection("delivery_requests").where("driverUid", "==", d.uid).where("status", "==", "delivered").count().get()).data().count;
      batch.set(db.doc("delivery_board_me/" + d.uid), me);
      tierLog.push(me.tiers.b + "/" + me.tiers.s + "/" + me.tiers.g + " (month so far " + me.month.n + ")");
    }
    console.log("MEDALS", co, "bronze/silver/gold per driver:", tierLog.join(" ; "));
    // diagnostic (27 Dec): why a driver's count differs from the book (staff names and counts only, no customers)
    for (const d of team) { const c = per[d.uid] || {}; const sh = shiftOf(d.uid), inM = (k) => k.slice(0, 7) === mon;
      console.log("DRV", d.name, "| shift:", sh, "set:", mainShift[d.uid] || "-", "| month all:", sum(c.all, inM), "am:", sum(c.am, inM), "pm:", sum(c.pm, inM)); }
    console.log("BOARD", co, "| drivers:", team.length, "| with photo:", Object.keys(board.pics).length, "| photos KB:", Math.round(JSON.stringify(board.pics).length / 1024), "| month am:", board.month.am.map((x) => x.n).join(","), "| month pm:", board.month.pm.map((x) => x.n).join(","), "| yesterday", yWD, "am:", board.day.am.map((x) => x.n).join(","), "pm:", board.day.pm.map((x) => x.n).join(","), "| champs:", board.champs.length);
  }
  await batch.commit();
})().catch((e) => { console.error(e); process.exit(1); });
