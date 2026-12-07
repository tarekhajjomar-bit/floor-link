// Floor Link — instant voice-message push (Oct 2026).
// The GitHub cron that sends the other notifications runs only every few hours, so voice
// messages get their own Cloud Functions:
//   1) the moment a voice message is created -> push to every recipient;
//   2) every 5 minutes -> push again (every 10 min, up to 5 more times, for 24 h) to whoever
//      has not listened yet.
const admin = require("firebase-admin");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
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
        notification: { title: "🔴 عندك رسالة من الإدارة لسا ما قريتها", body: String(d.lastText || "").slice(0, 140) },
        data: { type: "chat", id: doc.id, badge: String(d.unreadStaff || 1) },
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
    notification: { title, body },
    data: { type: "chat", id: event.params.id, badge: String(badge) },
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

// ---- Charcuterie chef desk (Dec 2026) ----
// New customer order -> the chef(s) of that branch; order marked ready -> whoever sent it;
// fridge too warm on the open/close checklist -> the managers.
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
exports.chefOrderNow = onDocumentCreated("chef_orders/{id}", async (event) => {
  const d = event.data.data();
  const ids = (await chefIds(d.company)).filter((x) => x !== d.createdById);
  if (!ids.length) return;
  const when = d.readyAt ? ` — الساعة ${d.readyAt}` : "";
  await pushTo(ids, `🧀 طلبية جديدة: ${d.customer || ""}${when}`, String(d.items || "").slice(0, 140), "chef_order", event.params.id);
});
exports.chefOrderReady = onDocumentUpdated("chef_orders/{id}", async (event) => {
  const b = event.data.before.data(), a = event.data.after.data();
  if (b.status === "ready" || a.status !== "ready" || !a.createdById || a.createdById === a.readyById) return;
  await pushTo([a.createdById], `✅ طلبية ${a.customer || ""} جاهزة`, String(a.items || "").slice(0, 140), "chef_order", event.params.id);
});
exports.chefCheckNow = onDocumentCreated("chef_checks/{id}", async (event) => {
  const d = event.data.data();
  if (!d.tempHigh) return;
  const ids = await managerIds();
  if (!ids.length) return;
  await pushTo(ids, `🌡 براد الشركتيه سخن: ${d.temp}°`, `${d.byName || ""} — ${d.note || ""}`.slice(0, 140), "chef_check", event.params.id);
});
