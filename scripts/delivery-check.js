// Read-only check: when each branch's delivery book last reached Floor Link, and when delivery accounts' sign-ins were last reset.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
(async () => {
  const q = await db.collection("delivery_shifts").orderBy(admin.firestore.FieldPath.documentId()).get();
  const last = {};
  q.docs.forEach((d) => { const x = d.data(), b = x.branch || "?", t = (d.updateTime && d.updateTime.toDate().toISOString()) || "";
    if (t > "2026-12-18") console.log("  SHIFTDOC", d.id, "| branch:", b, "| status:", x.status, "| orders:", (x.orders || []).length, "| write:", t, "| charges:", (x.orders || []).map((o) => o.charge + "/" + o.driverPay).join(","));
    if (t > new Date(Date.now() - 12 * 36e5).toISOString()) (x.orders || []).forEach((o, i) => console.log("    ORD", d.id.slice(-13), i + 1, "| time:", o.time, "| driver:", o.driver, "| area:", o.area, "| charge:", o.charge, "| id:", o.id, "| req:", o.reqId || "-", "| app:", o.app || "-", "| st:", o.st || "-"));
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
  // Phone orders today: shared link, point, and the nearest saved customer (distance only, no names)
  const rq2 = await db.collection("delivery_requests").where("createdAt", ">", new Date(Date.now() - 864e5).toISOString()).get();
  const km = (a, b) => { const r = Math.PI / 180, dl = (b.lat - a.lat) * r, dn = (b.lng - a.lng) * r; const x = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2; return 2 * 6371 * Math.asin(Math.sqrt(x)); };
  rq2.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.source === "phone").sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 12).forEach((r) => {
    const near = cs.filter((c) => typeof c.lat === "number" && typeof r.lat === "number").map((c) => ({ d: km(c, r), samePhone: c.phone && r.phone && String(c.phone).slice(-8) === String(r.phone).slice(-8) })).sort((a, b) => a.d - b.d);
    const own = cs.filter((c) => c.phone && r.phone && String(c.phone).slice(-8) === String(r.phone).slice(-8)).map((c) => Math.round(km(c, r) * 1000));
    console.log("  LOC", r.id, r.createdAt, "| saved:", r.saved, "| nearest saved m:", near[0] ? Math.round(near[0].d * 1000) : "-", "| same-number customer m:", own.join(",") || "none", "| src:", (r.locSrc || "").replace(/[?&](entry|g_ep|skid|hl|utm_[a-z]+)=[^&]*/g, "").slice(0, 160));
  });
  // Delivery times today (how Floor Link's "delivery time" card counts them: deliveredAt - outAt)
  { const SHOP = { lat: 34.45083, lng: 35.81094 }, since = new Date(Date.now() - 20 * 36e5).toISOString();
    const t = await db.collection("delivery_requests").where("deliveredAt", ">=", since).get();
    const rows = t.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.status === "delivered" && r.outAt && r.deliveredAt);
    rows.sort((a, b) => String(a.outAt).localeCompare(String(b.outAt)));
    for (const r of rows) {
      const m = (x, y) => Math.round((new Date(y) - new Date(x)) / 6e4);
      const overlap = rows.filter((o) => o.id !== r.id && o.driverName === r.driverName && o.outAt < r.deliveredAt && o.deliveredAt > r.outAt).map((o) => o.id);
      console.log("TIME", r.id, "| driver:", r.driverName, "| src:", r.source, "| out->delivered:", m(r.outAt, r.deliveredAt), "min | photo->delivered:", r.photoAt ? m(r.photoAt, r.deliveredAt) : "-",
        "| out->photo:", r.photoAt ? m(r.outAt, r.photoAt) : "-", "| km:", typeof r.lat === "number" ? km(SHOP, r).toFixed(1) : "-", "| zone:", r.zone, "| same trip:", overlap.join(",") || "-");
    } }
  // Saved customers close to each other (same building): distance only, no names or numbers
  { const L = cs.filter((c) => typeof c.lat === "number"); const pairs = [];
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) { const m = Math.round(km(L[i], L[j]) * 1000); if (m < 150) pairs.push({ m, i, j, samePhone: !!(L[i].phone && L[j].phone && String(L[i].phone).slice(-8) === String(L[j].phone).slice(-8)) }); }
    pairs.sort((a, b) => a.m - b.m);
    console.log("CLOSE PAIRS (<150 m):", pairs.length, "| same point (<5 m):", pairs.filter((p) => p.m < 5).length);
    pairs.slice(0, 15).forEach((p) => console.log("  PAIR", p.m, "m | #" + p.i, "#" + p.j, "| same number:", p.samePhone, "| at", L[p.i].lat.toFixed(3) + "," + L[p.i].lng.toFixed(3))); }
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
  dl.docs.forEach((d) => console.log("DRIVERLOC", d.id, "| name:", d.data().name, "| company:", d.data().company, "| onShift:", d.data().onShift, "| at:", d.data().at, "| bg:", d.data().bg || false, "| appVer:", d.data().appVer || "-", "| pageVer:", d.data().pageVer || "-", "| appVerAt:", d.data().appVerAt || "-", "| locOff:", d.data().locOff, "| locOffAt:", d.data().locOffAt || "-", "| acc:", d.data().acc || "-", "| active:", d.data().active ?? "-"));
})().catch((e) => { console.error(e); process.exit(1); });
