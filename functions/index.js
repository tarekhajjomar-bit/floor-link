// Floor Link — instant voice-message push (Oct 2026).
// The GitHub cron that sends the other notifications runs only every few hours, so voice
// messages get their own Cloud Functions:
//   1) the moment a voice message is created -> push to every recipient;
//   2) every 5 minutes -> push again (every 10 min, up to 5 more times, for 24 h) to whoever
//      has not listened yet.
const admin = require("firebase-admin");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");

admin.initializeApp();
const db = admin.firestore();
const REGION = "europe-west1"; // next to the Firestore database (eur3)
setGlobalOptions({ region: REGION, maxInstances: 5 });

const MAX_REMINDERS = 5, REMIND_EVERY_MS = 10 * 60 * 1000, WINDOW_MS = 24 * 3600 * 1000;

async function tokensFor(userIds) {
  const newest = {};
  for (let i = 0; i < userIds.length; i += 10) {
    const snap = await db.collection("fcm_tokens").where("userId", "in", userIds.slice(i, i + 10)).get();
    snap.docs.forEach((d) => {
      const x = d.data();
      if (!x.token) return;
      const cur = newest[x.userId];
      if (!cur || String(x.updatedAt || "") > String(cur.updatedAt || "")) newest[x.userId] = x;
    });
  }
  return Object.values(newest).map((x) => x.token);
}

async function push(userIds, title, body, id) {
  const tokens = await tokensFor(userIds);
  if (!tokens.length) return 0;
  const res = await admin.messaging().sendEachForMulticast({
    notification: { title, body },
    data: { type: "voice", id },
    tokens,
  });
  await Promise.all(res.responses.map((r, i) => {
    const c = r.error && r.error.code;
    if (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token") {
      return db.collection("fcm_tokens").where("token", "==", tokens[i]).get().then((q) => Promise.all(q.docs.map((d) => d.ref.delete()))).catch(() => {});
    }
  }));
  return res.successCount;
}

// Number shown on the app icon: unread messages for an employee (their thread), or the sum over all threads for the manager.
async function chatBadge(staffUid) {
  try {
    if (staffUid) { const t = await db.doc(`chats/${staffUid}`).get(); return (t.exists && t.data().unreadStaff) || 0; }
    const all = await db.collection("chats").where("unreadManager", ">", 0).get();
    return all.docs.reduce((a, x) => a + (x.data().unreadManager || 0), 0);
  } catch (e) { return 0; }
}
const beirutHourNow = () => Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Beirut", hour: "numeric", hour12: false })) % 24;

// Re-push every 30 minutes (not 23:00–07:00 Beirut, for up to 24 h) until the employee opens the manager's message.
exports.chatReminders = onSchedule("every 10 minutes", async () => {
  const h = beirutHourNow();
  if (h >= 23 || h < 7) return;
  const snap = await db.collection("chats").where("unreadStaff", ">", 0).get();
  const now = Date.now();
  for (const doc of snap.docs) {
    const d = doc.data();
    if (d.lastFrom !== "manager") continue;
    const last = new Date(d.lastAt || 0).getTime();
    if (now - last < 30 * 60 * 1000 || now - last > 24 * 3600 * 1000) continue;
    if (now - (d.lastRemindAt || 0) < 30 * 60 * 1000) continue;
    const tokens = await tokensFor([doc.id]);
    if (tokens.length) {
      await admin.messaging().sendEachForMulticast({
        data: { type: "chat", id: doc.id, badge: String(d.unreadStaff || 1), title: "🔴 عندك رسالة من الإدارة لسا ما قريتها", body: String(d.lastText || "").slice(0, 140) },
        tokens,
      });
    }
    await doc.ref.update({ lastRemindAt: now });
  }
});

// Floor Link — manager <-> employee chat (Dec 2026): push the other side the moment a message is written.
exports.chatNow = onDocumentCreated("chats/{uid}/messages/{id}", async (event) => {
  const d = event.data.data();
  const uid = event.params.uid;
  let ids;
  if (d.fromRole === "manager") ids = [uid];
  else {
    const snap = await db.collection("users").where("role", "in", ["manager", "admin"]).get();
    ids = snap.docs.map((x) => x.id);
  }
  if (!ids.length) return;
  const tokens = await tokensFor(ids);
  if (!tokens.length) return;
  const title = d.fromRole === "manager" ? "💬 رسالة من الإدارة" : `💬 ${d.fromName || "موظف"}`;
  const body = String(d.text || "").slice(0, 140);
  const badge = await chatBadge(d.fromRole === "manager" ? uid : null);
  const res = await admin.messaging().sendEachForMulticast({
    // data-only on purpose: the service worker then always runs, shows the notification itself and sets the icon badge
    data: { type: "chat", id: event.params.id, badge: String(badge), title, body },
    tokens,
  });
  await Promise.all(res.responses.map((r, i) => {
    const c = r.error && r.error.code;
    if (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token") {
      return db.collection("fcm_tokens").where("token", "==", tokens[i]).get().then((q) => Promise.all(q.docs.map((x) => x.ref.delete()))).catch(() => {});
    }
  }));
});

exports.voiceNow = onDocumentCreated("voice_messages/{id}", async (event) => {
  const d = event.data.data();
  const ids = (d.recipientIds || []).slice(0, 200);
  const sent = await push(ids, "🎙 رسالة صوتية جديدة", `من ${(d.from && d.from.fullName) || "الإدارة"} — افتح Floor Link للسماع`, event.params.id);
  await event.data.ref.update({ notified: true, pushCount: 0, lastPushAt: Date.now(), firstPushOk: sent });
});

exports.voiceReminders = onSchedule("every 5 minutes", async () => {
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const snap = await db.collection("voice_messages").where("createdAt", ">", since).get();
  for (const doc of snap.docs) {
    const d = doc.data();
    if (!d.notified || (d.pushCount || 0) >= MAX_REMINDERS) continue;
    if (Date.now() - (d.lastPushAt || 0) < REMIND_EVERY_MS) continue;
    const heard = d.listened || {};
    const waiting = (d.recipientIds || []).filter((u) => !heard[u]);
    if (!waiting.length) { await doc.ref.update({ pushCount: MAX_REMINDERS }); continue; }
    await push(waiting, "🔴 رسالة صوتية لم تسمعها بعد", `من ${(d.from && d.from.fullName) || "الإدارة"} — افتح Floor Link واسمعها`, doc.id);
    await doc.ref.update({ pushCount: (d.pushCount || 0) + 1, lastPushAt: Date.now() });
  }
});

// Voice messages disappear 24 h after being heard: once every recipient has listened and the last
// listen is more than 24 h old, the message and its audio file are deleted for good. Anything
// older than 30 days goes too (the audio file is removed by the bucket after 30 days anyway).
exports.voiceCleanup = onSchedule("every 60 minutes", async () => {
  const bucket = admin.storage().bucket();
  const snap = await db.collection("voice_messages").get();
  const now = Date.now();
  for (const doc of snap.docs) {
    const d = doc.data(), ids = d.recipientIds || [], L = d.listened || {};
    const allHeard = ids.every((u) => L[u]);
    const last = allHeard ? Math.max(new Date(d.createdAt || 0).getTime(), ...ids.map((u) => new Date(L[u]).getTime() || 0)) : 0;
    const expired = (allHeard && now - last > WINDOW_MS) || now - new Date(d.createdAt || 0).getTime() > 30 * WINDOW_MS;
    if (!expired) continue;
    try {
      const path = decodeURIComponent(((d.url || "").split("/o/")[1] || "").split("?")[0]);
      if (path) await bucket.file(path).delete({ ignoreNotFound: true });
    } catch (e) { console.log("audio delete failed", doc.id, e.message); }
    await doc.ref.delete();
  }
});

// ---- Scheduled notifications on Beirut time (Nov 2026) ----
const N = require("./notify-lib");
const TZ = "Asia/Beirut";
const sched = (name, cron, fn) => { exports[name] = onSchedule({ schedule: cron, timeZone: TZ, timeoutSeconds: 300 }, async () => { await fn(); }); };
sched("expiryCheck", "0 7,16 * * *", N.checkExpiry);
// Pull / discount requests: first push right away, then a reminder every 30 min until the assignee finishes (every 10 min check).
sched("expiryPulls", "every 10 minutes", N.checkExpiryPulls);
sched("merchandiserReminder", "0 10 * * *", N.merchandiserReminder);
sched("supervisorReminder", "0 20 * * *", N.checkSupervisorReminders);
sched("expirySummary", "0 21 * * *", N.sendDailyExpirySummary);
// Dec 2026: reminders to whoever has open tasks (10:00, 17:00).
sched("taskReminders", "0 10,17 * * *", N.taskReminders);
// Jan 2027: fridge temperature rounds. Every 5 minutes: while a round is open, remind the supervisors (0/15/30/45 min) who still
// have fridges to record with a LOUD, different notification (type "fridge"); when the round closes, tell the manager what was missed.
const { fridgeTick } = require("./fridge-lib");
sched("fridgeRounds", "*/5 * * * *", async () => {
  const cfgS = await db.doc("fridge_config/main").get(); if (!cfgS.exists) return;
  const [fS, tS, uS] = await Promise.all([
    db.collection("fridges").get(),
    db.collection("fridge_temps").where("recordedAt", ">=", new Date(Date.now() - 36 * 3600 * 1000)).get(),
    db.collection("users").where("role", "==", "supervisor").get(),
  ]);
  const acts = fridgeTick({
    now: new Date(), cfg: cfgS.data(),
    fridges: fS.docs.map((d) => ({ id: d.id, ...d.data() })),
    temps: tS.docs.map((d) => { const x = d.data(); return { fridgeId: x.fridgeId, at: x.recordedAt.toDate() }; }),
    supervisors: uS.docs.filter((d) => !d.data().disabled && d.data().approved !== false).map((d) => ({ id: d.id, company: d.data().company || "" })),
  });
  for (const a of acts) {
    try { await db.doc("fridge_alerts/" + a.key).create({ at: new Date().toISOString() }); } catch (e) { continue; }   // already sent
    const ids = a.to === "supervisor" ? [a.userId] : await managerIds();
    const tokens = await tokensFor(ids);
    if (!tokens.length) continue;
    // data-only: the service worker shows it as a persistent, vibrating, re-alerting notification (see sw.js "fridge")
    await admin.messaging().sendEachForMulticast({ data: { type: "fridge", id: a.key, title: a.title, body: a.body }, android: { priority: "high" }, tokens });
  }
});
// An out-of-range reading (or a photo that looks old) -> tell the manager at once.
exports.fridgeReading = onDocumentCreated("fridge_temps/{id}", async (event) => {
  const d = event.data.data();
  if (!d || (!d.out && d.photoFresh !== false)) return;
  const ids = await managerIds();
  const t = String(Math.round(d.temp * 10) / 10);
  await pushTo(ids, d.out ? `⚠️ حرارة خارج الحدّ: ${d.fridgeName} = ${t}°` : `📷 صورة قديمة: ${d.fridgeName}`, d.out ? `المسموح ${d.min}° → ${d.max}° · سجّلها ${d.byName || ""}` : `الصورة ما انأخدت هلق · سجّلها ${d.byName || ""}`, "fridge-out", event.params.id);
});
// A task is created -> push its owner at once.
exports.taskNow = onDocumentCreated("floor_tasks/{id}", async (event) => {
  const d = event.data.data();
  if (!d || !d.assigneeId) return;
  await pushTo([d.assigneeId], "📌 مهمة جديدة من المدير", String(d.title || "").slice(0, 140), "task", event.params.id);
});
// Each merchandiser: items of theirs within 30 days to re-count and re-check (skips items updated in the last 2 days).
sched("expiryFollowUp", "0 11 * * *", N.merchandiserExpiryFollowUp);

// ---- Charcuterie chef desk (Dec 2026) ----
// Fridge too warm on the open/close checklist -> the managers.
const CHEF_DEPTS = ["dairy_cheese_selfservice_fridge"];
async function chefIds(company) {
  const snap = await db.collection("users").where("role", "==", "merchandiser").get();
  return snap.docs.filter((x) => CHEF_DEPTS.includes(x.data().department) && x.data().company === company && !x.data().disabled).map((x) => x.id);
}
async function managerIds() {
  const snap = await db.collection("users").where("role", "in", ["manager", "admin"]).get();
  return snap.docs.map((x) => x.id);
}
async function pushTo(ids, title, body, type, id) {
  const tokens = await tokensFor(ids);
  if (!tokens.length) return 0;
  const res = await admin.messaging().sendEachForMulticast({ notification: { title, body }, data: { type, id }, tokens });
  return res.successCount;
}
exports.chefCheckNow = onDocumentCreated("chef_checks/{id}", async (event) => {
  const d = event.data.data();
  if (!d.tempHigh && !d.issues) return;
  const ids = await managerIds();
  if (!ids.length) return;
  if (d.tempHigh) {
    const hot = (d.temps || []).map((x, i) => (x > (d.tempMax || 5) ? `براد ${i + 1}: ${x}°` : null)).filter(Boolean).join("، ");
    await pushTo(ids, `🌡 براد الشركتيه سخن`, `${hot || d.temp + "°"} — ${d.byName || ""}`.slice(0, 140), "chef_check", event.params.id);
  }
  if (d.issues) {
    await pushTo(ids, `🧽 الشيف لقى الشركتيه مش نضيفة الصبح`, `${d.byName || ""}: ${d.note || ""}`.slice(0, 140), "chef_check", event.params.id);
  }
});

// Manager / admin sets a new password for a staff account (Dec 2026).
// For accounts made with a made-up email, where a reset email can never arrive.
// Only signed-in managers/admins can call it; every change is written to admin_actions.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
exports.adminSetPassword = onCall({ cors: true }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const me = await db.doc(`users/${req.auth.uid}`).get();
  const role = me.exists ? me.data().role : "";
  if (!me.exists || me.data().disabled || (role !== "manager" && role !== "admin")) {
    throw new HttpsError("permission-denied", "Only the manager can change passwords.");
  }
  const uid = String((req.data && req.data.uid) || "");
  const password = String((req.data && req.data.password) || "");
  if (!uid || uid === req.auth.uid) throw new HttpsError("invalid-argument", "Pick a staff account.");
  if (password.length < 8 || password.length > 128) throw new HttpsError("invalid-argument", "At least 8 characters.");
  const target = await db.doc(`users/${uid}`).get();
  if (!target.exists) throw new HttpsError("not-found", "No such account.");
  const tRole = target.data().role;
  if (tRole === "admin" && role !== "admin") throw new HttpsError("permission-denied", "Can't change an admin's password.");
  await admin.auth().updateUser(uid, { password });
  await admin.auth().revokeRefreshTokens(uid).catch(() => {});
  await db.collection("admin_actions").add({
    action: "set_password", by: req.auth.uid, target: uid, at: new Date().toISOString(),
  }).catch(() => {});
  return { ok: true };
});
