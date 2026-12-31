// Floor Link — AI helper functions (Dec 2026). Own codebase "ai": deploy ONLY with the workflow
// "Deploy — AI functions only" so it can never replace the main or kitchen functions.
//   aiSuggestTasks  daily 08:00 Beirut  -> writes ai_suggestions (status pending). The manager approves in the app.
//   aiWeeklyReport  Saturday 19:00      -> writes ai_reports + pushes the manager.
//   aiOnRequest     a manager taps "حلّل هلق" in the app -> ai_requests doc -> runs the same jobs.
// Safety: text only (no data changes except its own ai_* docs), daily call cap, and it does nothing
// when ANTHROPIC_API_KEY is not set. The Anthropic account also has its own monthly spending limit.
const admin = require("firebase-admin");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const L = require("./lib");

admin.initializeApp();
const db = admin.firestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 2, timeoutSeconds: 120, memory: "256MiB" });

const DAILY_CALL_CAP = 8;
const beirutDate = (off) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Beirut" }).format(new Date(Date.now() + (off || 0) * 86400000));

/** Counts one call in ai_usage/<day>; false when the daily cap is reached. */
async function takeCall() {
  const ref = db.doc("ai_usage/" + beirutDate(0));
  return db.runTransaction(async (tx) => {
    const n = ((await tx.get(ref)).data() || {}).calls || 0;
    if (n >= DAILY_CALL_CAP) return false;
    tx.set(ref, { calls: n + 1, updatedAt: new Date().toISOString() }, { merge: true });
    return true;
  });
}
const list = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

async function managerTokens() {
  const ms = await db.collection("users").where("role", "in", ["admin", "manager"]).get();
  const ids = ms.docs.filter((d) => !d.data().disabled).map((d) => d.id);
  const newest = {};
  for (let i = 0; i < ids.length; i += 10) {
    const snap = await db.collection("fcm_tokens").where("userId", "in", ids.slice(i, i + 10)).get();
    snap.docs.forEach((d) => { const x = d.data(); if (x.token && (!newest[x.userId] || String(x.updatedAt || "") > String(newest[x.userId].updatedAt || ""))) newest[x.userId] = x; });
  }
  return Object.values(newest).map((x) => x.token);
}
async function pushManagers(title, body, type) {
  const tokens = await managerTokens();
  if (tokens.length) await admin.messaging().sendEachForMulticast({ notification: { title, body }, data: { type }, tokens });
}

function apiKey() {
  const k = process.env.ANTHROPIC_API_KEY;
  if (!k) console.log("AI is OFF: ANTHROPIC_API_KEY is not set.");
  return k || null;
}

async function runSuggest() {
  const key = apiKey(); if (!key) return { skipped: "no key" };
  const today = beirutDate(0), since3 = new Date(Date.now() - 3 * 86400000).toISOString();
  const [sh, os, ex, pulls, ho, tk, us, pend] = await Promise.all([
    db.collection("quick_shortages").where("resolved", "==", false).limit(100).get(),
    db.collection("overstock_reports").where("resolved", "==", false).limit(100).get(),
    db.collection("expiry_items").where("status", "==", "active").get(),
    db.collection("expiry_pulls").where("status", "==", "open").get(),
    db.collection("handovers").where("createdAt", ">=", since3).get(),
    db.collection("floor_tasks").where("status", "==", "open").get(),
    db.collection("users").get(),
    db.collection("ai_suggestions").where("status", "in", ["pending", "dismissed", "approved"]).get(),
  ]);
  const staff = L.staffList(list(us));
  // do not suggest again anything pending, or dismissed/approved in the last 14 days
  const cutoff = new Date(Date.now() - 14 * 86400000).toISOString();
  const pendingRefs = new Set(list(pend).filter((x) => x.status === "pending" || String(x.createdAt || "") >= cutoff).map((x) => x.ref));
  const cands = L.buildCandidates({ today, shortages: list(sh), overstock: list(os), expiryActive: list(ex), expirePulls: list(pulls).map((p) => ({ status: p.status, itemId: p.itemId })), handovers: list(ho), tasks: list(tk) })
    .filter((c) => !pendingRefs.has(c.ref));
  if (!cands.length || !staff.length) return { skipped: "nothing to suggest" };
  if (!(await takeCall())) return { skipped: "daily cap" };
  const { text, usage } = await L.callClaude({ apiKey: key, system: L.SYS, prompt: L.suggestPrompt(cands, staff), maxTokens: 1500 });
  const sugs = L.cleanSuggestions(L.parseJsonLoose(text), cands, staff);
  const batch = db.batch(), now = new Date().toISOString();
  sugs.forEach((s) => batch.set(db.collection("ai_suggestions").doc(), { ...s, status: "pending", createdAt: now }));
  await batch.commit();
  console.log("aiSuggestTasks:", cands.length, "candidates ->", sugs.length, "suggestions; tokens", JSON.stringify(usage));
  if (sugs.length) await pushManagers("🤖 " + sugs.length + " مهام مقترحة", sugs.slice(0, 3).map((s) => "• " + s.title).join("\n"), "ai-suggest");
  return { suggestions: sugs.length };
}

async function runWeekly() {
  const key = apiKey(); if (!key) return { skipped: "no key" };
  const today = beirutDate(0), since = new Date(Date.now() - 7 * 86400000).toISOString();
  const q = (c) => db.collection(c).where("createdAt", ">=", since).get();
  const [ho, exNew, exAct, sh, os, tk, mv] = await Promise.all([q("handovers"), q("expiry_items"), db.collection("expiry_items").where("status", "==", "active").get(), q("quick_shortages"), q("overstock_reports"), q("floor_tasks"), q("merch_visits")]);
  const facts = L.buildWeeklyFacts({ today, handovers: list(ho), expiryNew: list(exNew), expiryActive: list(exAct), shortages: list(sh), overstock: list(os), tasks: list(tk), merchVisits: list(mv) });
  if (!(await takeCall())) return { skipped: "daily cap" };
  const { text, usage } = await L.callClaude({ apiKey: key, system: L.SYS, prompt: L.weeklyPrompt(facts), maxTokens: 1200 });
  const rep = L.cleanWeekly(L.parseJsonLoose(text));
  if (!rep) { console.log("weekly: unusable answer:", String(text).slice(0, 200)); return { skipped: "bad answer" }; }
  await db.collection("ai_reports").doc(today).set({ ...rep, facts, createdAt: new Date().toISOString(), kind: "weekly" });
  console.log("aiWeeklyReport saved; tokens", JSON.stringify(usage));
  await pushManagers("📊 تحليل الأسبوع جاهز", rep.summary.slice(0, 140), "ai-weekly");
  return { saved: today };
}

exports.aiSuggestTasks = onSchedule({ schedule: "0 8 * * *", timeZone: "Asia/Beirut" }, async () => { await runSuggest(); });
exports.aiWeeklyReport = onSchedule({ schedule: "0 19 * * 6", timeZone: "Asia/Beirut" }, async () => { await runWeekly(); });

// A manager taps the button in the app -> a request doc -> run now. Only managers count; the doc is marked done.
exports.aiOnRequest = onDocumentCreated("ai_requests/{id}", async (event) => {
  const ref = event.data.ref, d = event.data.data() || {};
  let result = { skipped: "not allowed" };
  try {
    const u = d.requestedBy ? (await db.doc("users/" + d.requestedBy).get()).data() : null;
    if (u && ["admin", "manager"].includes(u.role) && !u.disabled) {
      result = d.kind === "weekly" ? await runWeekly() : d.kind === "suggest" ? await runSuggest() : { skipped: "unknown kind" };
    }
  } catch (e) { console.error("aiOnRequest failed:", e.message); result = { error: String(e.message).slice(0, 200) }; }
  await ref.set({ status: "done", result, doneAt: new Date().toISOString() }, { merge: true });
});
