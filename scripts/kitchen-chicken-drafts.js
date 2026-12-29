// Kitchen OS — makes DRAFT recipes for Tarek's 10 chicken products (29 Dec 2026).
// Only the main chicken cut is filled (10 kg, as the batch basis). Marinade, steps and how much comes out are left
// EMPTY for Tarek / the chef to fill — nothing is invented. Drafts are not approved: only the owner approves.
// Safe to run twice: existing recipes (ids chk_*) and existing cuts are kept.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const now = () => Date.now();

const CUTS = {
  breast: { re: /صدر|سفين|اسفين|إسفين/, ar: "صدر دجاج (سفينة)", en: "Chicken breast" },
  leg: { re: /فخ/, ar: "فخاد دجاج", en: "Chicken legs" },
  wing: { re: /جوانح|جناح|جانح/, ar: "جوانح دجاج", en: "Chicken wings" },
  drum: { re: /دبوس/, ar: "دبوس دجاج", en: "Chicken drumsticks" },
  thigh: { re: /ورك/, ar: "ورك دجاج", en: "Chicken thighs" },
  liver: { re: /سودا|سودة|كبد/, ar: "سودا دجاج", en: "Chicken livers" },
};
const PRODUCTS = [
  ["taouk_white", "طاووق أبيض", "White taouk", "breast"], ["taouk_red", "طاووق أحمر", "Red taouk", "breast"],
  ["wings", "جوانح متبّلة", "Marinated wings", "wing"], ["legs", "فخاد متبّلة", "Marinated legs", "leg"],
  ["drums", "دبوس متبّل", "Marinated drumsticks", "drum"], ["thighs", "ورك متبّل", "Marinated thighs", "thigh"],
  ["fajita", "فاهيتا", "Fajita", "breast"], ["escalope", "اسكالوب", "Escalope", "breast"],
  ["crispy", "كريسبي", "Crispy", "breast"], ["livers", "سودا", "Chicken livers", "liver"],
];

(async () => {
  const owners = await db.collection("kitchen_members").where("role", "==", "owner").get();
  const me = owners.empty ? "script" : owners.docs[0].id;
  const ings = (await db.collection("kitchen_ingredients").get()).docs
    .filter((d) => !d.id.startsWith("test_") && !d.data().test && d.data().kind !== "supply");
  const cutId = {};
  for (const [k, c] of Object.entries(CUTS)) {
    const hit = ings.find((d) => c.re.test(d.data().name_ar || "") && !/متبل|متبّل|طاووق|مطحون|مفروم/.test(d.data().name_ar || ""));
    if (hit) { cutId[k] = hit.id; console.log("cut found:", c.ar, "→", hit.data().name_ar); continue; }
    const id = "chk_" + k;
    await db.collection("kitchen_ingredients").doc(id).set({ name_ar: c.ar, name_en: c.en, unit: "g", kind: "ingredient", cleanable: true, updatedAt: now(), updatedBy: me }, { merge: true });
    cutId[k] = id; console.log("cut created:", c.ar);
  }
  for (const [key, ar, en, cut] of PRODUCTS) {
    const rref = db.collection("kitchen_recipes").doc("chk_" + key);
    if ((await rref.get()).exists) { console.log("kept (already there):", ar); continue; }
    const ing = (await db.collection("kitchen_ingredients").doc(cutId[cut]).get()).data();
    const t = now();
    const b = db.batch();
    b.set(rref, { name_ar: ar, name_en: en, category: "", kind: "final", section: "chicken", photo: "", officialVersion: null, latestVersion: 1, draftVersion: 1, pendingVersion: null, createdAt: t, createdBy: me, updatedAt: t });
    b.set(rref.collection("versions").doc("1"), {
      n: 1, status: "draft", proposedBy: me, proposedByName: "مسودة جاهزة (Claude)", proposedAt: t, updatedAt: t,
      lines: [{ type: "ingredient", refId: cutId[cut], name: ing.name_ar, qty: 10000, unit: "g" }],
      steps: [], yield: { qty: 0, unit: "kg", pieceWeight: null }, quality: [], storage: { location: "fridge", shelfLife: "" }, resultPhoto: "",
      reason: "مسودة: عبّوا التتبيلة وقديش بيطلع، وبعدين اعتمدها",
    });
    await b.commit();
    console.log("draft made:", ar);
  }
  console.log("done");
})().catch((e) => { console.error(e); process.exit(1); });
