// Read-only check: when each branch's delivery book last reached Floor Link, and when delivery accounts' sign-ins were last reset.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
(async () => {
  const q = await db.collection("delivery_shifts").orderBy(admin.firestore.FieldPath.documentId()).get();
  const last = {};
  q.docs.forEach((d) => { const x = d.data(), b = x.branch || "?", t = (d.updateTime && d.updateTime.toDate().toISOString()) || "";
    if (t > "2026-12-18") console.log("  SHIFTDOC", d.id, "| branch:", b, "| status:", x.status, "| orders:", (x.orders || []).length, "| write:", t, "| charges:", (x.orders || []).map((o) => o.charge + "/" + o.driverPay).join(","));
    if (!last[b] || t > last[b].t) last[b] = { t, id: d.id, orders: Array.isArray(x.orders) ? x.orders.length : (x.count || "") , status: x.status || "" }; });
  console.log("LAST WRITE PER BRANCH:"); Object.keys(last).forEach((b) => console.log(" ", b, JSON.stringify(last[b])));
  // Call-center orders in the latest shift docs: charge vs driver share (no names)
  Object.keys(last).forEach((b) => { const d = q.docs.find((x) => x.id === last[b].id), x = d.data();
    (x.orders || []).filter((o) => o.reqId || o.driverPay != null).slice(-6).forEach((o) => console.log("  PAY", b, o.time, "| charge:", o.charge, "| driverPay:", o.driverPay));
    (x.drivers || []).forEach((v) => console.log("  DRV", b, "| count:", v.count, "| total:", v.total, "| pay:", v.pay)); });
  // Orders sent from the call-center phones (no names or numbers printed)
  const rq = await db.collection("delivery_requests").get();
  const reqs = rq.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  console.log("DELIVERY REQUESTS:", reqs.length);
  reqs.slice(0, 40).forEach((r) => console.log(" ", r.id, "| company:", r.company, "| status:", r.status, "| source:", r.source, "| created:", r.createdAt, "| driver:", r.driverName || "", "| zone:", r.zone || "-", "| zoneId:", r.zoneId || "-", "| zonePrice:", r.zonePrice, "| charge:", r.charge, "| water:", r.water, "| hasLoc:", typeof r.lat === "number", "| takenBook:", r.takenBook || "-", "| takenAt:", r.takenAt || "-"));
  // Saved delivery customers (no names or numbers): how many have a location, and the newest ones
  const dc = await db.collection("delivery_customers").get();
  const cs = dc.docs.map((d) => d.data()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  console.log("CUSTOMERS:", cs.length, "| with location:", cs.filter((c) => typeof c.lat === "number").length,
    "| lat as text:", cs.filter((c) => typeof c.lat === "string").length);
  cs.slice(0, 8).forEach((c) => console.log("  CUST", c.updatedAt, "| company:", c.company, "| lat:", typeof c.lat, c.lat != null ? Number(c.lat).toFixed(5) : "-", "| lng:", c.lng != null ? Number(c.lng).toFixed(5) : "-", "| source:", c.source, "| by:", c.by ? "yes" : "no"));
  // Drawn delivery zones: when last saved and how many per branch (read-only)
  const zd = await db.doc("settings/delivery_zones").get();
  if (!zd.exists) console.log("ZONES: none saved");
  else { const z = zd.data(), j = JSON.parse(z.json || "{}");
    console.log("ZONES saved:", z.updatedAt, "| by:", z.updatedBy, "| doc write:", zd.updateTime && zd.updateTime.toDate().toISOString());
    Object.keys(j.branches || {}).forEach((b) => { const zs = (j.branches[b].zones || []);
      console.log("  ", b, "zones:", zs.length, "|", zs.map((x) => `${x.id}=${x.name}:driverPay=${x.driverPay}:${x.shape && x.shape.type}${x.shape && x.shape.coords ? "/" + x.shape.coords.length + "pts" : ""}:${x.price || ""}`).join(", ")); }); }
  const users = await admin.auth().listUsers(1000);
  users.users.filter((u) => /deliver|دليفري/i.test((u.email || "") + (u.displayName || ""))).forEach((u) =>
    console.log("USER", u.email, "| uid:", u.uid, "| tokens valid after:", u.tokensValidAfterTime, "| last sign-in:", u.metadata.lastSignInTime, "| last refresh:", u.metadata.lastRefreshTime, "| disabled:", u.disabled));
  const ud = await db.collection("users").get();
  ud.docs.filter((d) => ["delivery", "driver"].includes(d.data().role)).forEach((d) => console.log("ROLE", d.id, d.data().role, d.data().company || "", d.data().disabled ? "disabled" : "", "| name:", d.data().role === "driver" ? (d.data().fullName || "") : "", "| approved:", d.data().approved));
  const dl = await db.collection("driver_locations").get();
  dl.docs.forEach((d) => console.log("DRIVERLOC", d.id, "| name:", d.data().name, "| company:", d.data().company, "| onShift:", d.data().onShift, "| at:", d.data().at, "| bg:", d.data().bg || false));
})().catch((e) => { console.error(e); process.exit(1); });
