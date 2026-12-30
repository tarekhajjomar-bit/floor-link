// Copy of scripts/notify.js logic for Cloud Scheduler (Asia/Beirut). Keep in sync.
// Floor Link — notification sender.
//
// This script runs OUTSIDE the browser, on GitHub Actions' free schedule
// runner (not inside Firebase, since that would require the paid Blaze
// plan). It reads Firestore directly using a service account, decides
// what needs a push notification, and sends it via Firebase Cloud
// Messaging — all free, no billing account needed anywhere.
//
// Usage: node notify.js <mode>
//   mode is one of: handover | pulls | feedback | supervisor-reminder | expiry-check | expiry-summary | merchandiser-reminder
//
// Required environment variable:
//   FIREBASE_SERVICE_ACCOUNT — the full JSON key of a Firebase service
//   account, as a single-line string (see SETUP.md for how to get this
//   and store it as a GitHub secret — never commit it to the repo).

const admin = require("firebase-admin");
if (!admin.apps.length) admin.initializeApp();


const db = admin.firestore();
const messaging = admin.messaging();

// Manager accounts are stored with role "admin" since the move to Firebase Auth
// (older accounts said "manager"). Every manager notification goes to both.
const MANAGER_ROLES = ["admin", "manager"];

/** Returns the FCM tokens for accounts matching a role, or a list of roles (and optionally a specific userId). */
async function getTokens({ role, userId, company } = {}) {
  let query = db.collection("fcm_tokens");
  if (Array.isArray(role)) query = query.where("role", "in", role);
  else if (role) query = query.where("role", "==", role);
  if (userId) query = query.where("userId", "==", userId);
  if (company) query = query.where("company", "==", company);
  const snap = await query.get();
  // A phone can end up registered several times (iOS hands out new tokens), and every
  // registered token gets its own copy, so the same alert shows up 2–3 times.
  // Keep only the newest token per account; tokens with no account are kept as they are.
  const newest = {};
  const loose = [];
  snap.docs.forEach((doc) => {
    const d = doc.data();
    if (!d.token) return;
    if (!d.userId) { loose.push(d.token); return; }
    const cur = newest[d.userId];
    if (!cur || String(d.updatedAt || "") > String(cur.updatedAt || "")) newest[d.userId] = d;
  });
  return [...new Set(Object.values(newest).map((d) => d.token).concat(loose))];
}

/** Sends one notification to a list of tokens, and cleans up any tokens Firebase reports as dead. */
async function sendToTokens(tokens, title, body, data) {
  if (!tokens || !tokens.length) return;
  const message = {
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
    tokens
  };
  const res = await messaging.sendEachForMulticast(message);
  console.log(`  → sent ${res.successCount}/${tokens.length} ("${title}")`);
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error && r.error.code;
      console.log(`    token ${i} failed: ${code}`);
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        // The app stores each token under an encoded doc id, so delete by the token field.
        db.collection("fcm_tokens").where("token", "==", tokens[i]).get()
          .then((q) => q.forEach((d) => d.ref.delete()))
          .catch(() => {});
      }
    }
  });
}

const BRANCH_NAMES = {
  shoppies: "شوبيز",
  omar_mina: "الحاج عمر — الميناء",
  omar_abrin: "الحاج عمر — عبرين"
};
const branchName = (id) => BRANCH_NAMES[id] || id || "";

/** Type 1 — someone just submitted a handover (opening / handover / closing): tell managers. */
async function checkNewHandovers() {
  const snap = await db.collection("handovers").where("notifiedAdmin", "==", false).get();
  if (snap.empty) { console.log("No new un-notified handovers."); return; }
  const managerTokens = await getTokens({ role: MANAGER_ROLES });
  console.log(`Manager devices: ${managerTokens.length}`);
  for (const doc of snap.docs) {
    const d = doc.data();
    const type = d.entryType || d.shiftType || "handover";
    const title = type === "opening" ? "🔓 فتح وردية" : type === "closing" ? "🔒 إقفال" : "🔁 تسليم وردية";
    let body = `${d.outgoingName || "مشرف"}`;
    if (type === "handover" && d.incomingName) body += ` ← ${d.incomingName}`;
    body += ` · ${branchName(d.company)}`;
    if (d.time) body += ` · ${d.time}`;
    if (d.omar && d.omar.status === "issue") body += "\n🧀 قشقوان الحاج عمر مش موجود!" + (d.omar.notes ? " — " + d.omar.notes : "");
    if (d.pending && d.pending.urgent) body += "\n🚨 في شي مستعجل";
    else if (d.status === "issues") body += "\n⚠️ في مشاكل بالتسليم";
    await sendToTokens(managerTokens, title, body, { type: "handover", id: doc.id });
    await doc.ref.update({ notifiedAdmin: true });
  }
}

/** Type 1b — someone just scanned / added new products in Expiry Control: tell managers.
 * Grouped per person and branch, so scanning 20 items sends one notification, not 20.
 * Looks at items added in the last 6 hours that haven't been announced yet, so it also
 * works for phones still running an older copy of the app. */
async function checkNewExpiryItems() {
  const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
  const snap = await db.collection("expiry_items").where("createdAt", ">=", since).get();
  const fresh = snap.docs.filter((d) => d.data().notifiedAdmin !== true);
  if (!fresh.length) { console.log("No new expiry items."); return; }
  const managerTokens = await getTokens({ role: MANAGER_ROLES });
  console.log(`New expiry items: ${fresh.length} · Manager devices: ${managerTokens.length}`);

  const groups = {};
  fresh.forEach((doc) => {
    const d = doc.data();
    const who = (d.createdBy && (d.createdBy.fullName || d.createdBy.username)) || "موظف";
    const key = who + "|" + (d.company || "");
    (groups[key] = groups[key] || { who, company: d.company, items: [] }).items.push(d);
  });

  for (const g of Object.values(groups)) {
    const n = g.items.length;
    const title = n === 1 ? "📦 منتج جديد بالإكسبايري" : `📦 ${n} منتجات جديدة بالإكسبايري`;
    const lines = g.items.slice(0, 3).map((d) => `• ${d.productName || d.barcode} — ${d.expiryDate || ""}`);
    if (n > 3) lines.push(`• و${n - 3} غيرهن`);
    const body = `${g.who} · ${branchName(g.company)}\n${lines.join("\n")}`;
    await sendToTokens(managerTokens, title, body, { type: "expiry-new" });
  }

  const batch = db.batch();
  fresh.forEach((doc) => batch.update(doc.ref, { notifiedAdmin: true }));
  await batch.commit();
}

/** Type 1b (daily) — one end-of-day summary of who added items to Expiry Control,
 * instead of a notification for every scan (the manager found those too noisy, Oct 2026).
 * Covers everything added in the last 26 hours that hasn't been in a summary yet,
 * so a late or skipped GitHub run never loses items. */
async function sendDailyExpirySummary() {
  const since = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const snap = await db.collection("expiry_items").where("createdAt", ">=", since).get();
  const fresh = snap.docs.filter((d) => d.data().inDailySummary !== true);
  if (!fresh.length) { console.log("No new expiry items today — no summary sent."); return; }
  const managerTokens = await getTokens({ role: MANAGER_ROLES });
  console.log(`Expiry items for the summary: ${fresh.length} · Manager devices: ${managerTokens.length}`);

  const groups = {};
  fresh.forEach((doc) => {
    const d = doc.data();
    const who = (d.createdBy && (d.createdBy.fullName || d.createdBy.username)) || "موظف";
    const key = who + "|" + (d.company || "");
    (groups[key] = groups[key] || { who, company: d.company, n: 0, short: 0 }).n += 1;
    if (d.shortDated === true) groups[key].short += 1;
  });
  const list = Object.values(groups).sort((a, b) => b.n - a.n);
  const lines = list.slice(0, 8).map((g) => `• ${g.who} (${branchName(g.company)}): ${g.n} ${g.n === 1 ? "منتج" : "منتجات"}${g.short ? ` — ⚠️ ${g.short} أقل من شهر` : ""}`);
  if (list.length > 8) lines.push(`• و${list.length - 8} غيرهن`);
  const title = `📦 ملخّص الإكسبايري اليوم: ${fresh.length} ${fresh.length === 1 ? "منتج" : "منتجات"}`;
  await sendToTokens(managerTokens, title, lines.join("\n"), { type: "expiry-summary" });

  // Firestore batches hold up to 500 writes.
  for (let i = 0; i < fresh.length; i += 450) {
    const batch = db.batch();
    fresh.slice(i, i + 450).forEach((doc) => batch.update(doc.ref, { inDailySummary: true, notifiedAdmin: true }));
    await batch.commit();
  }
}

/** Type 1c — customer feedback from the QR page: tell managers.
 * Every complaint gets its own notification (it needs action). Ratings are
 * grouped per branch, so a busy hour sends one message, not ten. A low rating
 * (1 or 2 stars) is always called out. Looks at the last 6 hours, like expiry. */
async function checkNewFeedback() {
  const since = admin.firestore.Timestamp.fromMillis(Date.now() - 6 * 3600 * 1000);
  const snap = await db.collection("feedback").where("createdAt", ">=", since).get();
  const fresh = snap.docs.filter((d) => d.data().notifiedAdmin !== true);
  if (!fresh.length) { console.log("No new feedback."); return; }
  const managerTokens = await getTokens({ role: MANAGER_ROLES });
  console.log(`New feedback: ${fresh.length} · Manager devices: ${managerTokens.length}`);

  const where = (d) => d.type === "store" ? "بالمحل" : "دليفري";
  const short = (txt, n) => { txt = String(txt || "").trim().replace(/\s+/g, " "); return txt.length > n ? txt.slice(0, n) + "…" : txt; };
  const starsOf = (n) => "★".repeat(n) + "☆".repeat(5 - n);

  const reviewsByBranch = {};
  for (const doc of fresh) {
    const d = doc.data();
    if (d.kind === "complaint") {
      let body = `${branchName(d.branch)} · ${where(d)}\n${short(d.text, 140)}`;
      if (d.wantsContact) body += `\n📞 بدّو تتواصل معو: ${[d.contactName, d.contactInfo].filter(Boolean).join(" · ")}`;
      await sendToTokens(managerTokens, "🚨 شكوى جديدة", body, { type: "feedback", id: doc.id });
    } else {
      (reviewsByBranch[d.branch] = reviewsByBranch[d.branch] || []).push(d);
    }
  }

  for (const [branch, list] of Object.entries(reviewsByBranch)) {
    const low = list.filter((d) => (d.stars || 0) <= 2);
    let title, body;
    if (list.length === 1) {
      const d = list[0];
      title = d.stars <= 2 ? "⚠️ تقييم منخفض" : "⭐ تقييم جديد";
      body = `${branchName(branch)} · ${where(d)} · ${starsOf(d.stars || 0)}`;
      if (d.text) body += `\n${short(d.text, 120)}`;
    } else {
      const avg = list.reduce((a, d) => a + (d.stars || 0), 0) / list.length;
      title = low.length ? `⚠️ ${list.length} تقييمات جديدة (${low.length} منخفضة)` : `⭐ ${list.length} تقييمات جديدة`;
      body = `${branchName(branch)} · المعدّل ${avg.toFixed(1)} من 5`;
      const withText = low.concat(list.filter((d) => d.stars > 2)).filter((d) => d.text).slice(0, 2);
      withText.forEach((d) => { body += `\n${starsOf(d.stars || 0)} ${short(d.text, 70)}`; });
    }
    await sendToTokens(managerTokens, title, body, { type: "feedback" });
  }

  const batch = db.batch();
  fresh.forEach((doc) => batch.update(doc.ref, { notifiedAdmin: true }));
  await batch.commit();
}

/** Type 2 — once a day, remind supervisors who haven't logged a handover today. */
async function checkSupervisorReminders() {
  const today = new Date().toISOString().slice(0, 10);
  const usersSnap = await db.collection("users")
    .where("role", "==", "supervisor")
    .where("disabled", "==", false)
    .get();
  const handoversSnap = await db.collection("handovers").where("date", "==", today).get();
  const submittedUserIds = new Set(handoversSnap.docs.map((d) => d.data().submittedByUserId).filter(Boolean));

  for (const userDoc of usersSnap.docs) {
    if (submittedUserIds.has(userDoc.id)) continue;
    const tokens = await getTokens({ userId: userDoc.id });
    await sendToTokens(
      tokens,
      "تذكير بالهاند أوفر",
      "لسا ما سجّلت تسليم وردية اليوم",
      { type: "supervisor-reminder" }
    );
  }
}

/** Type 3 — expiry alerts: tell managers about items that crossed a day threshold.
 * ONE notification per run (8 AM and 5 PM), listing each product once. Before Oct 2026
 * this sent one push per item per threshold, so a product scanned twice, or one that
 * jumped past several thresholds at once, flooded the phone with identical alerts. */
async function checkExpiry() {
  const thresholdsDoc = await db.doc("settings/expiry").get();
  const thresholds = (thresholdsDoc.exists && Array.isArray(thresholdsDoc.data().days) && thresholdsDoc.data().days.length)
    ? thresholdsDoc.data().days
    : [7, 3, 1];

  const itemsSnap = await db.collection("expiry_items").where("status", "==", "active").get();
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  const toMark = [];        // [docRef, [thresholds just crossed]]
  const products = {};      // one line per product + expiry date + branch
  for (const doc of itemsSnap.docs) {
    const d = doc.data();
    if (!d.expiryDate) continue;
    // Already being dealt with (discounted, or a pull/delete request is open): no need to nag the manager.
    if (d.discountKind || d.halfPrice || d.deleteRequestPending) continue;
    const daysLeft = Math.round((new Date(d.expiryDate + "T00:00:00") - now) / 86400000);
    const notified = Array.isArray(d.notifiedThresholds) ? d.notifiedThresholds : [];
    const crossed = thresholds.filter((th) => daysLeft <= th && !notified.includes(th));
    if (!crossed.length) continue;
    toMark.push([doc.ref, crossed]);
    const name = d.productName || d.barcode || "منتج";
    const key = [name, d.expiryDate, d.company || d.branch || ""].join("|");
    if (!products[key]) products[key] = { name, daysLeft, branch: branchName(d.company) || d.branch || "" };
  }

  const list = Object.values(products).sort((a, b) => a.daysLeft - b.daysLeft);
  if (!list.length) { console.log("No items crossed a threshold."); return; }
  // Grouped by urgency so the most important lines are always on top: expired/today, then up to 3 days, then the rest.
  const when = (n) => n < 0 ? "منتهي" : n === 0 ? "بينتهي اليوم" : "باقي " + n + " يوم";
  const tiers = [
    ["🔴 منتهي / اليوم", (p) => p.daysLeft <= 0],
    ["🟠 خلال ٣ أيام", (p) => p.daysLeft >= 1 && p.daysLeft <= 3],
    ["🟡 قريباً", (p) => p.daysLeft > 3]
  ];
  const lines = [];
  let shown = 0;
  tiers.forEach(([label, test]) => {
    const g = list.filter(test);
    if (!g.length) return;
    lines.push(`${label} (${g.length})`);
    g.slice(0, Math.max(0, 7 - shown)).forEach((p) => { lines.push(`• ${p.name} — ${p.daysLeft > 0 ? when(p.daysLeft) + " " : ""}${p.branch ? "(" + p.branch + ")" : ""}`.trim()); shown++; });
  });
  if (list.length > shown) lines.push(`• و${list.length - shown} غيرهن`);
  const urgent = list.filter((p) => p.daysLeft <= 0).length;
  const title = urgent ? `🚨 ${urgent} منتج منتهي/بينتهي اليوم` + (list.length > urgent ? ` · +${list.length - urgent} قريبين` : "")
    : list.length === 1 ? "⏳ منتج قرّب ينتهي" : `⏳ ${list.length} منتجات قرّبو ينتهو`;

  const managerTokens = await getTokens({ role: MANAGER_ROLES });
  console.log(`Products to report: ${list.length} (from ${toMark.length} items) · Manager devices: ${managerTokens.length}`);
  await sendToTokens(managerTokens, title, lines.join("\n"), { type: "expiry" });

  for (let i = 0; i < toMark.length; i += 450) {
    const batch = db.batch();
    toMark.slice(i, i + 450).forEach(([ref, crossed]) =>
      batch.update(ref, { notifiedThresholds: admin.firestore.FieldValue.arrayUnion(...crossed) }));
    await batch.commit();
  }
}

/** Type 4 — periodic nudge for merchandisers to log shortages / place reorders. */
async function merchandiserReminder() {
  const tokens = await getTokens({ role: "merchandiser" });
  await sendToTokens(
    tokens,
    "تذكير",
    "لا تنسى تسجّل النواقص وتعمل طلبية لأي صنف قرب يخلص",
    { type: "merchandiser-reminder" }
  );
}

/** Type 7 — expiry "pull requests" (manager asks a merchandiser to pull an item off the shelf).
 *  - new request  → the assigned merchandiser AND the branch's supervisors get it at the same time
 *                   (supervisors are only informed; nothing is locked for them).
 *  - still open   → the merchandiser alone is reminded about once an hour until it's closed.
 *  - just done    → managers and the branch's supervisors are told it was pulled, and by whom.
 *  Runs inside the existing 10-minute "handover" job, so a new request can take up to
 *  ~10-15 minutes to produce the push; the in-app lock itself is instant. */
// The assignee keeps getting a reminder until the pull / discount is done: every 30 minutes,
// except overnight (Beirut 23:00-07:00) so staff who are off shift aren't woken up.
const PULL_REMIND_EVERY_MS = 30 * 60 * 1000;
const beirutHour = () => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: "Asia/Beirut" }).format(new Date())) % 24;
const pullQuietHours = () => { const h = beirutHour(); return h >= 23 || h < 7; };
async function checkExpiryPulls() {
  const now = Date.now();
  const open = await db.collection("expiry_pulls").where("status", "==", "open").get();
  for (const doc of open.docs) {
    const d = doc.data();
    const what = `${d.productName || "صنف"} — ${branchName(d.company)}`;
    const half = d.kind === "half" || d.kind === "cost", cost = d.kind === "cost";
    if (!d.notifiedCreate) {
      const mine = await getTokens({ userId: d.assigneeId });
      const sups = await getTokens({ role: "supervisor", company: d.company });
      await sendToTokens(
        mine, half ? (cost ? "🏷️ مطلوب تنزيل الصنف على الكوست" : "🏷️ مطلوب تخفيض 50% (هاف برايس)") : "🚨 مطلوب سحب صنف من الرف",
        `${what}${d.note ? "\n" + d.note : ""}\n${half ? "التطبيق مقفول لحد ما " + (cost ? "تنزّله على الكوست" : "تخفّضه") + " وتصوّر " + (d.proofKind === "shelf" ? (cost ? "الصنف على الرف بسعر الكوست." : "الصنف على الرف بنص السعر.") : (cost ? "ورقة Special Offer بسعر الكوست." : "ورقة Special Offer هاف برايس.")) : "التطبيق مقفول لحد ما تسحبه وتصوّر الرف."}`,
        { type: "expiry-pull", id: doc.id }
      );
      await sendToTokens(
        sups.filter((t) => !mine.includes(t)), half ? (cost ? "📋 طلب تنزيل على الكوست (للعلم)" : "📋 طلب تخفيض 50% (للعلم)") : "📋 طلب سحب صنف (للعلم)",
        `${what}\nالمسؤول: ${d.assigneeName || "—"}${d.note ? "\n" + d.note : ""}`,
        { type: "expiry-pull", id: doc.id }
      );
      await doc.ref.update({ notifiedCreate: true, lastRemindAt: admin.firestore.Timestamp.now() });
    } else {
      const last = d.lastRemindAt && d.lastRemindAt.toMillis ? d.lastRemindAt.toMillis() : 0;
      if (now - last >= PULL_REMIND_EVERY_MS && !pullQuietHours()) {
        const mine = await getTokens({ userId: d.assigneeId });
        await sendToTokens(
          mine, half ? "⏰ لسا ما نفّذت طلب تخفيض الصنف" : "⏰ لسا ما سحبت الصنف",
          `${what}\nالتطبيق مقفول لحد ما ${half ? "تخفّضه وتصوّر" : "تسحبه وتصوّر الرف"}.`,
          { type: "expiry-pull", id: doc.id }
        );
        await doc.ref.update({ lastRemindAt: admin.firestore.Timestamp.now() });
      }
    }
  }
  const done = await db.collection("expiry_pulls").where("status", "==", "done").where("notifiedDone", "==", false).get();
  for (const doc of done.docs) {
    const d = doc.data();
    const who = (d.doneBy && d.doneBy.fullName) || d.assigneeName || "—";
    const toks = [...new Set([
      ...(await getTokens({ role: MANAGER_ROLES })),
      ...(await getTokens({ role: "supervisor", company: d.company }))
    ])];
    await sendToTokens(
      toks, d.kind === "cost" ? "✅ تم تنزيل الصنف على الكوست" : d.kind === "half" ? "✅ تم تخفيض الصنف 50%" : "✅ تم سحب الصنف",
      `${d.productName || "صنف"} — ${branchName(d.company)}\n${(d.kind === "half" || d.kind === "cost") ? "نفّذه" : "سحبه"}: ${who}`,
      { type: "expiry-pull-done", id: doc.id }
    );
    await doc.ref.update({ notifiedDone: true });
  }
}

/** A supervisor asked to delete an expiry item — tell the managers once. */
async function checkDeleteRequests() {
  const snap = await db.collection("expiry_items").where("deleteRequestPending", "==", true).get();
  for (const doc of snap.docs) {
    const d = doc.data();
    const r = d.deleteRequest;
    if (!r || r.notified) continue;
    const reasons = { sold: "انباع / خلص", gone: "ما عاد موجود", mistake: "سكان بالغلط / مكرر" };
    const toks = await getTokens({ role: MANAGER_ROLES });
    await sendToTokens(
      toks, "🗑️ طلب حذف صنف",
      `${d.productName || "صنف"} — ${branchName(d.company)}\nالسبب: ${reasons[r.reason] || r.reason || "—"}\nالطالب: ${(r.by && r.by.fullName) || "—"}`,
      { type: "expiry-delete-request", id: doc.id }
    );
    await doc.ref.update({ "deleteRequest.notified": true });
  }
}

/** A new self-registered account is waiting for the manager's approval. */
async function checkPendingAccounts() {
  const snap = await db.collection("users").where("approved", "==", false).get();
  for (const doc of snap.docs) {
    const d = doc.data();
    if (d.approvalNotified) continue;
    const toks = await getTokens({ role: MANAGER_ROLES });
    await sendToTokens(toks, "⏳ حساب جديد بانتظار موافقتك", `${d.fullName || "موظف"} — افتح Floor Link ← الحسابات ووافق`, { type: "account-pending", id: doc.id });
    await doc.ref.update({ approvalNotified: true });
  }
}

/** Test mode — sends one notification to every registered token, no
 * matter what's in the data. Use this to verify the whole pipeline
 * (service account auth → FCM send → device receives it) actually works,
 * separately from whether any real handover/expiry condition is true. */
async function sendTestNotification() {
  const snap = await db.collection("fcm_tokens").get();
  const tokens = [...new Set(snap.docs.map((d) => d.data().token).filter(Boolean))];
  if (!tokens.length) {
    console.log("No tokens registered in fcm_tokens at all — nothing to send to.");
    return;
  }
  console.log(`Found ${tokens.length} registered token(s). Sending test push...`);
  snap.docs.forEach((d) => {
    const x = d.data();
    console.log(`  - ${x.fullName || x.username || "?"} | role: ${x.role || "?"} | updated: ${x.updatedAt || "?"}`);
  });
  await sendToTokens(
    tokens,
    "🔔 Floor Link — Test",
    "إذا وصلك هذا الإشعار، يعني النظام شغال تمام.",
    { type: "test", sentAt: new Date().toISOString() }
  );
}

/** Type 8 — expiry follow-up for each merchandiser (Dec 2026).
 *  Every morning, each merchandiser gets one push listing the items that are within the next 30 days and that they should
 *  go and check: update the quantity and make sure the date is right. "Theirs" = items they scanned themselves, plus
 *  anything in their own department and branch. An item is left alone for 2 days after its quantity was last updated
 *  (or after it was added), so updating quietly stops the nagging. Expired items stay on the list until they are pulled. */
const FOLLOWUP_WINDOW_DAYS = 30, FOLLOWUP_REPEAT_DAYS = 2;
const beirutDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Beirut" }).format(d);   // YYYY-MM-DD
const dayNum = (ymd) => Math.round(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) / 86400000);
function lastQtyTouch(item) {
  let best = item.createdAt || "";
  (Array.isArray(item.history) ? item.history : []).forEach((h) => { if (h && h.action === "qty_updated" && String(h.at || "") > best) best = h.at; });
  return best;
}
/** Pure helper (easy to test): the items a merchandiser should follow up today, soonest first. */
function followUpItems(user, items, now) {
  const today = dayNum(beirutDay(now));
  return items.filter((d) => {
    if (!d.expiryDate || d.status === "deleted" || d.deleteRequestPending) return false;
    if (d.status && d.status !== "active") return false;
    const mine = (d.createdBy && d.createdBy.userId === user.id) ||
      (d.company === user.company && user.department && d.category === user.department);
    if (!mine) return false;
    const left = dayNum(d.expiryDate) - today;
    if (left > FOLLOWUP_WINDOW_DAYS) return false;
    const touched = lastQtyTouch(d);
    if (touched && today - dayNum(beirutDay(new Date(touched))) < FOLLOWUP_REPEAT_DAYS) return false;
    return true;
  }).map((d) => Object.assign({}, d, { daysLeft: dayNum(d.expiryDate) - today }))
    .sort((a, b) => a.daysLeft - b.daysLeft);
}
async function merchandiserExpiryFollowUp() {
  const users = (await db.collection("users").where("role", "==", "merchandiser").get()).docs
    .map((x) => Object.assign({ id: x.id }, x.data())).filter((u) => !u.disabled);
  if (!users.length) return;
  const items = (await db.collection("expiry_items").where("status", "==", "active").get()).docs.map((x) => x.data());
  const now = new Date();
  const when = (n) => n < 0 ? "منتهي" : n === 0 ? "بينتهي اليوم" : "باقي " + n + " يوم";
  for (const u of users) {
    const list = followUpItems(u, items, now);
    if (!list.length) continue;
    const tokens = await getTokens({ userId: u.id });
    if (!tokens.length) continue;
    const lines = list.slice(0, 6).map((p) => `• ${p.productName || p.barcode || "منتج"} — ${when(p.daysLeft)}${p.qty ? " · كمية " + p.qty : ""}`);
    if (list.length > 6) lines.push(`• و${list.length - 6} غيرهن`);
    lines.push("حدّث الكمية وتأكد من التاريخ");
    const expired = list.filter((p) => p.daysLeft <= 0).length;
    const title = expired ? `🔴 ${expired} منتهي/بينتهي اليوم · ${list.length} بحاجة متابعة` : `📦 ${list.length} ${list.length === 1 ? "صنف" : "أصناف"} قرّبو ينتهو — حدّث الكمية`;
    await sendToTokens(tokens, title, lines.join("\n"), { type: "expiry-followup" });
  }
}


/* ===== Morning report + task reminders (Dec 2026) ===== */
function beirutDate(offsetDays) {
  const d = new Date(Date.now() + (offsetDays || 0) * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Beirut" }).format(d);   // yyyy-mm-dd
}
function dayDiff(fromYmd, toYmd) { return Math.round((Date.parse(toYmd + "T00:00:00Z") - Date.parse(fromYmd + "T00:00:00Z")) / 86400000); }
/** Pure: turns the raw lists into the push text. Exported for tests. */
function buildMorningReport({ today, items, pulls, shortages, overstock, tasks, handoversYesterday, shortDatedNew, nowMs }) {
  const pendingPull = new Set((pulls || []).filter((p) => p.status === "open").map((p) => p.itemId));
  const act = (items || []).filter((i) => i.status === "active" && i.expiryDate && !pendingPull.has(i.id))
    .map((i) => dayDiff(today, i.expiryDate)).filter((d) => d <= 45);
  const urgent = act.filter((d) => d <= 15).length;
  const open = (tasks || []).filter((x) => x.status === "open");
  const late = open.filter((x) => x.dueAt && Date.parse(x.dueAt) < (nowMs || Date.now()));
  const lines = [];
  if (late.length) lines.push(`🔴 ${late.length} مهمة متأخرة: ` + late.slice(0, 3).map((x) => `${x.assigneeName || "?"} — ${String(x.title).slice(0, 30)}`).join("، "));
  if (open.length - late.length > 0) lines.push(`📌 ${open.length - late.length} مهمة مفتوحة`);
  if (act.length) lines.push(`⏳ إكسبايري بدو إجراء: ${act.length}${urgent ? ` (منهم ${urgent} أقل من 15 يوم)` : ""}`);
  if (shortDatedNew) lines.push(`⚠️ ${shortDatedNew} ايتم انحطوا وباقي عليهم أقل من شهر`);
  if ((shortages || []).length) lines.push(`🛒 نواقص مفتوحة: ${shortages.length}`);
  if ((overstock || []).length) lines.push(`📦 أوفر ستوك مفتوح: ${overstock.length}`);
  lines.push(`📝 هاندأوفرات أمس: ${handoversYesterday || 0}`);
  const hot = late.length + urgent + (shortDatedNew || 0);
  return { title: hot ? "☀️ تقرير الصبح — في شي بدو انتباه" : "☀️ تقرير الصبح", body: lines.join("\n"), hot };
}
async function morningReport() {
  const today = beirutDate(0), yesterday = beirutDate(-1);
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const [itemsS, pullsS, shortS, overS, taskS, hoS, newS] = await Promise.all([
    db.collection("expiry_items").where("status", "==", "active").get(),
    db.collection("expiry_pulls").where("status", "==", "open").get(),
    db.collection("quick_shortages").where("resolved", "==", false).get(),
    db.collection("overstock_reports").where("resolved", "==", false).get(),
    db.collection("floor_tasks").where("status", "==", "open").get(),
    db.collection("handovers").where("date", "==", yesterday).get(),
    db.collection("expiry_items").where("createdAt", ">=", since).get(),
  ]);
  const r = buildMorningReport({
    today,
    items: itemsS.docs.map((d) => ({ id: d.id, ...d.data() })),
    pulls: pullsS.docs.map((d) => d.data()),
    shortages: shortS.docs, overstock: overS.docs,
    tasks: taskS.docs.map((d) => d.data()),
    handoversYesterday: hoS.size,
    shortDatedNew: newS.docs.filter((d) => d.data().shortDated === true).length,
  });
  const tokens = await getTokens({ role: MANAGER_ROLES });
  console.log("Morning report ->", tokens.length, "devices\n" + r.title + "\n" + r.body);
  await sendToTokens(tokens, r.title, r.body, { type: "morning-report" });
}
/** Every assignee with open tasks gets one push (10:00 and 17:00). */
async function taskReminders() {
  const snap = await db.collection("floor_tasks").where("status", "==", "open").get();
  const by = {};
  snap.docs.forEach((d) => { const x = d.data(); if (!x.assigneeId) return; (by[x.assigneeId] = by[x.assigneeId] || []).push(x); });
  for (const [uid, list] of Object.entries(by)) {
    const late = list.filter((x) => x.dueAt && Date.parse(x.dueAt) < Date.now()).length;
    const tokens = await getTokens({ userId: uid });
    await sendToTokens(tokens, late ? `🔴 عندك ${late} مهمة متأخرة` : `📌 عندك ${list.length} مهمة مفتوحة`, list.slice(0, 3).map((x) => "• " + String(x.title).slice(0, 60)).join("\n"), { type: "task" });
  }
}

module.exports = { morningReport, taskReminders, buildMorningReport, sendDailyExpirySummary, checkExpiry, checkSupervisorReminders, merchandiserReminder, checkExpiryPulls, merchandiserExpiryFollowUp, followUpItems };
