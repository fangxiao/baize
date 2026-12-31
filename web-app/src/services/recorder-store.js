/**
 * 操作教程录制本地持久化存储（IndexedDB）
 * 用于保存含高清截图的录制教程，避免 localStorage 5MB 配额限制与重复录制覆盖丢失。
 */

const DB_NAME = "baize_recordings_db";
const DB_VERSION = 1;
const STORE_NAME = "recordings";

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境不支持 IndexedDB"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("无法打开录制存储库"));
  });
}

export async function listSavedRecordings() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function saveRecordingItem(rec) {
  const db = await openDb();
  const now = Date.now();
  const videoBlob = rec.videoBlob instanceof Blob && rec.videoBlob.size > 0 ? rec.videoBlob : null;
  const record = {
    id: rec.id || `rec_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(rec.title || "网页操作教程").trim() || "网页操作教程",
    intro: String(rec.intro || "按以下步骤依次操作即可完成。").trim(),
    createdAt: rec.createdAt || now,
    updatedAt: now,
    stepCount: Array.isArray(rec.steps) ? rec.steps.length : 0,
    coverThumb: rec.steps?.[0]?.annotatedScreenshot || rec.steps?.[0]?.screenshot || "",
    steps: Array.isArray(rec.steps) ? rec.steps : [],
    hasVideo: Boolean(videoBlob),
    videoBlob,
    videoMimeType: videoBlob ? (rec.videoMimeType || videoBlob.type || "video/webm") : "",
    videoDurationSec: Number(rec.videoDurationSec) || 0,
    introAudioBlob: rec.introAudioBlob instanceof Blob && rec.introAudioBlob.size > 0 ? rec.introAudioBlob : null,
    voiceId: String(rec.voiceId || ""),
    voiceSpeed: Number(rec.voiceSpeed) || 1.0,
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return record;
}

export async function deleteRecordingItem(id) {
  if (!id) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAllRecordings() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
