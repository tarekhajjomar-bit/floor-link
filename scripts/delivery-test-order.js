// Gives a driver one TEST order (marked test), straight on his app: for trying the driver app and tracking.
// It never reaches a delivery book (books only pick up new/taken orders). Usage: node delivery-test-order.js <driverUid>
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
(async () => {
  const uid = process.argv[2];
  const u = await db.doc("users/" + uid).get();
  if (!u.exists || u.data().role !== "driver") throw new Error("not a driver account");
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let code = "T"; for (let i = 0; i < 4; i++) code += A[Math.floor(Math.random() * A.length)];
  const now = new Date().toISOString(), d = u.data();
  await db.doc("delivery_requests/" + code).set({
    code, test: true, source: "test", company: d.company || "shoppies", status: "out",
    name: "زبون تجربة", phone: "", zone: "زون 2", charge: 90000, invoiceAmount: 0,
    lat: 34.4553, lng: 35.8162, createdAt: now, takenAt: now, outAt: now,
    driverUid: uid, driverName: d.fullName || "", changeFor: 0,
  });
  console.log("Test order", code, "for", d.fullName, "(" + (d.company || "") + ")");
})().catch((e) => { console.error(e.message); process.exit(1); });
