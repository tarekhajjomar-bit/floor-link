// Floor Link — iPhone widget feed.
//
// Runs on GitHub Actions (widget-feed.yml) every 15 minutes. Reads today's
// activity with the service account and writes ONE small summary document,
// widget_feed/<WIDGET_FEED_ID>, that the manager's iPhone widget reads.
// The summary holds counts, branch names, product names and times only:
// no employee names, no customer names, phones or complaint texts.
//
// Required environment variables (GitHub secrets):
//   FIREBASE_SERVICE_ACCOUNT — same key the notifier uses.
//   WIDGET_FEED_ID           — a long random id; the widget knows it.

const admin = require("firebase-admin");

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
const FEED_ID = (process.env.WIDGET_FEED_ID || "").trim();
if (!raw) { console.error("Missing FIREBASE_SERVICE_ACCOUNT."); process.exit(1); }
if (!/^[A-Za-z0-9_-]{24,}$/.test(FEED_ID)) {
  console.log("WIDGET_FEED_ID secret is missing or too short — nothing written.");
  process.exit(0);
}
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
const db = admin.firestore();

const TZ = "Asia/Beirut";
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const hm = (d) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
const beirutHour = (d) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", hour12: false }).format(d)) % 24;
const toDate = (v) => (v && v.toDate) ? v.toDate() : (v ? new Date(v) : null);
const BRANCHES = ["shoppies", "omar_mina", "omar_abrin"];
// The delivery books write a branch NAME, not an id. Delivery runs only at Shoppies and Abrin.
const deliveryBranch = (name) => /عمر|omar/i.test(String(name || "")) ? "omar_abrin" : "shoppies";
const short = (s, n) => { s = String(s || "").trim().replace(/\s+/g, " "); return s.length > n ? s.slice(0, n) + "…" : s; };

async function main() {
  const now = new Date();
  const today = ymd(now);
  // Midnight in Beirut (works in summer and winter time).
  const startOfDay = new Date(now.getTime() - beirutHour(now) * 3600e3 - now.getUTCMinutes() * 60e3 - now.getUTCSeconds() * 1e3);
  // The delivery book's day starts at 07:00.
  const dlvDay = beirutHour(now) < 7 ? ymd(new Date(now.getTime() - 86400e3)) : today;

  const events = [];
  const out = { v: 1, at: now.toISOString(), day: today, handovers: {}, delivery: {}, expiry: {}, feedback: {}, shortages: {}, soon: [], events };
  BRANCHES.forEach((b) => { out.handovers[b] = { done: 0, waiting: 0, issues: 0 }; });

  // Handovers — the app stamps `date` in UTC, so look at both dates around midnight.
  const dates = [...new Set([today, now.toISOString().slice(0, 10)])];
  const hs = await db.collection("handovers").where("date", "in", dates).get();
  hs.docs.forEach((doc) => {
    const d = doc.data();
    const created = toDate(d.createdAt) || toDate(d.submittedAt);
    if (created && ymd(created) !== today) return;
    const b = BRANCHES.includes(d.company) ? d.company : null;
    if (!b) return;
    const h = out.handovers[b];
    h.done++;
    const issue = d.status === "issues" || (d.pending && d.pending.urgent);
    if (issue) h.issues++;
    if (!d.managerReviewed) h.waiting++;
    const type = d.entryType || d.shiftType || "handover";
    events.push({ t: d.time || (created ? hm(created) : ""), k: "handover", b, s: type, bad: !!issue });
  });

  // Delivery — one document per branch book and shift.
  const ds = await db.collection("delivery_shifts").where("date", "==", dlvDay).get();
  ds.docs.forEach((doc) => {
    const d = doc.data();
    const b = deliveryBranch(d.branch);
    const q = out.delivery[b] || (out.delivery[b] = { count: 0, total: 0, cur: d.currency || "LBP", open: 0 });
    q.count += +d.count || 0;
    q.total += +d.total || 0;
    if (d.status !== "handed") q.open++;
  });

  // Expiry — active items not already being dealt with.
  const ex = await db.collection("expiry_items").where("status", "==", "active").get();
  const day0 = new Date(`${today}T00:00:00Z`);
  let expired = 0, within3 = 0;
  const soon = {};
  ex.docs.forEach((doc) => {
    const d = doc.data();
    if (!d.expiryDate || d.discountKind || d.halfPrice || d.deleteRequestPending) return;
    const left = Math.round((new Date(d.expiryDate + "T00:00:00Z") - day0) / 86400e3);
    if (left <= 0) expired++;
    else if (left <= 3) within3++;
    else return;
    const name = short(d.productName || d.barcode || "منتج", 40);
    const key = name + "|" + d.expiryDate + "|" + (d.company || "");
    if (!soon[key]) soon[key] = { n: name, d: left, b: d.company || "" };
  });
  out.expiry = { expired, within3 };
  out.soon = Object.values(soon).sort((a, b) => a.d - b.d).slice(0, 12);
  const pulls = await db.collection("expiry_pulls").where("status", "==", "open").get();
  out.expiry.openPulls = pulls.size;

  // Customer feedback today — counts only, never the text or contact details.
  const fb = await db.collection("feedback").where("createdAt", ">=", admin.firestore.Timestamp.fromDate(startOfDay)).get();
  let complaints = 0, ratings = 0, starSum = 0, low = 0;
  fb.docs.forEach((doc) => {
    const d = doc.data();
    const at = toDate(d.createdAt);
    if (d.kind === "complaint") {
      complaints++;
      events.push({ t: at ? hm(at) : "", k: "complaint", b: d.branch || "", bad: true });
    } else if (d.stars) {
      ratings++; starSum += +d.stars || 0;
      if (d.stars <= 2) { low++; events.push({ t: at ? hm(at) : "", k: "low", b: d.branch || "", s: String(d.stars), bad: true }); }
    }
  });
  out.feedback = { complaints, ratings, low, avg: ratings ? Math.round((starSum / ratings) * 10) / 10 : null };

  // Shortages logged today that are still open.
  const qs = await db.collection("quick_shortages").where("createdAt", ">=", startOfDay.toISOString()).get();
  let open = 0, total = 0;
  qs.docs.forEach((doc) => {
    const d = doc.data();
    total++;
    if (d.resolved) return;
    open++;
    const at = toDate(d.createdAt);
    events.push({ t: at ? hm(at) : "", k: "shortage", b: d.company || "", s: short(d.item, 40), cust: d.source === "customer" });
  });
  out.shortages = { open, total };

  events.sort((a, b) => String(b.t).localeCompare(String(a.t)));
  out.events = events.slice(0, 30);

  await db.doc(`widget_feed/${FEED_ID}`).set({ json: JSON.stringify(out), at: admin.firestore.Timestamp.fromDate(now) });
  console.log(`Feed written: ${out.events.length} events, ${hs.size} handovers, ${ds.size} delivery shifts.`);
}

main().then(() => process.exit(0)).catch((e) => { console.error("Failed:", e); process.exit(1); });
