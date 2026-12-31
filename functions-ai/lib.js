// Floor Link — AI helpers (Dec 2026). Pure functions (no Firebase) so they can be unit-tested.
// The AI only WRITES TEXT / SUGGESTIONS. It never changes data by itself: the manager approves every task.

const MODEL = "claude-haiku-5-5";          // cheapest model; text only
const API_URL = "https://api.anthropic.com/v1/messages";

/** One Claude call. Returns the text. Throws on HTTP errors. fetchImpl is injectable for tests. */
async function callClaude({ apiKey, system, prompt, maxTokens = 1200, fetchImpl = fetch, model = MODEL }) {
  const res = await fetchImpl(API_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt }] }),
  });
  if (!res.ok) throw new Error("Claude API " + res.status + ": " + (await res.text()).slice(0, 300));
  const j = await res.json();
  const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  return { text, usage: j.usage || {} };
}

/** Pull the first {...} JSON object out of a model answer (handles ```json fences). */
function parseJsonLoose(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

const cut = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
function topCounts(arr, n) {
  const m = {};
  arr.filter(Boolean).forEach((k) => { m[k] = (m[k] || 0) + 1; });
  return Object.entries(m).sort((x, y) => y[1] - x[1]).slice(0, n || 5).map(([name, count]) => ({ name, count }));
}
const dayDiff = (from, to) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);

/** Turns the last 7 days of raw records into plain numbers. The AI only explains these numbers; it computes nothing. */
function buildWeeklyFacts({ today, handovers, expiryNew, expiryActive, shortages, overstock, tasks, merchVisits, nowMs }) {
  const now = nowMs || Date.now();
  const rep2 = (arr) => topCounts(arr, 6).filter((x) => x.count >= 2);
  const bad = (handovers || []).filter((h) => h.status === "issues");
  const tk = tasks || [];
  const doneT = tk.filter((x) => x.status === "done");
  const lateOpen = tk.filter((x) => x.status === "open" && x.dueAt && Date.parse(x.dueAt) < now);
  return {
    handovers: { total: (handovers || []).length, withIssues: bad.length, issuesByPerson: topCounts(bad.map((h) => h.outgoingName), 5), notReviewed: (handovers || []).filter((h) => !h.managerReviewed).length },
    expiry: {
      scanned: (expiryNew || []).length,
      shortDatedScanned: (expiryNew || []).filter((i) => i.shortDated).length,
      shortDatedByPerson: topCounts((expiryNew || []).filter((i) => i.shortDated).map((i) => i.createdBy && i.createdBy.fullName), 5),
      repeatedProducts: rep2((expiryNew || []).map((i) => i.productName)),
      activeUnder15Days: (expiryActive || []).filter((i) => i.expiryDate && dayDiff(today, i.expiryDate) <= 15).length,
    },
    shortages: { reported: (shortages || []).length, repeatedItems: rep2((shortages || []).map((s) => s.item)), stillOpen: (shortages || []).filter((s) => !s.resolved).length },
    overstock: { reported: (overstock || []).length, repeatedItems: rep2((overstock || []).map((s) => s.item)), stillOpen: (overstock || []).filter((s) => !s.resolved).length },
    tasks: { created: tk.length, done: doneT.length, overdueNow: lateOpen.length, overdueByPerson: topCounts(lateOpen.map((x) => x.assigneeName), 5) },
    merchVisits: (merchVisits || []).length,
  };
}

const SYS = "إنت محلل عمليات لسوبرماركت (شوبيز والحاج عمر) بلبنان. بتكتب بالعربي اللبناني، قصير ومباشر. بتستعمل الأرقام المعطاة فقط، ما بتخترع أرقام ولا أسماء. إذا الداتا قليلة قول هيك. ما بتلوم حدا بشكل شخصي: بتذكر الملاحظة كحقيقة وبتقترح خطوة.";

function weeklyPrompt(facts) {
  return "هي أرقام آخر 7 أيام (JSON):\n" + JSON.stringify(facts) +
    "\n\nاكتب تحليل أسبوعي للمدير. جاوب بـ JSON فقط، بدون أي كلام برّا، بهالشكل:\n" +
    '{"summary":"جملتين أو تلاتة بالأكتر عن شو صار هالأسبوع","highlights":[{"label":"اسم قصير","value":"الرقم","note":"شو معناه بجملة قصيرة"}],"actions":["خطوة عملية واضحة"]}\n' +
    "الشروط: highlights من 4 لـ 7 صفوف بالأكتر وبس الأهم. actions من 2 لـ 4. كل شي قصير. استعمل بس الأرقام والأسماء اللي بالـ JSON.";
}

/** Validates the weekly answer so a bad answer can never break the app. */
function cleanWeekly(obj) {
  if (!obj || typeof obj !== "object") return null;
  const hl = Array.isArray(obj.highlights) ? obj.highlights.slice(0, 7).map((h) => ({ label: cut(h && h.label, 40), value: cut(h && h.value, 30), note: cut(h && h.note, 140) })).filter((h) => h.label) : [];
  const ac = Array.isArray(obj.actions) ? obj.actions.slice(0, 4).map((x) => cut(x, 160)).filter(Boolean) : [];
  const summary = cut(obj.summary, 500);
  if (!summary && !hl.length) return null;
  return { summary, highlights: hl, actions: ac };
}

const STAFF_ROLES_EXCLUDED = new Set(["admin", "manager", "viewer", "kitchen"]);
function staffList(users) {
  return (users || []).filter((u) => !u.disabled && u.approved !== false && !STAFF_ROLES_EXCLUDED.has(u.role))
    .map((u) => ({ id: u.id, name: cut(u.fullName || u.username, 40), role: u.role || "", company: u.company || "" }));
}

/** Everything that might deserve a task, each with a stable ref the AI must echo back. */
function buildCandidates({ today, shortages, overstock, expiryActive, expirePulls, handovers, tasks }) {
  const REF_OF = { shortage: "sh", overstock: "os", expiry: "ex", note: "ho" };   // app task.source -> candidate ref prefix
  const hasTask = new Set((tasks || []).filter((t) => t.status === "open" && t.sourceId && REF_OF[t.source]).map((t) => REF_OF[t.source] + ":" + t.sourceId));
  const pulled = new Set((expirePulls || []).filter((p) => p.status === "open").map((p) => p.itemId));
  const out = [];
  (shortages || []).filter((s) => !s.resolved).forEach((s) => out.push({ ref: "sh:" + s.id, kind: "نقص", text: cut(s.item, 80), company: s.company || "", by: cut(s.fullName || s.submittedByName, 30) }));
  (overstock || []).filter((s) => !s.resolved).forEach((s) => out.push({ ref: "os:" + s.id, kind: "أوفر ستوك", text: cut(s.item, 80) + (s.qty ? " — كمية " + cut(s.qty, 12) : ""), company: s.company || "", by: cut(s.fullName, 30) }));
  (expiryActive || []).filter((i) => i.expiryDate && !pulled.has(i.id)).map((i) => ({ i, d: dayDiff(today, i.expiryDate) })).filter((x) => x.d <= 15).sort((a, b) => a.d - b.d).slice(0, 15)
    .forEach((x) => out.push({ ref: "ex:" + x.i.id, kind: "إكسبايري", text: cut(x.i.productName, 80) + " — باقي " + x.d + " يوم" + (x.i.qty != null ? " — كمية " + cut(x.i.qty, 10) : ""), company: x.i.company || "", by: cut(x.i.createdBy && x.i.createdBy.fullName, 30) }));
  (handovers || []).filter((h) => h.status === "issues" && !h.managerReviewed).slice(0, 10).forEach((h) => {
    const bits = ["cash", "inventory", "cleanliness", "omar"].filter((k) => h[k] && h[k].status === "issue").map((k) => k + (h[k].notes ? ": " + cut(h[k].notes, 60) : ""));
    if (h.pending && h.pending.urgent) bits.push("urgent: " + cut(h.pending.notes, 60));
    out.push({ ref: "ho:" + h.id, kind: "هاندأوفر فيه مشاكل", text: bits.join(" | ") || "مشاكل بالفحص", company: h.company || "", by: cut(h.outgoingName, 30) });
  });
  return out.filter((c) => !hasTask.has(c.ref)).slice(0, 40);
}

function suggestPrompt(candidates, staff) {
  return "الموظفين (JSON):\n" + JSON.stringify(staff) + "\n\nمواضيع مفتوحة بدها متابعة (JSON):\n" + JSON.stringify(candidates) +
    "\n\nاقترح مهام عملية قصيرة للمدير ليعطيها لموظفين. جاوب بـ JSON فقط:\n" +
    '{"tasks":[{"ref":"نفس الـ ref من اللايحة","title":"المهمة بجملة قصيرة وواضحة بالأمر","assigneeId":"id موظف من لايحة الموظفين","dueDays":0,"reason":"ليش بجملة قصيرة"}]}\n' +
    "الشروط: 8 مهام بالأكتر، الأهم أولاً. ادمج المواضيع المتشابهة بمهمة وحدة (ref واحد منهم). اختار الموظف من نفس الشركة (company) إذا بتقدر، وحسب دوره. dueDays من 0 لـ 7 (0 = اليوم). إذا ما في شي يستاهل رجّع tasks فاضية. ما تخترع ref أو id.";
}

/** Drop anything the model invented (unknown ref/assignee), clamp the rest. */
function cleanSuggestions(obj, candidates, staff) {
  const refs = new Map(candidates.map((c) => [c.ref, c])), ids = new Map(staff.map((s) => [s.id, s]));
  const seen = new Set(), out = [];
  (obj && Array.isArray(obj.tasks) ? obj.tasks : []).forEach((t) => {
    if (!t || out.length >= 8) return;
    const c = refs.get(t.ref), u = ids.get(t.assigneeId);
    if (!c || !u || seen.has(t.ref)) return;
    const title = cut(t.title, 140); if (!title) return;
    seen.add(t.ref);
    out.push({ ref: t.ref, title, assigneeId: u.id, assigneeName: u.name, company: u.company || c.company || "", dueDays: Math.max(0, Math.min(7, parseInt(t.dueDays, 10) || 0)), reason: cut(t.reason, 140), sourceKind: t.ref.split(":")[0], sourceId: t.ref.slice(t.ref.indexOf(":") + 1) });
  });
  return out;
}

module.exports = { MODEL, callClaude, parseJsonLoose, buildWeeklyFacts, weeklyPrompt, cleanWeekly, staffList, buildCandidates, suggestPrompt, cleanSuggestions, SYS, dayDiff };
