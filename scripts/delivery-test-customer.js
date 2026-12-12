// Delivery customers — one TEST customer for the Al-Hajj Omar Abrin phone.
//   node delivery-test-customer.js load  → adds "زبون تست" (company omar_abrin, test: true)
//   node delivery-test-customer.js clear → deletes only that test customer
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const ID = "96100000001";
(async () => {
  const ref = db.collection("delivery_customers").doc(ID);
  if (process.argv[2] === "clear") { await ref.delete(); console.log("deleted test customer"); return; }
  await ref.set({ phone: ID, name: "زبون تست (عبرين)", lat: 34.2715, lng: 35.7255, company: "omar_abrin", source: "test", test: true, updatedAt: new Date().toISOString() });
  console.log("added test customer", ID);
})().catch((e) => { console.error(e); process.exit(1); });
