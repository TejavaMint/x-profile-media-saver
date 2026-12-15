const DB_NAME = "x_profile_media_saver_db";
const DB_VERSION = 2;
const STORE_MEDIA = "downloaded_media";
const STORE_HANDLES = "handles";
const ROOT_HANDLE_KEY = "rootDirHandle";

let dbPromise = null;

export function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      let mediaStore;
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        mediaStore = db.createObjectStore(STORE_MEDIA, { keyPath: "mediaUid" });
      } else {
        mediaStore = req.transaction.objectStore(STORE_MEDIA);
      }
      if (!mediaStore.indexNames.contains("by_urlKey")) {
        mediaStore.createIndex("by_urlKey", "urlKey", { unique: false });
      }
      if (!mediaStore.indexNames.contains("by_profile")) {
        mediaStore.createIndex("by_profile", "profileHandle", { unique: false });
      }
      if (!mediaStore.indexNames.contains("by_downloadedAt")) {
        mediaStore.createIndex("by_downloadedAt", "downloadedAt", { unique: false });
      }
      if (!mediaStore.indexNames.contains("by_tweetId")) {
        mediaStore.createIndex("by_tweetId", "tweetId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Checks whether mediaUid OR canonical urlKey (within the same profile or globally)
 * has already been downloaded.
 */
export async function hasDownloaded(mediaUid, urlKey = "", profileHandle = "") {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readonly");
  const store = tx.objectStore(STORE_MEDIA);

  if (mediaUid) {
    const existingById = await requestToPromise(store.get(mediaUid));
    if (existingById) return true;
  }

  if (urlKey) {
    const urlIdx = store.index("by_urlKey");
    const matches = await requestToPromise(urlIdx.getAll(urlKey));
    if (Array.isArray(matches) && matches.length > 0) {
      if (!profileHandle) return true;
      if (matches.some((m) => m.profileHandle === profileHandle)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Checks whether any video/GIF media has already been saved for tweetId.
 * By default checks only canonical (GraphQL / raw Fiber) video records so
 * fallback extractors (fiber_ / dom_vid_) on a multi-video tweet don't block
 * each other.
 */
export async function hasDownloadedVideoForTweet(tweetId, profileHandle = "", canonicalOnly = true) {
  if (!tweetId) return false;
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readonly");
  const idx = tx.objectStore(STORE_MEDIA).index("by_tweetId");
  const matches = await requestToPromise(idx.getAll(String(tweetId)));
  if (!Array.isArray(matches) || matches.length === 0) return false;
  return matches.some((m) => {
    const isVid = m.mediaType === "video" || m.mediaType === "animated_gif";
    if (!isVid) return false;
    if (profileHandle && m.profileHandle !== profileHandle) return false;
    if (canonicalOnly) {
      const uid = String(m.mediaUid || "");
      if (uid.includes(":fiber_") || uid.includes(":dom_vid_")) {
        return false;
      }
    }
    return true;
  });
}

export async function markDownloaded(record) {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readwrite");
  tx.objectStore(STORE_MEDIA).put({
    ...record,
    downloadedAt: record.downloadedAt || new Date().toISOString(),
  });
  await txDone(tx);
}

export async function removeDownloaded(mediaUid) {
  if (!mediaUid) return;
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readwrite");
  tx.objectStore(STORE_MEDIA).delete(mediaUid);
  await txDone(tx);
}

export async function getDownloadCountsByProfile() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readonly");
  const all = await requestToPromise(tx.objectStore(STORE_MEDIA).getAll());
  const counts = {};
  for (const row of all || []) {
    const h = row.profileHandle || "unknown";
    counts[h] = (counts[h] || 0) + 1;
  }
  return counts;
}

export async function getTotalDownloadedCount() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readonly");
  return requestToPromise(tx.objectStore(STORE_MEDIA).count());
}

export async function clearProfileHistory(profileHandle) {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readwrite");
  const store = tx.objectStore(STORE_MEDIA);
  const idx = store.index("by_profile");
  const keys = await requestToPromise(idx.getAllKeys(profileHandle));
  for (const key of keys || []) {
    store.delete(key);
  }
  await txDone(tx);
  return (keys || []).length;
}

export async function clearAllHistory() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MEDIA, "readwrite");
  tx.objectStore(STORE_MEDIA).clear();
  await txDone(tx);
}

export async function saveDirectoryHandle(dirHandle) {
  const db = await openDatabase();
  const tx = db.transaction(STORE_HANDLES, "readwrite");
  tx.objectStore(STORE_HANDLES).put({
    key: ROOT_HANDLE_KEY,
    handle: dirHandle,
    savedAt: new Date().toISOString(),
  });
  await txDone(tx);
}

export async function loadDirectoryHandle() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_HANDLES, "readonly");
  const row = await requestToPromise(tx.objectStore(STORE_HANDLES).get(ROOT_HANDLE_KEY));
  return row?.handle || null;
}

export async function clearDirectoryHandle() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_HANDLES, "readwrite");
  tx.objectStore(STORE_HANDLES).delete(ROOT_HANDLE_KEY);
  await txDone(tx);
}
