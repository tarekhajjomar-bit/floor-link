// Deletes invoice photos (delivery_photos) older than 30 days. Touches nothing else.
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
(async () => {
  const cut = new Date(Date.now() - 30 * 864e5).toISOString();
  const q = await db.collection("delivery_photos").where("at", "<", cut).get();
  let n = 0;
  for (const d of q.docs) { await d.ref.delete(); n++; }
  const left = (await db.collection("delivery_photos").count().get()).data().count;
  console.log(`Deleted ${n} photos older than ${cut.slice(0, 10)}; ${left} kept.`);
})().catch((e) => { console.error(e); process.exit(1); });
