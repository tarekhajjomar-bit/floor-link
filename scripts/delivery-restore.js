// One-off restore (21 Dec 2026): the book on the delivery computer lost the last orders of a shift (an old copy
// overwrote them). This rebuilds those book rows from the orders' records in delivery_requests and writes them
// as a book backup file (the book's own "import" adds only rows it does not have). The file holds customer names
// and numbers, so it is encrypted with the public key given as input and only the person holding the private key
// can open it. Nothing in Firestore is changed.
const admin = require("firebase-admin");
const fs = require("fs");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const TZ = "Asia/Beirut";
const hm = (iso) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
const phoneTxt = (p) => { let d = String(p || "").replace(/\D/g, ""); if (d.startsWith("961")) d = d.slice(3); return d.length === 8 ? d.slice(0, 2) + " " + d.slice(2, 5) + " " + d.slice(5) : d.length === 7 ? d.slice(0, 1) + " " + d.slice(1, 4) + " " + d.slice(4) : d; };
const money = (n) => Math.round(+n || 0).toLocaleString("en-US");
(async () => {
  const want = JSON.parse(process.env.WANT);          // [{time:"11:18", driver:"said", date:"2026-12-21", shift:"صبح"}]
  const since = new Date(Date.now() - 24 * 36e5).toISOString();
  const q = await db.collection("delivery_requests").where("createdAt", ">=", since).get();
  const reqs = q.docs.map((d) => ({ id: d.id, ...d.data() }));
  const out = [];
  for (const w of want) {
    const cands = reqs.filter((r) => String(r.driverName || "").trim().toLowerCase() === w.driver.toLowerCase() && (r.takenAt || r.outAt || r.createdAt));
    const toMin = (s) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
    let best = null, bestD = 1e9;
    for (const r of cands) { const t = hm(r.takenAt || r.outAt || r.createdAt); const d = Math.abs(toMin(t) - toMin(w.time)); if (d < bestD) { bestD = d; best = r; } }
    if (!best || bestD > 3) { console.log("NOT FOUND", w.time, w.driver, "closest diff", bestD); continue; }
    const phone = best.source !== "book";
    const cust = +best.charge || 0, pay = +best.driverPay || (phone ? cust / 2 : cust);
    const o = { id: "rst" + best.id.toLowerCase(), date: w.date, shift: w.shift, time: w.time, driver: w.driver,
      customer: phone ? String(best.name || "").trim() + (best.phone ? " · " + phoneTxt(best.phone) : "") : String(best.name || "").trim(),
      area: phone ? String(best.zone || "") + " · customer pays " + money(cust) : String(best.zone || ""),
      charge: phone ? pay : cust, driverPay: pay, ts: Date.parse(best.takenAt || best.createdAt), reqId: best.id,
      st: best.status, pick: !!best.photoAt, app: true };
    if (best.invoiceNo) o.invNo = best.invoiceNo;
    if (+best.invoiceTotal) o.invTotal = +best.invoiceTotal;
    if (phone) o.cust = cust;
    if (best.deliveredAt) o.delAt = best.deliveredAt;
    out.push(o);
    console.log("FOUND", w.time, w.driver, "->", best.id, "| source:", best.source, "| status:", best.status, "| charge:", o.charge, "| area:", o.area.replace(/ · customer pays.*/, ""), "| diff min:", bestD);
  }
  fs.writeFileSync("restore.json", JSON.stringify({ orders: out }, null, 1));
  console.log("ROWS", out.length);
})().catch((e) => { console.error(e); process.exit(1); });
