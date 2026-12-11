// Web push to the Home Screen app. VAPID keys live in Firestore (private/vapid),
// created on first use, so no key ever has to be copied by hand.
import webpush from "web-push";
import { getDb } from "./fire.mjs";

let ready = false;
export async function initPush() {
  if (ready) return;
  const db = getDb();
  const ref = db.doc("private/vapid");
  let snap = await ref.get();
  if (!snap.exists) {
    const keys = webpush.generateVAPIDKeys();
    try {
      await ref.create(keys);
    } catch {
      // Another job created them first. Use theirs.
    }
    snap = await ref.get();
  }
  const { publicKey, privateKey } = snap.data();
  await db.doc("public/config").set({ vapidPublic: publicKey }, { merge: true });
  webpush.setVapidDetails("https://galaxy-theater-82fac.web.app", publicKey, privateKey);
  ready = true;
}

// Every phone that turned on alerts. data holds { sub, interested, secured, hidden }.
export async function getDevices() {
  const snap = await getDb().collection("devices").get();
  return snap.docs
    .map((d) => {
      let data = {};
      try { data = JSON.parse(d.get("data") || "{}"); } catch {}
      return {
        id: d.id,
        ref: d.ref,
        sub: data.sub || null,
        interested: (data.interested || []).map(Number),
        secured: (data.secured || []).map(Number),
        hidden: (data.hidden || []).map(Number),
      };
    })
    .filter((d) => d.sub && d.sub.endpoint);
}

export async function sendPush(device, payload) {
  await initPush();
  try {
    await webpush.sendNotification(device.sub, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "high" });
    return true;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) {
      await device.ref.delete();
      console.log(`removed expired device ${device.id.slice(0, 6)}`);
    } else {
      console.error(`push failed ${e.statusCode || ""} ${e.body || e.message}`);
    }
    return false;
  }
}
