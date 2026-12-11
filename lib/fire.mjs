// Firestore access with the Firebase service account from the FIREBASE_SERVICE_ACCOUNT secret.
import admin from "firebase-admin";

let db;
export function getDb() {
  if (db) return db;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is missing.");
  const cred = JSON.parse(raw);
  admin.initializeApp({ credential: admin.credential.cert(cred), projectId: cred.project_id });
  db = admin.firestore();
  return db;
}

// Documents store their payload as a JSON string in a "json" field.
export async function getJson(path, fallback) {
  const snap = await getDb().doc(path).get();
  if (!snap.exists) return fallback;
  const v = snap.get("json");
  return v ? JSON.parse(v) : fallback;
}

export async function setJson(path, value) {
  await getDb().doc(path).set({ json: JSON.stringify(value), updated: new Date().toISOString() });
}
