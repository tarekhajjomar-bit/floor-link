// Read-only check: when each branch's delivery book last reached Floor Link, and when delivery accounts' sign-ins were last reset.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
(async () => {
  const q = await db.collection("delivery_shifts").orderBy(admin.firestore.FieldPath.documentId()).get();
  const last = {};
  q.docs.forEach((d) => { const x = d.data(), b = x.branch || "?", t = (d.updateTime && d.updateTime.toDate().toISOString()) || "";
    if (!last[b] || t > last[b].t) last[b] = { t, id: d.id, orders: Array.isArray(x.orders) ? x.orders.length : (x.count || "") , status: x.status || "" }; });
  console.log("LAST WRITE PER BRANCH:"); Object.keys(last).forEach((b) => console.log(" ", b, JSON.stringify(last[b])));
  const users = await admin.auth().listUsers(1000);
  users.users.filter((u) => /deliver|دليفري/i.test((u.email || "") + (u.displayName || ""))).forEach((u) =>
    console.log("USER", u.email, "| tokens valid after:", u.tokensValidAfterTime, "| last sign-in:", u.metadata.lastSignInTime, "| last refresh:", u.metadata.lastRefreshTime, "| disabled:", u.disabled));
})().catch((e) => { console.error(e); process.exit(1); });
