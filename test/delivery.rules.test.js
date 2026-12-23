// Tests for the delivery requests / driver part of firestore.rules (Dec 2026).
// Emulator only — never production. Run with:
//   firebase emulators:exec --only firestore "node test/delivery.rules.test.js"

const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require("@firebase/rules-unit-testing");
const fs = require("fs");

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); console.log("  PASS  " + name); passed++; }
  catch (e) { console.log("  FAIL  " + name + "\n        " + e.message); failed++; }
}

async function main() {
  const env = await initializeTestEnvironment({
    projectId: "floor-link-test",
    firestore: { rules: fs.readFileSync("firestore.rules", "utf8"), host: "127.0.0.1", port: 8080 },
  });

  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc("users/tarek").set({ role: "admin" });
    await db.doc("users/book").set({ role: "delivery", company: "shoppies" });
    await db.doc("users/super1").set({ role: "supervisor" });
    await db.doc("users/drv1").set({ role: "driver", fullName: "علي", company: "shoppies" });
    await db.doc("users/drv2").set({ role: "driver", fullName: "حسن", company: "shoppies" });
    await db.doc("users/drvOff").set({ role: "driver", fullName: "قديم", approved: false });
    await db.doc("catalog/p1").set({ name: "Milk" });
    await db.doc("delivery_customers/96170000000").set({ name: "X" });
    await db.doc("delivery_requests/new1").set({ status: "new", company: "shoppies", driverUid: "", charge: 140000 });
    await db.doc("delivery_requests/taken2").set({ status: "taken", company: "shoppies", driverUid: "" });
    await db.doc("delivery_requests/new2").set({ status: "new", company: "shoppies", driverUid: "", charge: 140000 });
    await db.doc("delivery_requests/taken1").set({ status: "taken", company: "shoppies", driverUid: "", charge: 140000, invoiceAmount: 500000 });
    await db.doc("delivery_requests/out1").set({ status: "out", company: "shoppies", driverUid: "drv1", driverName: "علي", charge: 140000 });
    await db.doc("delivery_requests/out2").set({ status: "out", company: "shoppies", driverUid: "drv2", driverName: "حسن", charge: 140000 });
    await db.doc("driver_locations/drv1").set({ lat: 34.45, lng: 35.81 });
    await db.doc("users/drvOmar").set({ role: "driver", fullName: "عمر", company: "omar_abrin" });
    await db.doc("delivery_board/shoppies").set({ week: [{ uid: "drv1", name: "علي", n: 3 }] });
    await db.doc("delivery_board_me/drv1").set({ week: { n: 3 } });
    await db.doc("delivery_board_me/drv2").set({ week: { n: 1 } });
  });

  const as = (uid, claims) => env.authenticatedContext(uid, claims || {}).firestore();
  const manager = as("tarek", { role: "admin" });
  const book = as("book");
  const employee = as("super1");
  const d1 = as("drv1");
  const d2 = as("drv2");
  const dOff = as("drvOff");
  const anon = env.unauthenticatedContext().firestore();

  console.log("\ndrivers leaderboard");
  const dOmar = as("drvOmar");
  await check("driver reads his own store's top three", async () => { await assertSucceeds(d2.doc("delivery_board/shoppies").get()); });
  await check("driver of another store cannot read it", async () => { await assertFails(dOmar.doc("delivery_board/shoppies").get()); });
  await check("driver reads his own numbers", async () => { await assertSucceeds(d2.doc("delivery_board_me/drv2").get()); });
  await check("driver cannot read another driver's numbers", async () => { await assertFails(d2.doc("delivery_board_me/drv1").get()); });
  await check("nobody writes the board from an app", async () => {
    await assertFails(d1.doc("delivery_board/shoppies").set({ week: [] }));
    await assertFails(d1.doc("delivery_board_me/drv1").set({ week: { n: 99 } }));
    await assertFails(book.doc("delivery_board/shoppies").set({ week: [] }));
  });
  await check("other staff cannot read drivers' numbers", async () => { await assertFails(employee.doc("delivery_board_me/drv1").get()); });
  await check("cash book sets a driver's main shift", async () => { await assertSucceeds(book.doc("delivery_driver_shift/drv1").set({ mainShift: "ليل", company: "shoppies", name: "علي", at: "t" })); });
  await check("main shift only morning, night or all", async () => { await assertFails(book.doc("delivery_driver_shift/drv1").set({ mainShift: "x" })); });
  await check("drivers cannot set main shifts or errands", async () => {
    await assertFails(d1.doc("delivery_driver_shift/drv1").set({ mainShift: "" }));
    await assertFails(d1.doc("delivery_driver_shift/drv1").set({ errand: "" }, { merge: true }));
  });
  await check("cash book sends a driver on an errand (and ends it)", async () => {
    await assertSucceeds(book.doc("delivery_driver_shift/drv2").set({ errand: "2026-12-23T19:00:00Z", company: "shoppies" }, { merge: true }));
    await assertSucceeds(book.doc("delivery_driver_shift/drv2").set({ errand: "" }, { merge: true }));
    await assertFails(book.doc("delivery_driver_shift/drv2").set({ errand: true }, { merge: true }));
  });
  await check("a driver reads his own errand only", async () => {
    await assertSucceeds(d1.doc("delivery_driver_shift/drv1").get());
    await assertFails(d2.doc("delivery_driver_shift/drv1").get());
  });
  await check("other staff cannot set main shifts", async () => { await assertFails(employee.doc("delivery_driver_shift/drv1").set({ mainShift: "" })); });

  console.log("\ndelivery_requests: phone and cash book (role delivery)");
  await check("phone creates a new request", async () => {
    await assertSucceeds(book.doc("delivery_requests/a1").set({ status: "new", company: "shoppies", driverUid: "", charge: 140000 }));
  });
  await check("phone cannot create an already-taken request", async () => {
    await assertFails(book.doc("delivery_requests/a2").set({ status: "out", company: "shoppies", driverUid: "drv1" }));
  });
  await check("cash book reads and takes a request", async () => {
    await assertSucceeds(book.doc("delivery_requests/new1").get());
    await assertSucceeds(book.doc("delivery_requests/new1").update({ status: "taken", invoiceAmount: 300000 }));
  });
  await check("cash book lists the company's open requests", async () => {
    await assertSucceeds(book.collection("delivery_requests").where("company", "==", "shoppies").get());
  });
  await check("cash book cannot delete", async () => { await assertFails(book.doc("delivery_requests/out1").delete()); });
  await check("other employees cannot read or write requests", async () => {
    await assertFails(employee.doc("delivery_requests/new1").get());
    await assertFails(employee.doc("delivery_requests/b1").set({ status: "new" }));
  });
  await check("signed-out cannot read requests", async () => { await assertFails(anon.doc("delivery_requests/new1").get()); });
  await check("manager reads and deletes", async () => {
    await assertSucceeds(manager.doc("delivery_requests/out2").get());
    await assertSucceeds(manager.doc("delivery_requests/a1").delete());
  });

  console.log("\ndelivery_requests: driver");
  await check("driver reads a taken request (scanned QR)", async () => { await assertSucceeds(d1.doc("delivery_requests/taken1").get()); });
  await check("driver cannot read a new request or another driver's order", async () => {
    await assertFails(d1.doc("delivery_requests/new2").get());
    await assertFails(d1.doc("delivery_requests/out2").get());
  });
  await check("driver lists only own orders", async () => {
    await assertSucceeds(d1.collection("delivery_requests").where("driverUid", "==", "drv1").where("status", "==", "out").get());
    await assertFails(d1.collection("delivery_requests").where("status", "==", "out").get());
  });
  await check("driver cannot take it in someone else's name", async () => {
    await assertFails(d1.doc("delivery_requests/taken1").update({ status: "out", driverUid: "drv2", driverName: "حسن", outAt: "t" }));
  });
  await check("driver cannot change the charge while taking it", async () => {
    await assertFails(d1.doc("delivery_requests/taken1").update({ status: "out", driverUid: "drv1", driverName: "علي", outAt: "t", charge: 1 }));
  });
  await check("driver takes the scanned order", async () => {
    await assertSucceeds(d1.doc("delivery_requests/taken1").update({ status: "out", driverUid: "drv1", driverName: "علي", outAt: "t" }));
  });
  await check("second driver cannot take it after", async () => {
    await assertFails(d2.doc("delivery_requests/taken1").update({ status: "out", driverUid: "drv2", driverName: "حسن", outAt: "t" }));
  });
  await check("driver cannot deliver another driver's order", async () => {
    await assertFails(d1.doc("delivery_requests/out2").update({ status: "delivered", deliveredAt: "t" }));
  });
  await check("driver cannot change the invoice when delivering", async () => {
    await assertFails(d1.doc("delivery_requests/out1").update({ status: "delivered", deliveredAt: "t", invoiceAmount: 0 }));
  });
  await check("driver marks own order delivered", async () => {
    await assertSucceeds(d1.doc("delivery_requests/out1").update({ status: "delivered", deliveredAt: "t", deliveredLat: 1, deliveredLng: 2 }));
  });
  await check("driver cannot create or delete requests", async () => {
    await assertFails(d1.doc("delivery_requests/c1").set({ status: "new" }));
    await assertFails(d1.doc("delivery_requests/out1").delete());
  });
  await check("driver waiting for approval can do nothing", async () => {
    await assertFails(dOff.doc("delivery_requests/taken2").get());
  });

  console.log("\ninvoice photos");
  const img = "data:image/jpeg;base64," + "A".repeat(40000);
  await check("driver notes the photo on own order only", async () => {
    await assertSucceeds(d2.doc("delivery_requests/out2").update({ photoAt: "t" }));
    await assertFails(d1.doc("delivery_requests/out2").update({ photoAt: "t" }));
    await assertFails(d2.doc("delivery_requests/out2").update({ photoAt: "t", charge: 1 }));
    // asks to the shop: only callReqAt / arrivedAt, only on his own out order, only text
    await assertSucceeds(d2.doc("delivery_requests/out2").update({ callReqAt: "2026-12-20T00:00:00Z" }));
    await assertSucceeds(d2.doc("delivery_requests/out2").update({ arrivedAt: "2026-12-20T00:01:00Z" }));
    await assertFails(d1.doc("delivery_requests/out2").update({ callReqAt: "t" }));
    await assertFails(d2.doc("delivery_requests/out2").update({ callReqAt: "t", phone: "1" }));
    await assertFails(d2.doc("delivery_requests/out2").update({ callDoneAt: "t" }));
    await assertFails(d2.doc("delivery_requests/out2").update({ arrivedAt: 5 }));
    await assertSucceeds(d2.doc("delivery_requests/out2").update({ seenAt: "2026-12-23T17:00:00Z" }));
    await assertFails(d1.doc("delivery_requests/out2").update({ seenAt: "t" }));
    await assertFails(d2.doc("delivery_requests/out2").update({ seenAt: 1 }));
  });
  await check("driver adds the photo of own order", async () => {
    await assertSucceeds(d2.doc("delivery_photos/out2").set({ img, driverUid: "drv2", driverName: "حسن", company: "shoppies", at: "t", code: "out2" }));
  });
  await check("driver cannot add a photo to another driver's order or in another name", async () => {
    await assertFails(d1.doc("delivery_photos/out2").set({ img, driverUid: "drv1", at: "t" }));
    await assertFails(d1.doc("delivery_photos/x9").set({ img, driverUid: "drv2", at: "t" }));
  });
  await check("photo too big is refused", async () => {
    await assertFails(d2.doc("delivery_photos/out2b").set({ img: "A".repeat(260000), driverUid: "drv2", at: "t" }));
  });
  await check("nobody changes a photo; manager deletes", async () => {
    await assertFails(d2.doc("delivery_photos/out2").update({ img: "x" }));
    await assertFails(book.doc("delivery_photos/out2").update({ img: "x" }));
    await assertFails(book.doc("delivery_photos/out2").delete());
  });
  await check("cash book and manager see the photo; others do not", async () => {
    await assertSucceeds(book.doc("delivery_photos/out2").get());
    await assertSucceeds(manager.doc("delivery_photos/out2").get());
    await assertSucceeds(d2.doc("delivery_photos/out2").get());
    await assertFails(d1.doc("delivery_photos/out2").get());
    await assertFails(employee.doc("delivery_photos/out2").get());
  });

  console.log("\ndriver: nothing else in Floor Link");
  await check("driver cannot read the catalog, customers or other accounts", async () => {
    await assertFails(d1.doc("catalog/p1").get());
    await assertFails(d1.doc("delivery_customers/96170000000").get());
    await assertFails(d1.doc("users/super1").get());
  });
  await check("driver reads own account", async () => { await assertSucceeds(d1.doc("users/drv1").get()); });
  await check("driver cannot make himself a manager", async () => {
    await assertFails(d1.doc("users/drv1").update({ role: "admin" }));
  });
  await check("driver cannot write the catalog", async () => { await assertFails(d1.doc("catalog/p2").set({ name: "x" })); });

  console.log("\ndriver_locations");
  await check("driver writes own location", async () => {
    await assertSucceeds(d1.doc("driver_locations/drv1").set({ lat: 34.4, lng: 35.8, at: "t" }));
  });
  await check("driver cannot write or read another driver's location", async () => {
    await assertFails(d1.doc("driver_locations/drv2").set({ lat: 1, lng: 1 }));
    await assertFails(d2.doc("driver_locations/drv1").get());
  });
  await check("manager and cash book read locations", async () => {
    await assertSucceeds(manager.doc("driver_locations/drv1").get());
    await assertSucceeds(book.doc("driver_locations/drv1").get());
  });
  await check("other employees cannot read locations", async () => { await assertFails(employee.doc("driver_locations/drv1").get()); });

  console.log("\nexisting staff unchanged");
  await check("employee still reads catalog", async () => { await assertSucceeds(employee.doc("catalog/p1").get()); });

  await env.cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
