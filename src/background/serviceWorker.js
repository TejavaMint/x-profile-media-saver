import { MSG, STORAGE_KEYS } from "../shared/constants.js";
import {
  clearAllHistory,
  clearDirectoryHandle,
  clearProfileHistory,
  getDownloadCountsByProfile,
  getTotalDownloadedCount,
  hasDownloaded,
  hasDownloadedVideoForTweet,
  loadDirectoryHandle,
  markDownloaded,
  removeDownloaded,
} from "../shared/db.js";
import {
  isPermissionDeniedError,
  replaceFilenameExtension,
  writeTaskToDirectoryHandle,
} from "../shared/customFolderWriter.js";
import { buildMediaFilename, buildRelativeDownloadPath } from "../shared/filename.js";
import { normalizeRawTweetList, parseGraphQLProfilePayload } from "../shared/parser.js";
import {
  appendRecentLog,
  getRuntimeState,
  getSettings,
  saveSettings,
  updateRuntimeState,
} from "../shared/storage.js";
import { extractProfileHandle, normalizeMediaUrlKey } from "../shared/urlUtils.js";

const MAX_CONCURRENT_DOWNLOADS = 4;
const MAX_ATTEMPTS_PER_VISIT = 2;
const RECONCILE_ALARM_NAME = "xpms_reconcile_alarm";
const MAX_PERSISTED_UNSAVED_TASKS = 500;
const MAX_PERSISTED_SAVED_UIDS_PER_PROFILE = 2000;

const inFlightUids = new Set();
const inFlightUrlKeys = new Set();
const inProgressChromeUids = new Set();
const inProgressChromeUrlKeys = new Set();
const failedAttemptCounts = new Map(); // `${tabId}:${mediaUid}` -> count
const pendingCustomDirTasks = [];
const activeQueue = [];
const activeTaskControllers = new Map(); // mediaUid -> { profileHandle, abortedReason, abort(reason), setAbort(fn), settled }
let activeWorkers = 0;
let activePendingTransitions = 0;
let liveRootHandle = null;
let sessionTasksMutex = Promise.resolve();
let tasksRestoredPromise = null;
let keepaliveTimer = null;
let deferredStartCheckTimer = null;

async function abortActiveTasksForProfile(profileHandle = null, reason = "RETRY_ABORTED") {
  const target = profileHandle ? String(profileHandle).replace(/^@/, "").toLowerCase() : null;
  const entries = [];
  for (const entry of activeTaskControllers.values()) {
    if (!target || entry.profileHandle === target) {
      entries.push(entry);
      entry.abort(reason);
    }
  }
  if (entries.length > 0) {
    await Promise.all(entries.map((entry) => entry.settled));
  }
}

function startChromeDownload(downloadOpts, { timeoutMs = 15000, controller = null } = {}) {
  return new Promise((resolve, reject) => {
    if (controller?.abortedReason) {
      reject(new Error(controller.abortedReason));
      return;
    }

    let settled = false;
    let timedOutOrAborted = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      controller?.setAbort(null);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      timedOutOrAborted = true;
      cleanup();
      reject(err);
    };

    controller?.setAbort((reason) => {
      fail(new Error(reason || "RETRY_ABORTED"));
    });

    timer = setTimeout(() => {
      fail(new Error("DOWNLOAD_START_TIMEOUT"));
    }, timeoutMs);

    let rawPromise;
    try {
      rawPromise = chrome.downloads.download(downloadOpts);
    } catch (err) {
      fail(err);
      return;
    }

    rawPromise
      .then((downloadId) => {
        if (timedOutOrAborted) {
          if (typeof downloadId === "number") {
            chrome.downloads.cancel(downloadId).catch(() => {});
            chrome.downloads.erase({ id: downloadId }).catch(() => {});
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(downloadId);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
  });
}

function clearInProgressChrome(mediaUid, urlKey) {
  if (mediaUid) inProgressChromeUids.delete(mediaUid);
  if (urlKey) inProgressChromeUrlKeys.delete(urlKey);
}

self.addEventListener("message", (event) => {
  const data = event?.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "XPMS_SET_LIVE_DIR_HANDLE") {
    liveRootHandle = data.handle || null;
  } else if (data.type === "XPMS_CLEAR_LIVE_DIR_HANDLE") {
    liveRootHandle = null;
  }
});

function broadcastHandleClear() {
  liveRootHandle = null;
  try {
    const ch = new BroadcastChannel("xpms-fs-handle");
    ch.postMessage({ type: "XPMS_CLEAR_LIVE_DIR_HANDLE" });
    ch.close();
  } catch {
    // Ignore BroadcastChannel errors
  }
}

function isPendingChromeDownload(mediaUid, urlKey) {
  return inProgressChromeUids.has(mediaUid) || Boolean(urlKey && inProgressChromeUrlKeys.has(urlKey));
}

// Per-profile recognized & saved media session state:
// profileHandle -> { recognizedTasks: Map<mediaUid, task>, recognizedUrlKeys: Set<string>, savedUids: Set<string>, savedUrlKeys: Set<string> }
const profileSessionMap = new Map();
const inMemoryPendingDownloads = new Map();
const earlyDownloadDeltas = new Map();

// In-memory cache synced with chrome.storage.session
let userIdToHandleCache = {};
const activeTabProfileMap = new Map(); // tabId -> profileHandle
let pendingDownloadsMutex = Promise.resolve();
let offscreenMutex = Promise.resolve();
let reconcileMutex = Promise.resolve();
let pendingReconcilerTimer = null;

function withReconcileLock(fn) {
  const next = reconcileMutex.then(fn, fn);
  reconcileMutex = next.catch(() => {});
  return next;
}

function withPendingDownloadsLock(fn) {
  const next = pendingDownloadsMutex.then(fn, fn);
  pendingDownloadsMutex = next.catch(() => {});
  return next;
}

function withSessionTasksLock(fn) {
  const next = sessionTasksMutex.then(fn, fn);
  sessionTasksMutex = next.catch(() => {});
  return next;
}

function hasActiveDownloadWork() {
  return (
    activeQueue.length > 0 ||
    activeWorkers > 0 ||
    inProgressChromeUids.size > 0 ||
    inMemoryPendingDownloads.size > 0 ||
    Boolean(deferredStartCheckTimer)
  );
}

function syncKeepaliveAndAlarm() {
  if (hasActiveDownloadWork()) {
    if (!keepaliveTimer) {
      keepaliveTimer = setInterval(() => {
        if (!hasActiveDownloadWork()) {
          syncKeepaliveAndAlarm();
          return;
        }
        if (chrome?.runtime?.getPlatformInfo) {
          chrome.runtime.getPlatformInfo(() => {});
        }
      }, 20000);
    }
    if (chrome?.alarms?.get && chrome?.alarms?.create) {
      chrome.alarms
        .get(RECONCILE_ALARM_NAME)
        .then((existing) => {
          if (!existing && hasActiveDownloadWork()) {
            return chrome.alarms.create(RECONCILE_ALARM_NAME, { periodInMinutes: 1 });
          }
        })
        .catch(() => {});
    }
  } else {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (chrome?.alarms?.clear) {
      chrome.alarms.clear(RECONCILE_ALARM_NAME).catch(() => {});
    }
  }
}

function persistSessionTasks() {
  return withSessionTasksLock(async () => {
    const unsavedTasks = [];
    const savedUidsByProfile = {};
    const savedUrlKeysByProfile = {};

    for (const [handle, session] of profileSessionMap.entries()) {
      if (session.savedUids.size > 0) {
        savedUidsByProfile[handle] = Array.from(session.savedUids).slice(-MAX_PERSISTED_SAVED_UIDS_PER_PROFILE);
      }
      if (session.savedUrlKeys.size > 0) {
        savedUrlKeysByProfile[handle] = Array.from(session.savedUrlKeys).slice(-MAX_PERSISTED_SAVED_UIDS_PER_PROFILE);
      }
      for (const [uid, task] of session.recognizedTasks.entries()) {
        if (unsavedTasks.length >= MAX_PERSISTED_UNSAVED_TASKS) continue;
        const urlKey = task.media?.urlKey || "";
        if (session.savedUids.has(uid) || (urlKey && session.savedUrlKeys.has(urlKey))) {
          continue;
        }
        const serializedStatus =
          task.status === "queued" || task.status === "downloading" ? "pending" : task.status || "pending";
        unsavedTasks.push({
          ...task,
          status: serializedStatus,
        });
      }
    }

    try {
      await chrome.storage.session.set({
        [STORAGE_KEYS.SESSION_QUEUED_TASKS]: {
          unsavedTasks,
          savedUidsByProfile,
          savedUrlKeysByProfile,
        },
      });
    } catch {
      // Ignore session storage quota errors
    }
  });
}

function ensureTasksRestored() {
  if (tasksRestoredPromise) return tasksRestoredPromise;
  tasksRestoredPromise = (async () => {
    try {
      const res = await chrome.storage.session.get(STORAGE_KEYS.SESSION_QUEUED_TASKS);
      const data = res?.[STORAGE_KEYS.SESSION_QUEUED_TASKS];
      if (!data || typeof data !== "object") return;

      const savedUidsByProfile = data.savedUidsByProfile || {};
      for (const [handle, uids] of Object.entries(savedUidsByProfile)) {
        if (!Array.isArray(uids)) continue;
        const session = getOrCreateProfileSession(handle);
        for (const uid of uids) {
          session.savedUids.add(uid);
          session.recognizedTasks.delete(uid);
        }
      }

      const savedUrlKeysByProfile = data.savedUrlKeysByProfile || {};
      for (const [handle, urlKeys] of Object.entries(savedUrlKeysByProfile)) {
        if (!Array.isArray(urlKeys)) continue;
        const session = getOrCreateProfileSession(handle);
        for (const urlKey of urlKeys) {
          session.savedUrlKeys.add(urlKey);
          session.recognizedUrlKeys.add(urlKey);
        }
      }

      const unsavedTasks = Array.isArray(data.unsavedTasks) ? data.unsavedTasks : [];
      for (const task of unsavedTasks) {
        if (!task?.mediaUid || !task?.profileHandle) continue;
        const session = getOrCreateProfileSession(task.profileHandle);
        const urlKey = task.media?.urlKey || "";
        if (session.savedUids.has(task.mediaUid) || (urlKey && session.savedUrlKeys.has(urlKey))) {
          continue;
        }
        if (session.recognizedTasks.has(task.mediaUid)) continue;

        const already = await hasDownloaded(task.mediaUid, urlKey, task.profileHandle);
        if (already) {
          markSessionItemAlreadySaved(session, task.mediaUid, urlKey, task.media?.mediaType, task.tweetId);
          continue;
        }

        session.recognizedTasks.set(task.mediaUid, {
          ...task,
          wasInFlightStart: Boolean(task.wasInFlightStart),
          status:
            task.status === "error" || task.status === "permission_required"
              ? task.status
              : "pending",
        });
        if (urlKey) session.recognizedUrlKeys.add(urlKey);
        const isVideo =
          task.media?.mediaType === "video" || task.media?.mediaType === "animated_gif";
        if (isVideo && isCanonicalVideoUid(task.mediaUid) && task.tweetId) {
          session.canonicalVideoTweetIds.add(String(task.tweetId));
        }
      }
    } catch {
      // Ignore session restore errors
    }
  })();
  return tasksRestoredPromise;
}

async function ensureRefererSessionRules() {
  if (!chrome?.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1001, 1002],
      addRules: [
        {
          id: 1001,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "Referer", operation: "set", value: "https://x.com/" }],
          },
          condition: {
            urlFilter: "||video.twimg.com/",
            resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"],
          },
        },
        {
          id: 1002,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "Referer", operation: "set", value: "https://x.com/" }],
          },
          condition: {
            urlFilter: "||pbs.twimg.com/",
            resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "image", "other"],
          },
        },
      ],
    });
  } catch (err) {
    console.warn("[XPMS] Failed to register DNR Referer rules:", err);
  }
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL("src/offscreen/offscreen.html");
  if (typeof chrome.runtime.getContexts === "function") {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  const op = offscreenMutex.then(async () => {
    if (await hasOffscreenDocument()) return;
    try {
      await chrome.offscreen.createDocument({
        url: "src/offscreen/offscreen.html",
        reasons: ["BLOBS"],
        justification: "Fetch X HLS (.m3u8) or Referer-protected video streams into Blob URLs for saving.",
      });
    } catch (err) {
      if (!err?.message?.includes("Only a single offscreen")) {
        throw err;
      }
    }
  });
  offscreenMutex = op.catch(() => {});
  return op;
}

async function sendMessageToOffscreen(payload, { ensureDoc = true, retries = 4 } = {}) {
  if (ensureDoc) {
    await ensureOffscreenDocument();
  }
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || "");
      const isTransient =
        msg.includes("Receiving end does not exist") || msg.includes("message port closed");
      if (!isTransient || attempt === retries - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
      if (ensureDoc) {
        await ensureOffscreenDocument().catch(() => {});
      }
    }
  }
  throw lastErr || new Error("OFFSCREEN_MESSAGE_FAILED");
}

async function fetchVideoBlobViaOffscreen(url, isHls, extension = "mp4") {
  const res = await sendMessageToOffscreen({
    type: MSG.OFFSCREEN_FETCH_VIDEO_BLOB,
    url,
    isHls: Boolean(isHls),
    extension,
  });
  if (!res?.ok || !res.blobUrl) {
    throw new Error(res?.error || "OFFSCREEN_BLOB_FAILED");
  }
  return res;
}

async function revokeOffscreenBlob(blobUrl) {
  if (!blobUrl) return;
  try {
    await chrome.runtime.sendMessage({
      type: MSG.OFFSCREEN_REVOKE_BLOB,
      blobUrl,
    });
  } catch {
    // Offscreen document may already be closed
  }
}

async function selfHealPermissionWarning() {
  const [settings, runtime] = await Promise.all([getSettings(), getRuntimeState()]);
  if (!runtime.customDirNeedsPermission) return;
  if (settings.storageMode !== "custom_folder") {
    await setPermissionWarning(false);
    return;
  }
  const perm = await checkCustomDirPermission({ allowCreateOffscreen: false });
  if (perm.permission === "granted") {
    await setPermissionWarning(false);
  }
}

async function resumeTrackedRestoredProfiles({ skipInFlightStart = false } = {}) {
  const settings = await getSettings();
  if (settings.enabled === false) return 0;
  let queued = 0;
  for (const handle of Array.from(profileSessionMap.keys())) {
    if (isProfileTracked(settings, handle)) {
      queued += await flushRecognizedTasksForProfile(handle, null, { skipInFlightStart });
    }
  }
  return queued;
}

async function bootstrapServiceWorker() {
  await ensureTasksRestored();
  await reconcilePendingDownloads();
  await resumeTrackedRestoredProfiles({ skipInFlightStart: true });

  let hasDeferredStarts = false;
  for (const session of profileSessionMap.values()) {
    for (const [uid, task] of session.recognizedTasks.entries()) {
      const urlKey = task.media?.urlKey || "";
      if (
        task.wasInFlightStart &&
        !session.savedUids.has(uid) &&
        !(urlKey && session.savedUrlKeys.has(urlKey)) &&
        !isPendingChromeDownload(uid, urlKey)
      ) {
        hasDeferredStarts = true;
        break;
      }
    }
    if (hasDeferredStarts) break;
  }

  if (hasDeferredStarts && !deferredStartCheckTimer) {
    deferredStartCheckTimer = setTimeout(() => {
      deferredStartCheckTimer = null;
      (async () => {
        await ensureTasksRestored();
        let clearedAny = false;
        for (const session of profileSessionMap.values()) {
          for (const task of session.recognizedTasks.values()) {
            if (task.wasInFlightStart) {
              task.wasInFlightStart = false;
              clearedAny = true;
            }
          }
        }
        await reconcilePendingDownloads();
        await resumeTrackedRestoredProfiles({ skipInFlightStart: false });
        if (clearedAny) {
          await persistSessionTasks();
        }
        await broadcastAllActiveTabs();
        syncKeepaliveAndAlarm();
      })().catch(() => {});
    }, 1500);
  }

  await syncActionBadge();
  await broadcastAllActiveTabs();
  syncKeepaliveAndAlarm();
}

ensureRefererSessionRules().catch(() => {});
selfHealPermissionWarning().catch(() => {});
bootstrapServiceWorker().catch(() => {});

if (chrome?.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name !== RECONCILE_ALARM_NAME) return;
    (async () => {
      await ensureTasksRestored();
      await reconcilePendingDownloads();
      await resumeTrackedRestoredProfiles();
      pumpQueue();
      syncKeepaliveAndAlarm();
    })().catch(() => {});
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureRefererSessionRules().catch(() => {});
  selfHealPermissionWarning().catch(() => {});
  (async () => {
    try {
      const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
      for (const tab of tabs) {
        if (!tab.id) continue;
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["src/content/pageHook.js"],
            world: "MAIN",
          });
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["src/content/contentBridge.js"],
            world: "ISOLATED",
          });
        } catch {
          // Ignore tabs that disallow injection
        }
      }
    } catch {
      // Ignore query errors
    }
  })();
});

async function getUserMap() {
  if (Object.keys(userIdToHandleCache).length > 0) return userIdToHandleCache;
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.SESSION_USER_MAP);
    userIdToHandleCache = res[STORAGE_KEYS.SESSION_USER_MAP] || {};
  } catch {
    // Fallback to in-memory only
  }
  return userIdToHandleCache;
}

async function setUserMapping(userId, handle) {
  if (!userId || !handle) return;
  const map = await getUserMap();
  const normalized = String(handle).replace(/^@/, "").toLowerCase();
  if (map[userId] === normalized) return;
  map[userId] = normalized;
  userIdToHandleCache = map;
  try {
    await chrome.storage.session.set({ [STORAGE_KEYS.SESSION_USER_MAP]: map });
  } catch {
    // Ignore
  }
}

async function getPendingDownloadsMap() {
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.SESSION_PENDING_DOWNLOADS);
    return res[STORAGE_KEYS.SESSION_PENDING_DOWNLOADS] || {};
  } catch {
    return {};
  }
}

function getOrCreateProfileSession(profileHandle) {
  const handle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  let session = profileSessionMap.get(handle);
  if (!session) {
    session = {
      recognizedTasks: new Map(),
      recognizedUrlKeys: new Set(),
      savedUids: new Set(),
      savedUrlKeys: new Set(),
      canonicalVideoTweetIds: new Set(),
    };
    profileSessionMap.set(handle, session);
  }
  return session;
}

function isCanonicalVideoUid(mediaUid) {
  const uid = String(mediaUid || "");
  return !uid.includes(":fiber_") && !uid.includes(":dom_vid_");
}

function markSessionItemAlreadySaved(session, mediaUid, urlKey, mediaType = "", tweetId = "") {
  if ((mediaType === "video" || mediaType === "animated_gif") && tweetId && isCanonicalVideoUid(mediaUid)) {
    session.canonicalVideoTweetIds.add(String(tweetId));
  }
  if (urlKey && session.savedUrlKeys.has(urlKey)) {
    session.recognizedTasks.delete(mediaUid);
    return;
  }
  session.savedUids.add(mediaUid);
  if (urlKey) {
    session.savedUrlKeys.add(urlKey);
    session.recognizedUrlKeys.add(urlKey);
  }
}

function getProfileCounts(profileHandle) {
  const handle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  const session = profileSessionMap.get(handle);
  if (!session) return { saved: 0, unsaved: 0 };
  let unsaved = 0;
  for (const [uid, task] of session.recognizedTasks.entries()) {
    const urlKey = task.media?.urlKey;
    if (!session.savedUids.has(uid) && !(urlKey && session.savedUrlKeys.has(urlKey))) {
      unsaved += 1;
    }
  }
  return {
    saved: session.savedUids.size,
    unsaved,
  };
}

function describeUnsavedReason(task, settings) {
  if (!settings.enabled) {
    return { reasonCode: "paused", reasonLabel: "일시정지" };
  }
  if (!isProfileTracked(settings, task.profileHandle)) {
    return { reasonCode: "unregistered", reasonLabel: "프로필 미등록 대기" };
  }
  switch (task.status) {
    case "error":
      return { reasonCode: "error", reasonLabel: "다운로드 오류" };
    case "permission_required":
      return { reasonCode: "permission_required", reasonLabel: "폴더 권한 필요" };
    case "downloading":
      return { reasonCode: "downloading", reasonLabel: "저장 진행 중" };
    case "queued":
      return { reasonCode: "queued", reasonLabel: "대기열 저장 중" };
    default:
      return { reasonCode: "pending", reasonLabel: "저장 대기" };
  }
}

function serializeUnsavedTask(task, settings) {
  const { reasonCode, reasonLabel } = describeUnsavedReason(task, settings);
  return {
    mediaUid: task.mediaUid,
    profileHandle: task.profileHandle,
    authorHandle: task.authorHandle,
    tweetId: task.tweetId,
    tweetUrl:
      task.tweetUrl ||
      `https://x.com/${task.authorHandle || task.profileHandle}/status/${task.tweetId}`,
    filename: task.filename,
    mediaType: task.media?.mediaType || "photo",
    url: task.media?.url || "",
    source: task.source || "graphql",
    isReply: Boolean(task.isReply),
    status: task.status || "pending",
    reasonCode,
    reasonLabel,
    lastError: task.lastError || "",
    attempts: Number(task.attempts) || 0,
  };
}

function buildUnsavedItemsForProfile(profileHandle, settings, limit = 50) {
  const handle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  const session = profileSessionMap.get(handle);
  if (!session) return [];
  const items = [];
  for (const [uid, task] of session.recognizedTasks.entries()) {
    const urlKey = task.media?.urlKey;
    if (session.savedUids.has(uid) || (urlKey && session.savedUrlKeys.has(urlKey))) {
      continue;
    }
    items.push(serializeUnsavedTask(task, settings));
    if (items.length >= limit) break;
  }
  return items;
}

function buildAllUnsavedItems(settings, limit = 50) {
  const items = [];
  for (const handle of profileSessionMap.keys()) {
    const sub = buildUnsavedItemsForProfile(handle, settings, limit - items.length);
    items.push(...sub);
    if (items.length >= limit) break;
  }
  return items;
}

function getTotalUnsavedCount() {
  let total = 0;
  for (const handle of profileSessionMap.keys()) {
    total += getProfileCounts(handle).unsaved;
  }
  return total;
}

function isProfileTracked(settings, profileHandle) {
  const handle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  if (!handle) return false;
  const list = Array.isArray(settings?.trackedProfiles) ? settings.trackedProfiles : [];
  return list.some((item) => String(item).replace(/^@/, "").toLowerCase() === handle);
}

function setPendingDownload(downloadId, info) {
  const key = String(downloadId);
  const enrichedInfo = {
    ...info,
    startedAt: info.startedAt || Date.now(),
    lastBytesReceived: Number(info.lastBytesReceived) || 0,
    lastProgressAt: info.lastProgressAt || Date.now(),
  };
  inMemoryPendingDownloads.set(key, enrichedInfo);
  ensurePendingReconcilerRunning();
  syncKeepaliveAndAlarm();
  return withPendingDownloadsLock(async () => {
    const map = await getPendingDownloadsMap();
    map[key] = enrichedInfo;
    try {
      await chrome.storage.session.set({ [STORAGE_KEYS.SESSION_PENDING_DOWNLOADS]: map });
    } catch {
      // Ignore
    }
    const earlyDelta = earlyDownloadDeltas.get(key);
    if (earlyDelta) {
      earlyDownloadDeltas.delete(key);
      // Replay early complete/interrupted event in next microtask
      queueMicrotask(() => handleDownloadDelta(earlyDelta));
    }
  });
}

function popPendingDownload(downloadId, earlyDeltaIfMissing = null) {
  const key = String(downloadId);
  const memInfo = inMemoryPendingDownloads.get(key) || null;
  if (memInfo) inMemoryPendingDownloads.delete(key);

  return withPendingDownloadsLock(async () => {
    const map = await getPendingDownloadsMap();
    const info = memInfo || map[key] || null;
    if (map[key]) {
      delete map[key];
      try {
        await chrome.storage.session.set({ [STORAGE_KEYS.SESSION_PENDING_DOWNLOADS]: map });
      } catch {
        // Ignore
      }
    }
    if (!info && earlyDeltaIfMissing) {
      earlyDownloadDeltas.set(key, earlyDeltaIfMissing);
      setTimeout(() => earlyDownloadDeltas.delete(key), 10000);
    }
    return info;
  });
}

async function notifyTabStats(tabId, profileHandle) {
  if (!tabId || !profileHandle) return;
  const normalizedHandle = String(profileHandle).replace(/^@/, "").toLowerCase();
  const activeProfile = activeTabProfileMap.get(tabId);
  if (activeProfile && activeProfile !== normalizedHandle) {
    return;
  }
  const [settings, runtime] = await Promise.all([getSettings(), getRuntimeState()]);
  const counts = getProfileCounts(normalizedHandle);
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: MSG.TAB_STATS_UPDATE,
      profileHandle: normalizedHandle,
      stats: {
        saved: counts.saved,
        unsaved: counts.unsaved,
        unsavedItems: buildUnsavedItemsForProfile(normalizedHandle, settings, 30),
        isTracked: isProfileTracked(settings, normalizedHandle),
        customDirNeedsPermission:
          settings.storageMode === "custom_folder" && Boolean(runtime.customDirNeedsPermission),
        downloadPromptWarning: Boolean(runtime.downloadPromptWarning),
      },
    });
  } catch {
    // Tab might be closed or navigated away
  }
}

function syncTabProfile(tabId, profileHandle, senderTabUrl = "") {
  if (!tabId || !profileHandle) return;
  const normalized = String(profileHandle).replace(/^@/, "").toLowerCase();
  if (!normalized) return;
  const currentTabHandle = senderTabUrl ? extractProfileHandle(senderTabUrl) : null;
  if (!activeTabProfileMap.has(tabId) || currentTabHandle === normalized) {
    activeTabProfileMap.set(tabId, normalized);
  }
}

async function collectActiveXTabs(targetHandle = null) {
  const normalizedTarget = targetHandle
    ? String(targetHandle).replace(/^@/, "").toLowerCase()
    : null;
  const matched = new Map();

  for (const [tabId, handle] of activeTabProfileMap.entries()) {
    if (!normalizedTarget || handle === normalizedTarget) {
      matched.set(tabId, handle);
    }
  }

  try {
    const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
    for (const tab of tabs) {
      if (!tab?.id || !tab.url) continue;
      const urlHandle = extractProfileHandle(tab.url);
      if (!urlHandle) continue;
      activeTabProfileMap.set(tab.id, urlHandle);
      if (!normalizedTarget || urlHandle === normalizedTarget) {
        matched.set(tab.id, urlHandle);
      } else if (matched.get(tab.id) && matched.get(tab.id) !== normalizedTarget) {
        matched.delete(tab.id);
      }
    }
  } catch {
    // Ignore tabs.query errors
  }

  return Array.from(matched.entries());
}

async function broadcastProfileUpdate(profileHandle) {
  const normalizedHandle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  if (!normalizedHandle) return;
  const tabEntries = await collectActiveXTabs(normalizedHandle);
  await Promise.all(tabEntries.map(([tabId, handle]) => notifyTabStats(tabId, handle)));
}

async function broadcastAllActiveTabs() {
  const tabEntries = await collectActiveXTabs(null);
  await Promise.all(tabEntries.map(([tabId, handle]) => notifyTabStats(tabId, handle)));
}

async function syncActionBadge(runtimeState = null) {
  const rt = runtimeState || (await getRuntimeState());
  const warn = Boolean(rt.customDirNeedsPermission || rt.downloadPromptWarning);
  try {
    if (warn) {
      await chrome.action.setBadgeText({ text: "!" });
      await chrome.action.setBadgeBackgroundColor({ color: "#FFAD1F" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge API errors
  }
}

async function setPermissionWarning(needsPermission) {
  const nextRuntime = await updateRuntimeState({
    customDirNeedsPermission: needsPermission,
    pendingQueueCount: pendingCustomDirTasks.length,
  });
  await syncActionBadge(nextRuntime);
  await broadcastAllActiveTabs();
}

async function setDownloadPromptWarning(hasWarning) {
  const prev = await getRuntimeState();
  const nextFlag = Boolean(hasWarning);
  const nextRuntime = await updateRuntimeState({
    downloadPromptWarning: nextFlag,
  });
  await syncActionBadge(nextRuntime);
  if (Boolean(prev.downloadPromptWarning) !== nextFlag) {
    await broadcastAllActiveTabs();
  }
}

async function resolveSwDirHandle() {
  if (liveRootHandle) {
    try {
      const livePerm = await liveRootHandle.queryPermission({ mode: "readwrite" });
      if (livePerm === "granted") {
        return { hasHandle: true, permission: "granted", handle: liveRootHandle, via: "sw_live" };
      }
    } catch {
      // Fall back to IndexedDB handle
    }
  }
  const dbHandle = await loadDirectoryHandle();
  if (!dbHandle) {
    return {
      hasHandle: Boolean(liveRootHandle),
      permission: "none",
      handle: null,
      via: "none",
    };
  }
  try {
    const dbPerm = await dbHandle.queryPermission({ mode: "readwrite" });
    if (dbPerm === "granted") {
      liveRootHandle = dbHandle;
    }
    return { hasHandle: true, permission: dbPerm, handle: dbHandle, via: "sw_idb" };
  } catch {
    return { hasHandle: true, permission: "prompt", handle: dbHandle, via: "sw_idb" };
  }
}

async function checkCustomDirPermission({ allowCreateOffscreen = false } = {}) {
  const sw = await resolveSwDirHandle();
  if (sw.permission === "granted") {
    return { hasHandle: true, permission: "granted", via: sw.via };
  }

  const offscreenExists = await hasOffscreenDocument();
  if (offscreenExists || (allowCreateOffscreen && sw.hasHandle)) {
    try {
      const offRes = await sendMessageToOffscreen(
        { type: MSG.OFFSCREEN_CHECK_DIR_PERMISSION },
        { ensureDoc: !offscreenExists && allowCreateOffscreen, retries: 3 }
      );
      if (offRes?.ok) {
        if (offRes.permission === "granted") {
          return { hasHandle: true, permission: "granted", via: "offscreen" };
        }
        return {
          hasHandle: Boolean(offRes.hasHandle || sw.hasHandle),
          permission: offRes.permission || sw.permission,
          via: "offscreen",
        };
      }
    } catch {
      // Fall back to SW permission state
    }
  }

  return { hasHandle: sw.hasHandle, permission: sw.permission, via: sw.via };
}

async function writeToCustomFolder(task, settings) {
  const sw = await resolveSwDirHandle();
  if (sw.permission === "granted" && sw.handle) {
    try {
      return await writeTaskToDirectoryHandle(sw.handle, task, settings);
    } catch (err) {
      if (!isPermissionDeniedError(err)) {
        throw err;
      }
    }
  }

  // Fallback to live Offscreen Document context (preserves extension-session FSA permission)
  const res = await sendMessageToOffscreen({
    type: MSG.OFFSCREEN_WRITE_CUSTOM_FILE,
    task: {
      media: task.media,
      filename: task.filename,
      profileHandle: task.profileHandle,
    },
    settings: {
      programFolderName: settings.programFolderName,
      customDirName: settings.customDirName,
    },
  });

  if (res?.ok && res.savedLocation) {
    return res.savedLocation;
  }
  if (res?.code === "NO_CUSTOM_HANDLE" || (!sw.hasHandle && !res?.code)) {
    throw new Error("NO_CUSTOM_HANDLE");
  }
  if (res?.code === "PERMISSION_REQUIRED" || res?.error === "PERMISSION_REQUIRED") {
    throw new Error("PERMISSION_REQUIRED");
  }
  throw new Error(res?.error || "CUSTOM_FOLDER_DOWNLOAD_FAILED");
}

async function downloadViaChromeDownloads(task, settings, controller = null) {
  let relativePath = buildRelativeDownloadPath({
    programFolderName: settings.programFolderName,
    profileHandle: task.profileHandle,
    filename: task.filename,
  });

  inProgressChromeUids.add(task.mediaUid);
  if (task.media.urlKey) {
    inProgressChromeUrlKeys.add(task.media.urlKey);
  }

  let downloadUrl = task.media.url;
  let blobUrl = "";
  const isVideo = task.media.mediaType === "video" || task.media.mediaType === "animated_gif";
  const startTimeoutMs = isVideo ? 25000 : 15000;

  try {
    if (task.media.isHls) {
      const hlsBlob = await fetchVideoBlobViaOffscreen(task.media.url, true);
      blobUrl = hlsBlob.blobUrl;
      downloadUrl = blobUrl;
      if (hlsBlob.extension && hlsBlob.extension !== "mp4") {
        relativePath = replaceFilenameExtension(relativePath, hlsBlob.extension);
      }
    }

    task.wasInFlightStart = true;
    await persistSessionTasks();

    const downloadId = await startChromeDownload(
      {
        url: downloadUrl,
        filename: relativePath,
        conflictAction: "uniquify",
        saveAs: false,
      },
      { timeoutMs: startTimeoutMs, controller }
    );

    task.wasInFlightStart = false;
    await setPendingDownload(downloadId, {
      mediaUid: task.mediaUid,
      tweetId: task.tweetId,
      urlKey: task.media.urlKey || "",
      profileHandle: task.profileHandle,
      authorHandle: task.authorHandle,
      filename: task.filename,
      relativePath,
      mediaType: task.media.mediaType,
      currentUrl: task.media.url,
      fallbackUrls: task.media.fallbackUrls || [],
      fallbackIndex: 0,
      hlsUrl: task.media.hlsUrl || "",
      triedOffscreenFetch: Boolean(task.media.isHls),
      triedHls: Boolean(task.media.isHls),
      blobUrl,
      tabId: task.tabId || null,
    });
    persistSessionTasks().catch(() => {});
    return relativePath;
  } catch (err) {
    task.wasInFlightStart = false;
    persistSessionTasks().catch(() => {});
    if (err?.message === "DOWNLOAD_START_TIMEOUT" && !controller?.abortedReason) {
      if (blobUrl) {
        await revokeOffscreenBlob(blobUrl);
        blobUrl = "";
      }
      const pendingInfo = {
        mediaUid: task.mediaUid,
        tweetId: task.tweetId,
        urlKey: task.media.urlKey || "",
        profileHandle: task.profileHandle,
        authorHandle: task.authorHandle,
        filename: task.filename,
        relativePath,
        mediaType: task.media.mediaType,
        currentUrl: task.media.url,
        fallbackUrls: task.media.fallbackUrls || [],
        fallbackIndex: 0,
        hlsUrl: task.media.hlsUrl || "",
        triedOffscreenFetch: Boolean(task.media.isHls),
        triedHls: Boolean(task.media.isHls),
        blobUrl: "",
        tabId: task.tabId || null,
      };
      const retried = await tryMediaFallbackOnInterrupt(
        pendingInfo,
        "DOWNLOAD_START_TIMEOUT",
        controller
      ).catch(() => false);
      if (retried) {
        return relativePath;
      }
    }

    clearInProgressChrome(task.mediaUid, task.media.urlKey);
    if (blobUrl) {
      await revokeOffscreenBlob(blobUrl);
    }
    throw err;
  }
}

async function recordSavedSuccess(taskInfo, savedLocation) {
  const profileHandle = String(taskInfo.profileHandle || "").toLowerCase();
  const session = getOrCreateProfileSession(profileHandle);
  const urlKey = taskInfo.media?.urlKey || taskInfo.urlKey || "";
  const mediaType = taskInfo.mediaType || taskInfo.media?.mediaType || "photo";
  const tweetId = taskInfo.tweetId ? String(taskInfo.tweetId) : "";
  if ((mediaType === "video" || mediaType === "animated_gif") && tweetId && isCanonicalVideoUid(taskInfo.mediaUid)) {
    session.canonicalVideoTweetIds.add(tweetId);
  }
  if (!session.savedUids.has(taskInfo.mediaUid) && !(urlKey && session.savedUrlKeys.has(urlKey))) {
    session.savedUids.add(taskInfo.mediaUid);
    if (urlKey) {
      session.savedUrlKeys.add(urlKey);
      session.recognizedUrlKeys.add(urlKey);
    }
    await updateRuntimeState((curr) => ({
      ...curr,
      totalSaved: (curr.totalSaved || 0) + 1,
    }));
    await appendRecentLog({
      at: new Date().toISOString(),
      profileHandle,
      filename: taskInfo.filename,
      path: savedLocation,
      mediaType,
      status: "saved",
    });
  }
  await persistSessionTasks();
  await broadcastProfileUpdate(profileHandle);
}

async function executeDownloadTask(task, controller = null) {
  const settings = await getSettings();
  if (!settings.enabled || !isProfileTracked(settings, task.profileHandle) || controller?.abortedReason) {
    if (task.status === "queued" || controller?.abortedReason) {
      task.status = "pending";
    }
    return;
  }

  const session = getOrCreateProfileSession(task.profileHandle);
  const urlKey = task.media?.urlKey || "";
  if (session.savedUids.has(task.mediaUid) || (urlKey && session.savedUrlKeys.has(urlKey))) {
    if (urlKey && session.savedUrlKeys.has(urlKey) && !session.savedUids.has(task.mediaUid)) {
      session.recognizedTasks.delete(task.mediaUid);
    }
    await broadcastProfileUpdate(task.profileHandle);
    return;
  }
  if (isPendingChromeDownload(task.mediaUid, urlKey)) {
    return;
  }

  // Double-check dedup before executing
  const already = await hasDownloaded(task.mediaUid, urlKey, task.profileHandle);
  if (already) {
    markSessionItemAlreadySaved(session, task.mediaUid, urlKey, task.media?.mediaType, task.tweetId);
    await broadcastProfileUpdate(task.profileHandle);
    return;
  }

  task.status = "downloading";
  task.attempts = (task.attempts || 0) + 1;
  task.lastError = "";
  broadcastProfileUpdate(task.profileHandle).catch(() => {});

  try {
    if (settings.storageMode === "custom_folder") {
      try {
        const savedLocation = await writeToCustomFolder(task, settings);
        await markDownloaded({
          mediaUid: task.mediaUid,
          urlKey: task.media.urlKey,
          tweetId: task.tweetId,
          profileHandle: task.profileHandle,
          authorHandle: task.authorHandle,
          filename: task.filename,
          relativePath: savedLocation,
          mediaType: task.media.mediaType,
        });
        await setPermissionWarning(false);
        await recordSavedSuccess(task, savedLocation);
      } catch (err) {
        if (err.message === "PERMISSION_REQUIRED" || err.message === "NO_CUSTOM_HANDLE") {
          task.status = "permission_required";
          task.lastError = err.message;
          const existsInQueue = pendingCustomDirTasks.some((q) => q.mediaUid === task.mediaUid);
          if (!existsInQueue) {
            pendingCustomDirTasks.push(task);
          }
          await setPermissionWarning(true);
          persistSessionTasks().catch(() => {});
          await broadcastProfileUpdate(task.profileHandle);
          return;
        }
        throw err;
      }
    } else {
      // For chrome.downloads, keep item in 'unsaved' until onChanged reports 'complete'
      await downloadViaChromeDownloads(task, settings, controller);
      await broadcastProfileUpdate(task.profileHandle);
    }
  } catch (err) {
    if (
      err?.message === "RETRY_ABORTED" ||
      err?.message === "UNREGISTERED_ABORTED" ||
      controller?.abortedReason
    ) {
      task.status = "pending";
      task.lastError = "";
      persistSessionTasks().catch(() => {});
      await broadcastProfileUpdate(task.profileHandle);
      return;
    }
    task.status = "error";
    task.lastError = err?.message || String(err);
    persistSessionTasks().catch(() => {});
    const attemptKey = `${task.tabId || 0}:${task.mediaUid}`;
    failedAttemptCounts.set(attemptKey, (failedAttemptCounts.get(attemptKey) || 0) + 1);
    await updateRuntimeState((curr) => ({
      ...curr,
      totalErrors: (curr.totalErrors || 0) + 1,
    }));
    await appendRecentLog({
      at: new Date().toISOString(),
      profileHandle: task.profileHandle,
      filename: task.filename,
      error: task.lastError,
      status: "error",
    });
    await broadcastProfileUpdate(task.profileHandle);
  }
}

function pumpQueue() {
  while (
    activeWorkers + inProgressChromeUids.size < MAX_CONCURRENT_DOWNLOADS &&
    activeQueue.length > 0
  ) {
    const task = activeQueue.shift();
    activeWorkers += 1;
    let resolveSettled;
    const settled = new Promise((r) => {
      resolveSettled = r;
    });
    let abortFn = null;
    const controller = {
      profileHandle: task.profileHandle,
      abortedReason: "",
      setAbort(fn) {
        abortFn = fn;
      },
      abort(reason = "RETRY_ABORTED") {
        if (!this.abortedReason) {
          this.abortedReason = reason;
        }
        if (typeof abortFn === "function") {
          const fn = abortFn;
          abortFn = null;
          fn(this.abortedReason);
        }
      },
      settled,
    };
    activeTaskControllers.set(task.mediaUid, controller);

    executeDownloadTask(task, controller)
      .catch((err) => {
        console.error("[XPMS] Download task failed:", err);
      })
      .finally(() => {
        activeTaskControllers.delete(task.mediaUid);
        inFlightUids.delete(task.mediaUid);
        if (task.media.urlKey) {
          inFlightUrlKeys.delete(task.media.urlKey);
        }
        activeWorkers -= 1;
        resolveSettled();
        pumpQueue();
        syncKeepaliveAndAlarm();
      });
  }
  syncKeepaliveAndAlarm();
}

function isDuplicateOrPendingInSession(session, mediaUid, urlKey) {
  if (session.savedUids.has(mediaUid)) return "saved";
  if (urlKey && session.savedUrlKeys.has(urlKey)) {
    if (session.recognizedTasks.has(mediaUid)) {
      session.recognizedTasks.delete(mediaUid);
    }
    return "saved";
  }
  if (isPendingChromeDownload(mediaUid, urlKey)) return "pending";
  if (urlKey && !session.recognizedTasks.has(mediaUid) && session.recognizedUrlKeys.has(urlKey)) {
    return "alias";
  }
  return null;
}

async function flushRecognizedTasksForProfile(
  profileHandle,
  tabIdOverride = null,
  { skipInFlightStart = false } = {}
) {
  const settings = await getSettings();
  if (!settings.enabled || !isProfileTracked(settings, profileHandle)) return 0;

  const normalizedHandle = String(profileHandle).replace(/^@/, "").toLowerCase();
  const session = getOrCreateProfileSession(normalizedHandle);
  let queuedCount = 0;

  for (const [uid, task] of session.recognizedTasks.entries()) {
    const urlKey = task.media?.urlKey || "";
    if (skipInFlightStart && task.wasInFlightStart) continue;
    if (session.savedUids.has(uid)) continue;
    if (urlKey && session.savedUrlKeys.has(urlKey)) {
      session.recognizedTasks.delete(uid);
      continue;
    }
    const effectiveTabId = tabIdOverride ?? task.tabId;
    const attemptKey = `${effectiveTabId || 0}:${uid}`;
    if ((failedAttemptCounts.get(attemptKey) || 0) >= MAX_ATTEMPTS_PER_VISIT) continue;
    if (
      inFlightUids.has(uid) ||
      (urlKey && inFlightUrlKeys.has(urlKey)) ||
      isPendingChromeDownload(uid, urlKey)
    ) {
      continue;
    }

    const already = await hasDownloaded(uid, urlKey, normalizedHandle);
    if (session.savedUids.has(uid)) continue;
    if (urlKey && session.savedUrlKeys.has(urlKey)) {
      session.recognizedTasks.delete(uid);
      continue;
    }
    if (
      inFlightUids.has(uid) ||
      (urlKey && inFlightUrlKeys.has(urlKey)) ||
      isPendingChromeDownload(uid, urlKey)
    ) {
      continue;
    }
    if (already) {
      markSessionItemAlreadySaved(session, uid, urlKey, task.media?.mediaType, task.tweetId);
      continue;
    }

    task.tabId = effectiveTabId;
    task.status = "queued";
    inFlightUids.add(uid);
    if (urlKey) inFlightUrlKeys.add(urlKey);
    activeQueue.push(task);
    queuedCount += 1;
  }

  await broadcastProfileUpdate(normalizedHandle);
  pumpQueue();
  return queuedCount;
}

function filterTweetsForProfileOwner(tweets, targetHandle, pageUrl) {
  if (!Array.isArray(tweets) || tweets.length === 0) return [];
  let isLikesPage = false;
  try {
    isLikesPage = new URL(pageUrl).pathname.toLowerCase().endsWith("/likes");
  } catch {
    isLikesPage = false;
  }
  if (isLikesPage) return tweets;

  const owner = String(targetHandle || "").replace(/^@/, "").toLowerCase();
  if (!owner) return tweets;

  return tweets.filter((t) => {
    if (!t) return false;
    if (t.outerAuthorHandle) {
      return t.outerAuthorHandle.toLowerCase() === owner;
    }
    if (!t.isRetweet && t.authorHandle) {
      return t.authorHandle.toLowerCase() === owner;
    }
    return true;
  });
}

async function enqueueParsedTweets({ tweets, profileHandle, tabId, settings, source = "graphql" }) {
  const normalizedHandle = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  if (!normalizedHandle) return;

  const session = getOrCreateProfileSession(normalizedHandle);
  const shouldAutoSave = settings.enabled !== false && isProfileTracked(settings, normalizedHandle);

  for (const tweet of tweets) {
    if (settings.excludeRetweets && tweet.isRetweet) {
      continue;
    }
    if (settings.includeOwnerReplies === false && tweet.isReply) {
      continue;
    }

    const totalMedia = tweet.media.length;
    for (let i = 0; i < totalMedia; i += 1) {
      const media = tweet.media[i];
      const isVideo = media.mediaType === "video" || media.mediaType === "animated_gif";
      if (!settings.includeVideos && isVideo) {
        continue;
      }

      const tweetIdStr = String(tweet.tweetId || "");
      const mediaKeyStr = String(media.mediaKey || "");
      const isFallbackVideo =
        isVideo && (mediaKeyStr.startsWith("fiber_") || mediaKeyStr.startsWith("dom_vid_"));

      if (
        isFallbackVideo &&
        tweetIdStr &&
        (session.canonicalVideoTweetIds.has(tweetIdStr) ||
          (await hasDownloadedVideoForTweet(tweetIdStr, normalizedHandle, true)))
      ) {
        session.canonicalVideoTweetIds.add(tweetIdStr);
        continue;
      }

      const mediaUid = `${tweetIdStr}:${mediaKeyStr}`;
      const urlKey = media.urlKey || "";

      if (isDuplicateOrPendingInSession(session, mediaUid, urlKey)) {
        continue;
      }

      const already = await hasDownloaded(mediaUid, urlKey, normalizedHandle);
      if (isDuplicateOrPendingInSession(session, mediaUid, urlKey)) {
        continue;
      }
      if (isFallbackVideo && tweetIdStr && session.canonicalVideoTweetIds.has(tweetIdStr)) {
        continue;
      }
      if (already) {
        markSessionItemAlreadySaved(session, mediaUid, urlKey, media.mediaType, tweetIdStr);
        continue;
      }

      const existingTask = session.recognizedTasks.get(mediaUid);
      let task = existingTask;
      if (!existingTask && !(urlKey && session.recognizedUrlKeys.has(urlKey))) {
        const authorHandle = tweet.authorHandle || normalizedHandle;
        const filename = buildMediaFilename({
          account: authorHandle,
          createdAt: tweet.createdAt,
          text: tweet.text,
          index: i + 1,
          totalMedia,
          extension: media.extension,
          timeSeparator: settings.timeSeparator,
          maxCaptionLength: settings.maxCaptionLength,
        });
        task = {
          mediaUid,
          tweetId: tweetIdStr,
          profileHandle: normalizedHandle,
          authorHandle,
          filename,
          media,
          isRetweet: Boolean(tweet.isRetweet),
          isReply: Boolean(tweet.isReply),
          source,
          recognizedAt: new Date().toISOString(),
          status: "pending",
          lastError: "",
          attempts: 0,
          tweetUrl: `https://x.com/${authorHandle}/status/${tweetIdStr}`,
          tabId,
        };
        session.recognizedTasks.set(mediaUid, task);
        if (urlKey) session.recognizedUrlKeys.add(urlKey);
        if (isVideo && !isFallbackVideo && tweetIdStr) {
          session.canonicalVideoTweetIds.add(tweetIdStr);
        }
      } else if (existingTask && tabId) {
        existingTask.tabId = tabId;
      }

      if (!shouldAutoSave || !task) continue;

      const attemptKey = `${tabId || 0}:${mediaUid}`;
      if ((failedAttemptCounts.get(attemptKey) || 0) >= MAX_ATTEMPTS_PER_VISIT) {
        continue;
      }
      if (
        inFlightUids.has(mediaUid) ||
        (urlKey && inFlightUrlKeys.has(urlKey)) ||
        isPendingChromeDownload(mediaUid, urlKey)
      ) {
        continue;
      }

      task.status = "queued";
      inFlightUids.add(mediaUid);
      if (urlKey) inFlightUrlKeys.add(urlKey);
      activeQueue.push(task);
    }
  }

  if (shouldAutoSave) {
    await flushRecognizedTasksForProfile(normalizedHandle, tabId);
  } else {
    await broadcastProfileUpdate(normalizedHandle);
    await notifyTabStats(tabId, normalizedHandle);
  }
  await persistSessionTasks();
}

async function handleGraphQLPayload(msg, sender) {
  const settings = await getSettings();
  const pageHandle = extractProfileHandle(msg.pageUrl);
  const vars = msg.variables || {};
  const userMap = await getUserMap();

  const parsed = parseGraphQLProfilePayload(msg.payload, {
    profileHandleHint: pageHandle || vars.screen_name || "",
    excludeRetweets: settings.excludeRetweets,
    includeVideos: settings.includeVideos,
  });

  if (parsed.userMapping) {
    await setUserMapping(parsed.userMapping.userId, parsed.userMapping.handle);
  } else if (vars.userId && parsed.tweets.length > 0 && parsed.tweets[0].outerAuthorHandle) {
    await setUserMapping(String(vars.userId), parsed.tweets[0].outerAuthorHandle);
  }

  // Determine canonical target profile handle (attribute strictly to requested userId if known)
  let targetHandle = "";
  if (vars.userId && userMap[String(vars.userId)]) {
    targetHandle = userMap[String(vars.userId)];
  } else if (parsed.userMapping?.handle) {
    targetHandle = parsed.userMapping.handle;
  } else if (vars.screen_name) {
    targetHandle = String(vars.screen_name).replace(/^@/, "").toLowerCase();
  } else if (pageHandle) {
    targetHandle = pageHandle;
  }

  if (!targetHandle) return;
  syncTabProfile(sender?.tab?.id, targetHandle, sender?.tab?.url || msg.pageUrl);
  if (!settings.enabled) return;

  // Ensure we only save when inside a profile context (not unrelated background widgets)
  if (!pageHandle && msg.operation === "UserByScreenName") return;

  const ownerFilteredTweets = filterTweetsForProfileOwner(parsed.tweets, targetHandle, msg.pageUrl);

  await enqueueParsedTweets({
    tweets: ownerFilteredTweets,
    skippedRetweetCount: parsed.skippedRetweetCount,
    profileHandle: targetHandle,
    tabId: sender?.tab?.id || null,
    settings,
    source: "graphql",
  });
}

async function handleDomMediaBatch(msg, sender) {
  const settings = await getSettings();
  if (!settings.enabled) return;

  const profileHandle = (msg.profileHandle || extractProfileHandle(msg.pageUrl) || "").toLowerCase();
  if (!profileHandle) return;
  syncTabProfile(sender?.tab?.id, profileHandle, sender?.tab?.url || msg.pageUrl);

  const tweets = Array.isArray(msg.tweets) ? msg.tweets : [];
  if (tweets.length === 0) return;

  await enqueueParsedTweets({
    tweets,
    skippedRetweetCount: 0,
    profileHandle,
    tabId: sender?.tab?.id || null,
    settings,
    source: "dom",
  });
}

async function handleFiberMediaBatch(msg, sender) {
  const settings = await getSettings();
  if (!settings.enabled) return;

  const profileHandle = (msg.profileHandle || extractProfileHandle(msg.pageUrl) || "").toLowerCase();
  if (!profileHandle) return;
  syncTabProfile(sender?.tab?.id, profileHandle, sender?.tab?.url || msg.pageUrl);

  const rawTweets = Array.isArray(msg.rawTweets) ? msg.rawTweets : [];
  const extractedTweets = Array.isArray(msg.extractedTweets) ? msg.extractedTweets : [];

  const normalizedRaw =
    rawTweets.length > 0
      ? normalizeRawTweetList(rawTweets, {
          profileHandleHint: profileHandle,
          excludeRetweets: settings.excludeRetweets,
          includeVideos: settings.includeVideos,
        })
      : { tweets: [], skippedRetweetCount: 0 };

  const normalizedExtracted = extractedTweets
    .filter((t) => t && t.tweetId && Array.isArray(t.media) && t.media.length > 0)
    .map((t) => ({
      ...t,
      media: t.media.map((m) => ({
        ...m,
        urlKey: m.urlKey || normalizeMediaUrlKey(m.url),
        fallbackUrls: Array.isArray(m.fallbackUrls) ? m.fallbackUrls : [],
        hlsUrl: m.hlsUrl || "",
        isHls: Boolean(m.isHls),
      })),
    }));

  const combinedTweets = filterTweetsForProfileOwner(
    [...normalizedRaw.tweets, ...normalizedExtracted],
    profileHandle,
    msg.pageUrl
  );
  if (combinedTweets.length === 0 && normalizedRaw.skippedRetweetCount === 0) return;

  await enqueueParsedTweets({
    tweets: combinedTweets,
    skippedRetweetCount: normalizedRaw.skippedRetweetCount,
    profileHandle,
    tabId: sender?.tab?.id || null,
    settings,
    source: "fiber",
  });
}

function resetPermissionRequiredTasks() {
  for (const session of profileSessionMap.values()) {
    for (const task of session.recognizedTasks.values()) {
      if (
        !session.savedUids.has(task.mediaUid) &&
        (task.status === "permission_required" ||
          task.lastError === "PERMISSION_REQUIRED" ||
          task.lastError === "NO_CUSTOM_HANDLE")
      ) {
        task.status = "pending";
        task.lastError = "";
      }
    }
  }
}

async function flushPendingCustomDirTasks() {
  failedAttemptCounts.clear();
  const snapshot = pendingCustomDirTasks.splice(0, pendingCustomDirTasks.length);
  resetPermissionRequiredTasks();
  await setPermissionWarning(false);

  const settings = await getSettings();
  let queuedCount = 0;

  for (const task of snapshot) {
    if (!settings.enabled || !isProfileTracked(settings, task.profileHandle)) continue;
    const session = getOrCreateProfileSession(task.profileHandle);
    const urlKey = task.media?.urlKey || "";
    if (session.savedUids.has(task.mediaUid) || (urlKey && session.savedUrlKeys.has(urlKey))) {
      continue;
    }
    if (
      !inFlightUids.has(task.mediaUid) &&
      !(urlKey && inFlightUrlKeys.has(urlKey)) &&
      !isPendingChromeDownload(task.mediaUid, urlKey)
    ) {
      task.status = "queued";
      task.lastError = "";
      inFlightUids.add(task.mediaUid);
      if (urlKey) inFlightUrlKeys.add(urlKey);
      activeQueue.push(task);
      queuedCount += 1;
    }
  }

  if (settings.enabled) {
    for (const handle of settings.trackedProfiles || []) {
      queuedCount += await flushRecognizedTasksForProfile(handle);
      await triggerTabRescanForProfile(handle);
    }
  }

  pumpQueue();
  await broadcastAllActiveTabs();
  return queuedCount;
}

function stopPendingReconciler() {
  if (pendingReconcilerTimer) {
    clearInterval(pendingReconcilerTimer);
    pendingReconcilerTimer = null;
  }
}

function ensurePendingReconcilerRunning() {
  if (pendingReconcilerTimer) return;
  pendingReconcilerTimer = setInterval(() => {
    if (inMemoryPendingDownloads.size === 0 && inProgressChromeUids.size === 0) {
      stopPendingReconciler();
      return;
    }
    reconcilePendingDownloads().catch(() => {});
  }, 4000);
}

async function tryMediaFallbackOnInterrupt(info, errorCode, controller = null) {
  if (errorCode === "USER_CANCELED") return false;
  const isVideo = info.mediaType === "video" || info.mediaType === "animated_gif";
  const startTimeoutMs = isVideo ? 25000 : 15000;

  const fallbacks = Array.isArray(info.fallbackUrls) ? info.fallbackUrls : [];
  let idx = Number(info.fallbackIndex) || 0;
  while (idx < fallbacks.length) {
    if (controller?.abortedReason) return false;
    const nextUrl = fallbacks[idx];
    idx += 1;
    try {
      const nextId = await startChromeDownload(
        {
          url: nextUrl,
          filename: info.relativePath,
          conflictAction: "uniquify",
          saveAs: false,
        },
        { timeoutMs: startTimeoutMs, controller }
      );
      await setPendingDownload(nextId, {
        ...info,
        currentUrl: nextUrl,
        fallbackIndex: idx,
        blobUrl: "",
        startedAt: Date.now(),
        lastBytesReceived: 0,
        lastProgressAt: Date.now(),
      });
      return true;
    } catch {
      if (controller?.abortedReason) return false;
      // Try next fallback URL
    }
  }

  if (!info.triedOffscreenFetch && info.currentUrl && info.currentUrl.startsWith("http")) {
    if (controller?.abortedReason) return false;
    try {
      const extMatch = String(info.relativePath || info.filename || "").match(/\.([a-zA-Z0-9]+)$/);
      const fallbackExt = isVideo ? "mp4" : extMatch?.[1]?.toLowerCase() || "jpg";
      const blobRes = await fetchVideoBlobViaOffscreen(info.currentUrl, false, fallbackExt);
      try {
        const nextId = await startChromeDownload(
          {
            url: blobRes.blobUrl,
            filename: info.relativePath,
            conflictAction: "uniquify",
            saveAs: false,
          },
          { timeoutMs: startTimeoutMs, controller }
        );
        await setPendingDownload(nextId, {
          ...info,
          triedOffscreenFetch: true,
          blobUrl: blobRes.blobUrl,
          startedAt: Date.now(),
          lastBytesReceived: 0,
          lastProgressAt: Date.now(),
        });
        return true;
      } catch (err) {
        await revokeOffscreenBlob(blobRes.blobUrl);
        throw err;
      }
    } catch {
      if (controller?.abortedReason) return false;
      info.triedOffscreenFetch = true;
    }
  }

  if (isVideo && info.hlsUrl && !info.triedHls) {
    if (controller?.abortedReason) return false;
    try {
      const hlsRes = await fetchVideoBlobViaOffscreen(info.hlsUrl, true);
      const nextRelPath =
        hlsRes.extension && hlsRes.extension !== "mp4"
          ? replaceFilenameExtension(info.relativePath, hlsRes.extension)
          : info.relativePath;
      try {
        const nextId = await startChromeDownload(
          {
            url: hlsRes.blobUrl,
            filename: nextRelPath,
            conflictAction: "uniquify",
            saveAs: false,
          },
          { timeoutMs: startTimeoutMs, controller }
        );
        await setPendingDownload(nextId, {
          ...info,
          relativePath: nextRelPath,
          triedOffscreenFetch: true,
          triedHls: true,
          blobUrl: hlsRes.blobUrl,
          startedAt: Date.now(),
          lastBytesReceived: 0,
          lastProgressAt: Date.now(),
        });
        return true;
      } catch (err) {
        await revokeOffscreenBlob(hlsRes.blobUrl);
        throw err;
      }
    } catch {
      // Exhausted all fallbacks
    }
  }

  return false;
}

function didDownloadLandInExpectedSubfolder(actualFilename, expectedRelativePath) {
  if (!actualFilename || !expectedRelativePath) return true;
  const normActual = String(actualFilename).replace(/\\/g, "/").toLowerCase();
  const normExpected = String(expectedRelativePath)
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .toLowerCase();
  const lastSlash = normExpected.lastIndexOf("/");
  if (lastSlash <= 0) return true;
  const expectedDir = `/${normExpected.slice(0, lastSlash)}/`;
  return normActual.includes(expectedDir);
}

async function completeChromeDownload(info, downloadId = null, dlItem = null) {
  if (
    !info.retriedMisplacedPath &&
    typeof downloadId === "number" &&
    info.currentUrl &&
    info.currentUrl.startsWith("http")
  ) {
    const item =
      dlItem ||
      (await chrome.downloads.search({ id: downloadId }).catch(() => []))?.[0] ||
      null;
    if (item?.filename && !didDownloadLandInExpectedSubfolder(item.filename, info.relativePath)) {
      try {
        const isVideo = info.mediaType === "video" || info.mediaType === "animated_gif";
        const nextId = await startChromeDownload(
          {
            url: info.currentUrl,
            filename: info.relativePath,
            conflictAction: "uniquify",
            saveAs: false,
          },
          { timeoutMs: isVideo ? 25000 : 15000 }
        );
        await setPendingDownload(nextId, {
          ...info,
          retriedMisplacedPath: true,
          blobUrl: "",
          startedAt: Date.now(),
          lastBytesReceived: 0,
          lastProgressAt: Date.now(),
        });
        await chrome.downloads.removeFile(downloadId).catch(() => {});
        await chrome.downloads.erase({ id: downloadId }).catch(() => {});
        syncKeepaliveAndAlarm();
        return;
      } catch {
        // Fall through and record the already-completed file so no media is lost
      }
    }
  }

  await markDownloaded({
    mediaUid: info.mediaUid,
    urlKey: info.urlKey || "",
    tweetId: info.tweetId || "",
    profileHandle: info.profileHandle,
    authorHandle: info.authorHandle || info.profileHandle,
    filename: info.filename,
    relativePath: info.relativePath || info.filename,
    mediaType: info.mediaType || "photo",
  });
  await recordSavedSuccess(info, info.relativePath || info.filename);
  const rt = await getRuntimeState();
  if (rt.downloadPromptWarning) {
    await setDownloadPromptWarning(false);
  }
  clearInProgressChrome(info.mediaUid, info.urlKey);
  syncKeepaliveAndAlarm();
  pumpQueue();
}

async function finalizeOrFallbackFailedDownload(info, errorCode, { skipFallback = false } = {}) {
  if (!skipFallback) {
    let retried = false;
    try {
      retried = await tryMediaFallbackOnInterrupt(info, errorCode);
    } catch {
      retried = false;
    }
    if (retried) {
      return;
    }
  }

  clearInProgressChrome(info.mediaUid, info.urlKey);
  syncKeepaliveAndAlarm();
  const handle = String(info.profileHandle || "").toLowerCase();
  const session = profileSessionMap.get(handle);
  const failedTask = session?.recognizedTasks.get(info.mediaUid);
  if (failedTask) {
    if (skipFallback) {
      failedTask.status = "pending";
      failedTask.lastError = "";
    } else {
      failedTask.status = "error";
      failedTask.lastError = errorCode;
    }
  }
  await removeDownloaded(info.mediaUid);
  persistSessionTasks().catch(() => {});

  if (!skipFallback) {
    if (errorCode === "USER_CANCELED") {
      await setDownloadPromptWarning(true);
    }
    const attemptKey = `${info.tabId || 0}:${info.mediaUid}`;
    failedAttemptCounts.set(attemptKey, (failedAttemptCounts.get(attemptKey) || 0) + 1);
    await updateRuntimeState((curr) => ({
      ...curr,
      totalErrors: (curr.totalErrors || 0) + 1,
    }));
    await appendRecentLog({
      at: new Date().toISOString(),
      profileHandle: info.profileHandle,
      filename: info.filename,
      error: errorCode,
      status: "interrupted",
    });
  }

  await broadcastProfileUpdate(info.profileHandle);
  pumpQueue();
}

// Track chrome.downloads completion & roll back dedup on failure/cancellation
async function handleDownloadDelta(delta) {
  if (!delta?.state?.current) return;
  const state = delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;

  await ensureTasksRestored();
  const info = await popPendingDownload(delta.id, delta);
  if (!info) {
    return;
  }

  activePendingTransitions += 1;
  if (info.mediaUid) inProgressChromeUids.add(info.mediaUid);
  if (info.urlKey) inProgressChromeUrlKeys.add(info.urlKey);
  try {
    if (info.blobUrl) {
      await revokeOffscreenBlob(info.blobUrl);
    }

    if (state === "complete") {
      await completeChromeDownload(info, delta.id);
      return;
    }

    if (state === "interrupted") {
      const errorCode = delta.error?.current || "DOWNLOAD_INTERRUPTED";
      await finalizeOrFallbackFailedDownload(info, errorCode, { skipFallback: false });
    }
  } finally {
    activePendingTransitions -= 1;
  }
}

function reconcilePendingDownloads({ cancelStalled = false, profileHandle = null } = {}) {
  return withReconcileLock(async () => {
    await ensureTasksRestored();
    const requestedHandle = profileHandle
      ? String(profileHandle).replace(/^@/, "").toLowerCase()
      : null;

    const sessionPending = await getPendingDownloadsMap();
    const combinedPending = new Map([
      ...Object.entries(sessionPending),
      ...Array.from(inMemoryPendingDownloads.entries()),
    ]);

    const now = Date.now();
    for (const [dlIdStr, info] of combinedPending.entries()) {
      const infoHandle = String(info?.profileHandle || "").toLowerCase();
      if (requestedHandle && infoHandle !== requestedHandle) continue;

      const dlId = Number(dlIdStr);
      let dlItem = null;
      try {
        const results = await chrome.downloads.search({ id: dlId });
        dlItem = results?.[0] || null;
      } catch {
        dlItem = null;
      }

      if (dlItem?.state === "complete") {
        const claimed = await popPendingDownload(dlId);
        if (!claimed) continue;
        activePendingTransitions += 1;
        if (claimed.mediaUid) inProgressChromeUids.add(claimed.mediaUid);
        if (claimed.urlKey) inProgressChromeUrlKeys.add(claimed.urlKey);
        try {
          if (claimed.blobUrl) await revokeOffscreenBlob(claimed.blobUrl);
          await completeChromeDownload(claimed, dlId, dlItem);
        } finally {
          activePendingTransitions -= 1;
        }
        continue;
      }

      if (!dlItem || dlItem.state === "interrupted") {
        const claimed = await popPendingDownload(dlId);
        if (!claimed) continue;
        activePendingTransitions += 1;
        if (claimed.mediaUid) inProgressChromeUids.add(claimed.mediaUid);
        if (claimed.urlKey) inProgressChromeUrlKeys.add(claimed.urlKey);
        try {
          if (claimed.blobUrl) await revokeOffscreenBlob(claimed.blobUrl);
          const errCode = dlItem?.error || "DOWNLOAD_INTERRUPTED";
          await finalizeOrFallbackFailedDownload(claimed, errCode, { skipFallback: cancelStalled });
        } finally {
          activePendingTransitions -= 1;
        }
        continue;
      }

      // dlItem.state === "in_progress"
      if (claimedInMemoryNeedsRestore(dlIdStr, info)) {
        inMemoryPendingDownloads.set(dlIdStr, info);
      }
      if (info.mediaUid) inProgressChromeUids.add(info.mediaUid);
      if (info.urlKey) inProgressChromeUrlKeys.add(info.urlKey);
      const activeTask = info.mediaUid
        ? profileSessionMap.get(infoHandle)?.recognizedTasks.get(info.mediaUid)
        : null;
      if (activeTask && activeTask.status !== "downloading") {
        activeTask.status = "downloading";
      }

      const bytes = Number(dlItem.bytesReceived) || 0;
      if (bytes > (Number(info.lastBytesReceived) || 0)) {
        info.lastBytesReceived = bytes;
        info.lastProgressAt = now;
        inMemoryPendingDownloads.set(dlIdStr, info);
      }

      if (dlItem.paused && dlItem.canResume && !cancelStalled) {
        try {
          await chrome.downloads.resume(dlId);
        } catch {
          // Ignore resume failures
        }
      }

      const lastProgressAt = info.lastProgressAt || info.startedAt || now;
      const stalledMs = now - lastProgressAt;
      const isStalled =
        (bytes === 0 && stalledMs >= 18000) || (bytes > 0 && stalledMs >= 40000);

      if (cancelStalled || isStalled) {
        const claimed = await popPendingDownload(dlId);
        if (!claimed) continue;
        activePendingTransitions += 1;
        if (claimed.mediaUid) inProgressChromeUids.add(claimed.mediaUid);
        if (claimed.urlKey) inProgressChromeUrlKeys.add(claimed.urlKey);
        try {
          try {
            await chrome.downloads.cancel(dlId);
          } catch {
            // Ignore cancel errors
          }
          if (claimed.blobUrl) await revokeOffscreenBlob(claimed.blobUrl);
          await finalizeOrFallbackFailedDownload(claimed, "DOWNLOAD_STALLED", {
            skipFallback: cancelStalled,
          });
        } finally {
          activePendingTransitions -= 1;
        }
      }
    }

function findMatchingUnsavedTaskForDownload(
  dlItem,
  requestedHandle = null,
  { allowInProgress = false } = {}
) {
  if (!dlItem) return null;
  const dlUrl = dlItem.url || dlItem.finalUrl || "";
  const dlUrlKey = normalizeMediaUrlKey(dlUrl);
  const dlStartMs = Date.parse(dlItem.startTime || "") || 0;

  for (const [handle, session] of profileSessionMap.entries()) {
    if (requestedHandle && handle !== requestedHandle) continue;
    for (const [uid, task] of session.recognizedTasks.entries()) {
      const uKey = task.media?.urlKey || "";
      if (session.savedUids.has(uid) || (uKey && session.savedUrlKeys.has(uKey))) continue;
      if (!allowInProgress) {
        if (inProgressChromeUids.has(uid) || (uKey && inProgressChromeUrlKeys.has(uKey))) continue;
        if (inFlightUids.has(uid) || (uKey && inFlightUrlKeys.has(uKey))) continue;
      }

      const recMs = Date.parse(task.recognizedAt || "") || 0;
      if (dlStartMs && recMs && dlStartMs < recMs - 5000) continue;

      const urlMatch =
        (dlUrl && (dlUrl === task.media?.url || (task.media?.fallbackUrls || []).includes(dlUrl))) ||
        (dlUrlKey && uKey && dlUrlKey === uKey);
      if (urlMatch) {
        return task;
      }
    }
  }
  return null;
}

function buildAdoptedDownloadInfo(matchedTask, dlItem, relativePath) {
  const now = Date.now();
  const dlUrl = dlItem?.url || dlItem?.finalUrl || "";
  const dlStartMs = Date.parse(dlItem?.startTime || "") || 0;
  return {
    mediaUid: matchedTask.mediaUid,
    tweetId: matchedTask.tweetId,
    urlKey: matchedTask.media?.urlKey || "",
    profileHandle: matchedTask.profileHandle,
    authorHandle: matchedTask.authorHandle,
    filename: matchedTask.filename,
    relativePath,
    mediaType: matchedTask.media?.mediaType || "photo",
    currentUrl: dlUrl || matchedTask.media?.url || "",
    fallbackUrls: matchedTask.media?.fallbackUrls || [],
    fallbackIndex: 0,
    hlsUrl: matchedTask.media?.hlsUrl || "",
    triedOffscreenFetch: Boolean(matchedTask.media?.isHls),
    triedHls: Boolean(matchedTask.media?.isHls),
    blobUrl: "",
    tabId: matchedTask.tabId || null,
    startedAt: dlStartMs || now,
    lastBytesReceived: Number(dlItem?.bytesReceived) || 0,
    lastProgressAt: now,
  };
}

    // Adopt any orphan downloads started by this extension right before SW termination
    // (e.g., Chrome created the download before setPendingDownload persisted its downloadId)
    if (!cancelStalled && chrome?.downloads?.search) {
      let recentDownloads = [];
      try {
        recentDownloads = await chrome.downloads.search({
          orderBy: ["-startTime"],
          limit: 100,
        });
      } catch {
        recentDownloads = [];
      }

      const extId = chrome.runtime?.id;
      for (const dlItem of recentDownloads) {
        if (!dlItem || (dlItem.state !== "complete" && dlItem.state !== "in_progress")) continue;
        if (dlItem.state === "complete" && dlItem.exists === false) continue;
        if (extId && dlItem.byExtensionId && dlItem.byExtensionId !== extId) continue;

        const dlIdStr = String(dlItem.id);
        if (combinedPending.has(dlIdStr)) continue;

        const matchedTask = findMatchingUnsavedTaskForDownload(dlItem, requestedHandle, {
          allowInProgress: false,
        });
        if (!matchedTask) continue;

        const alreadySaved = await hasDownloaded(
          matchedTask.mediaUid,
          matchedTask.media?.urlKey || "",
          matchedTask.profileHandle
        );
        if (alreadySaved) continue;

        matchedTask.wasInFlightStart = false;
        const settings = await getSettings();
        const relativePath = buildRelativeDownloadPath({
          programFolderName: settings.programFolderName,
          profileHandle: matchedTask.profileHandle,
          filename: matchedTask.filename,
        });
        const adoptedInfo = buildAdoptedDownloadInfo(matchedTask, dlItem, relativePath);

        if (dlItem.state === "complete") {
          activePendingTransitions += 1;
          inProgressChromeUids.add(adoptedInfo.mediaUid);
          if (adoptedInfo.urlKey) inProgressChromeUrlKeys.add(adoptedInfo.urlKey);
          try {
            await completeChromeDownload(adoptedInfo, dlItem.id, dlItem);
          } finally {
            activePendingTransitions -= 1;
          }
        } else if (dlItem.state === "in_progress") {
          inProgressChromeUids.add(adoptedInfo.mediaUid);
          if (adoptedInfo.urlKey) inProgressChromeUrlKeys.add(adoptedInfo.urlKey);
          matchedTask.status = "downloading";
          await setPendingDownload(dlItem.id, adoptedInfo);
        }
      }
    }

    if (activeWorkers === 0 && activePendingTransitions === 0) {
      const activeUids = new Set();
      const activeUrlKeys = new Set();
      for (const info of inMemoryPendingDownloads.values()) {
        if (info?.mediaUid) activeUids.add(info.mediaUid);
        if (info?.urlKey) activeUrlKeys.add(info.urlKey);
      }
      for (const uid of Array.from(inProgressChromeUids)) {
        if (!activeUids.has(uid)) inProgressChromeUids.delete(uid);
      }
      for (const urlKey of Array.from(inProgressChromeUrlKeys)) {
        if (!activeUrlKeys.has(urlKey)) inProgressChromeUrlKeys.delete(urlKey);
      }
    }

    if (inMemoryPendingDownloads.size > 0 || inProgressChromeUids.size > 0) {
      ensurePendingReconcilerRunning();
    } else {
      stopPendingReconciler();
    }
    syncKeepaliveAndAlarm();
    pumpQueue();
  });
}

function claimedInMemoryNeedsRestore(dlIdStr, info) {
  return Boolean(info && !inMemoryPendingDownloads.has(dlIdStr));
}

chrome.downloads.onChanged.addListener((delta) => {
  handleDownloadDelta(delta).catch((err) => console.error("[XPMS] downloads.onChanged error:", err));
});

if (chrome?.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    if (chrome.runtime?.id && downloadItem.byExtensionId !== chrome.runtime.id) {
      return;
    }
    const idStr = String(downloadItem.id);
    const memInfo = inMemoryPendingDownloads.get(idStr);
    if (memInfo?.relativePath) {
      suggest({ filename: memInfo.relativePath, conflictAction: "uniquify" });
      return;
    }

    (async () => {
      try {
        await ensureTasksRestored();
        const storedMap = await getPendingDownloadsMap();
        const trackedInfo = inMemoryPendingDownloads.get(idStr) || storedMap[idStr];
        if (trackedInfo?.relativePath) {
          suggest({ filename: trackedInfo.relativePath, conflictAction: "uniquify" });
          return;
        }

        const dlUrl = downloadItem.url || downloadItem.finalUrl || "";
        if (dlUrl && !dlUrl.startsWith("blob:")) {
          const matchedTask = findMatchingUnsavedTaskForDownload(downloadItem, null, {
            allowInProgress: true,
          });
          if (matchedTask) {
            const settings = await getSettings();
            const relativePath = buildRelativeDownloadPath({
              programFolderName: settings.programFolderName,
              profileHandle: matchedTask.profileHandle,
              filename: matchedTask.filename,
            });
            if (
              !activeTaskControllers.has(matchedTask.mediaUid) &&
              !inProgressChromeUids.has(matchedTask.mediaUid)
            ) {
              matchedTask.wasInFlightStart = false;
              matchedTask.status = "downloading";
              inProgressChromeUids.add(matchedTask.mediaUid);
              if (matchedTask.media?.urlKey) {
                inProgressChromeUrlKeys.add(matchedTask.media.urlKey);
              }
              const adoptedInfo = buildAdoptedDownloadInfo(matchedTask, downloadItem, relativePath);
              await setPendingDownload(downloadItem.id, adoptedInfo);
            }
            suggest({ filename: relativePath, conflictAction: "uniquify" });
            return;
          }
        }
      } catch {
        // Fall back to default suggestion
      }
      suggest();
    })();

    return true;
  });
}

function clearTabFailureCounts(tabId) {
  const prefix = `${tabId || 0}:`;
  for (const key of failedAttemptCounts.keys()) {
    if (key.startsWith(prefix)) {
      failedAttemptCounts.delete(key);
    }
  }
}

function clearUnsavedRecognizedForTab(tabId, profileHandle) {
  if (!profileHandle) return;
  const session = profileSessionMap.get(profileHandle);
  if (!session) return;
  let removed = false;
  for (const [uid, task] of session.recognizedTasks.entries()) {
    if (
      task.tabId === tabId &&
      !session.savedUids.has(uid) &&
      !inFlightUids.has(uid) &&
      !isPendingChromeDownload(uid, task.media?.urlKey)
    ) {
      session.recognizedTasks.delete(uid);
      if (task.media?.urlKey) {
        session.recognizedUrlKeys.delete(task.media.urlKey);
      }
      removed = true;
    }
  }
  if (removed) {
    persistSessionTasks().catch(() => {});
  }
}

async function triggerTabRescanForProfile(profileHandle) {
  const normalized = String(profileHandle || "").replace(/^@/, "").toLowerCase();
  if (!normalized) return;
  const tabEntries = await collectActiveXTabs(normalized);
  for (const [tabId] of tabEntries) {
    try {
      await chrome.tabs.sendMessage(tabId, {
        type: MSG.TRIGGER_RESCAN,
        profileHandle: normalized,
      });
    } catch {
      // Ignore closed tabs
    }
  }
}

function pruneRecognizedTasksOnSettingsChange(settings) {
  let changed = false;
  for (const [handle, session] of profileSessionMap.entries()) {
    for (const [uid, task] of session.recognizedTasks.entries()) {
      if (
        session.savedUids.has(uid) ||
        inFlightUids.has(uid) ||
        isPendingChromeDownload(uid, task.media?.urlKey)
      ) {
        continue;
      }
      const dropRt = settings.excludeRetweets && task.isRetweet;
      const dropReply = settings.includeOwnerReplies === false && task.isReply;
      const dropVid =
        !settings.includeVideos &&
        (task.media?.mediaType === "video" || task.media?.mediaType === "animated_gif");
      if (dropRt || dropReply || dropVid) {
        session.recognizedTasks.delete(uid);
        if (task.media?.urlKey) session.recognizedUrlKeys.delete(task.media.urlKey);
        changed = true;
      }
    }
    broadcastProfileUpdate(handle).catch(() => {});
  }
  if (changed) {
    persistSessionTasks().catch(() => {});
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  const prevHandle = activeTabProfileMap.get(tabId);
  activeTabProfileMap.delete(tabId);
  clearTabFailureCounts(tabId);
  if (prevHandle) {
    clearUnsavedRecognizedForTab(tabId, prevHandle);
  }
});

async function openOrFocusTab(targetUrl, urlMatcher) {
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((t) => t.id && t.url && urlMatcher(t.url));
    if (existing?.id) {
      if (existing.windowId) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      await chrome.tabs.update(existing.id, { active: true, url: targetUrl });
      return existing;
    }
  } catch {
    // Fall back to creating a new tab
  }
  return chrome.tabs.create({ url: targetUrl });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  (async () => {
    await ensureTasksRestored();
    switch (msg.type) {
      case MSG.GRAPHQL_PAYLOAD: {
        await handleGraphQLPayload(msg, sender);
        sendResponse({ ok: true });
        return;
      }
      case MSG.DOM_MEDIA_BATCH: {
        await handleDomMediaBatch(msg, sender);
        sendResponse({ ok: true });
        return;
      }
      case MSG.FIBER_MEDIA_BATCH: {
        await handleFiberMediaBatch(msg, sender);
        sendResponse({ ok: true });
        return;
      }
      case MSG.PAGE_CONTEXT_CHANGED: {
        const tabId = sender?.tab?.id;
        if (tabId) {
          clearTabFailureCounts(tabId);
          const prevHandle = activeTabProfileMap.get(tabId);
          if (msg.isFreshPageLoad && msg.profileHandle) {
            clearUnsavedRecognizedForTab(tabId, String(msg.profileHandle).toLowerCase());
          } else if (prevHandle && prevHandle !== msg.profileHandle) {
            clearUnsavedRecognizedForTab(tabId, prevHandle);
          }

          if (msg.profileHandle) {
            const normalized = String(msg.profileHandle).replace(/^@/, "").toLowerCase();
            activeTabProfileMap.set(tabId, normalized);
            await notifyTabStats(tabId, normalized);
          } else {
            activeTabProfileMap.delete(tabId);
          }
        }
        sendResponse({ ok: true });
        return;
      }
      case MSG.REGISTER_PROFILE: {
        const handle = String(msg.profileHandle || "").replace(/^@/, "").toLowerCase();
        if (!handle) {
          sendResponse({ ok: false, error: "INVALID_HANDLE" });
          return;
        }
        syncTabProfile(msg.tabId ?? sender?.tab?.id, handle, sender?.tab?.url || "");
        const current = await getSettings();
        const existingList = Array.isArray(current.trackedProfiles) ? current.trackedProfiles : [];
        const nextList = Array.from(
          new Set([...existingList.map((h) => String(h).toLowerCase()), handle])
        );
        const nextSettings = await saveSettings({ trackedProfiles: nextList });
        failedAttemptCounts.clear();

        const flushedCount = await flushRecognizedTasksForProfile(
          handle,
          msg.tabId ?? sender?.tab?.id ?? null
        );
        await triggerTabRescanForProfile(handle);
        await broadcastProfileUpdate(handle);
        sendResponse({ ok: true, settings: nextSettings, flushedCount });
        return;
      }
      case MSG.UNREGISTER_PROFILE: {
        const handle = String(msg.profileHandle || "").replace(/^@/, "").toLowerCase();
        const current = await getSettings();
        const existingList = Array.isArray(current.trackedProfiles) ? current.trackedProfiles : [];
        const nextList = existingList
          .map((h) => String(h).toLowerCase())
          .filter((h) => h !== handle);
        const nextSettings = await saveSettings({ trackedProfiles: nextList });

        // Remove not-yet-started tasks for this handle from activeQueue
        for (let i = activeQueue.length - 1; i >= 0; i -= 1) {
          if (activeQueue[i].profileHandle === handle) {
            const [removed] = activeQueue.splice(i, 1);
            if (removed.status === "queued") {
              removed.status = "pending";
            }
            inFlightUids.delete(removed.mediaUid);
            if (removed.media?.urlKey) inFlightUrlKeys.delete(removed.media.urlKey);
          }
        }
        await abortActiveTasksForProfile(handle, "UNREGISTERED_ABORTED");
        persistSessionTasks().catch(() => {});
        syncKeepaliveAndAlarm();

        await broadcastProfileUpdate(handle);
        sendResponse({ ok: true, settings: nextSettings });
        return;
      }
      case MSG.OPEN_OPTIONS_REAUTH: {
        const baseUrl = chrome.runtime.getURL("src/options/options.html");
        await openOrFocusTab(`${baseUrl}?reauth=1`, (u) => u.startsWith(baseUrl));
        sendResponse({ ok: true });
        return;
      }
      case MSG.OPEN_CHROME_DOWNLOAD_SETTINGS: {
        await openOrFocusTab("chrome://settings/downloads", (u) =>
          u.startsWith("chrome://settings")
        );
        sendResponse({ ok: true });
        return;
      }
      case MSG.RETRY_UNSAVED: {
        const requestedHandle = msg.profileHandle
          ? String(msg.profileHandle).replace(/^@/, "").toLowerCase()
          : null;

        await abortActiveTasksForProfile(requestedHandle, "RETRY_ABORTED");
        await reconcilePendingDownloads({ cancelStalled: true, profileHandle: requestedHandle });
        failedAttemptCounts.clear();

        const handleSet = new Set(
          requestedHandle ? [requestedHandle] : Array.from(profileSessionMap.keys())
        );
        const activeTabs = await collectActiveXTabs(requestedHandle);
        for (const [, h] of activeTabs) {
          handleSet.add(h);
        }

        let retriedCount = 0;
        for (const handle of handleSet) {
          const session = profileSessionMap.get(handle);
          if (session) {
            for (const task of session.recognizedTasks.values()) {
              const urlKey = task.media?.urlKey || "";
              if (
                !session.savedUids.has(task.mediaUid) &&
                !inFlightUids.has(task.mediaUid) &&
                !isPendingChromeDownload(task.mediaUid, urlKey)
              ) {
                task.status = "pending";
                task.lastError = "";
              }
            }
            retriedCount += await flushRecognizedTasksForProfile(handle);
          }
          await triggerTabRescanForProfile(handle);
          await broadcastProfileUpdate(handle);
        }
        pumpQueue();
        persistSessionTasks().catch(() => {});
        sendResponse({ ok: true, retriedCount });
        return;
      }
      case MSG.GET_STATUS: {
        const [settings, rawRuntime, totalDbCount] = await Promise.all([
          getSettings(),
          getRuntimeState(),
          getTotalDownloadedCount(),
        ]);
        const runtime = { ...rawRuntime };
        if (runtime.customDirNeedsPermission) {
          if (settings.storageMode !== "custom_folder") {
            await setPermissionWarning(false);
            runtime.customDirNeedsPermission = false;
            runtime.pendingQueueCount = 0;
          } else {
            const permCheck = await checkCustomDirPermission({ allowCreateOffscreen: false });
            if (permCheck.permission === "granted") {
              await flushPendingCustomDirTasks();
              runtime.customDirNeedsPermission = false;
              runtime.pendingQueueCount = 0;
            }
          }
        }
        let activeProfileHandle = null;
        let activeTabId = null;
        try {
          const tabs = await chrome.tabs.query({ currentWindow: true });
          const activeTab = tabs.find((t) => t.active);
          if (activeTab?.url) {
            const handle = extractProfileHandle(activeTab.url);
            if (handle) {
              activeProfileHandle = handle;
              activeTabId = activeTab.id || null;
            }
          }
          if (!activeProfileHandle) {
            const xTabs = tabs
              .filter((t) => t.url && extractProfileHandle(t.url))
              .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
            if (xTabs.length > 0) {
              activeProfileHandle = extractProfileHandle(xTabs[0].url);
              activeTabId = xTabs[0].id || null;
            }
          }
        } catch {
          // Ignore
        }
        const activeProfileCounts = activeProfileHandle
          ? getProfileCounts(activeProfileHandle)
          : { saved: 0, unsaved: 0 };
        const unsavedItems = activeProfileHandle
          ? buildUnsavedItemsForProfile(activeProfileHandle, settings, 50)
          : buildAllUnsavedItems(settings, 50);
        sendResponse({
          ok: true,
          settings,
          runtime,
          totalDbCount,
          activeProfileHandle,
          activeTabId,
          isTrackedActiveProfile: activeProfileHandle
            ? isProfileTracked(settings, activeProfileHandle)
            : false,
          activeProfileCounts,
          totalUnsaved: getTotalUnsavedCount(),
          unsavedItems,
        });
        return;
      }
      case MSG.UPDATE_SETTINGS: {
        const next = await saveSettings(msg.settings || {});
        if (next.storageMode === "downloads") {
          pendingCustomDirTasks.length = 0;
          resetPermissionRequiredTasks();
          await setPermissionWarning(false);
        } else if (next.storageMode === "custom_folder") {
          const permCheck = await checkCustomDirPermission({ allowCreateOffscreen: false });
          if (permCheck.permission === "granted") {
            await setPermissionWarning(false);
          }
        }
        pruneRecognizedTasksOnSettingsChange(next);
        if (next.enabled) {
          for (const handle of next.trackedProfiles || []) {
            await flushRecognizedTasksForProfile(handle);
            await triggerTabRescanForProfile(handle);
          }
        }
        sendResponse({ ok: true, settings: next });
        return;
      }
      case MSG.RESET_TO_DEFAULT_STORAGE: {
        await clearDirectoryHandle();
        broadcastHandleClear();
        const next = await saveSettings({
          storageMode: "downloads",
          customDirName: "",
        });
        pendingCustomDirTasks.length = 0;
        resetPermissionRequiredTasks();
        await setPermissionWarning(false);
        if (next.enabled) {
          for (const handle of next.trackedProfiles || []) {
            await flushRecognizedTasksForProfile(handle);
            await triggerTabRescanForProfile(handle);
          }
        }
        sendResponse({ ok: true, settings: next });
        return;
      }
      case MSG.CUSTOM_DIR_REAUTHORIZED: {
        const settings = await getSettings();
        if (settings.storageMode === "custom_folder") {
          await ensureOffscreenDocument().catch(() => {});
        }
        const permCheck =
          settings.storageMode === "custom_folder"
            ? await checkCustomDirPermission({ allowCreateOffscreen: false })
            : { permission: "not_needed", via: "none" };
        const flushed = await flushPendingCustomDirTasks();
        sendResponse({
          ok: true,
          flushed,
          swPermission: permCheck.permission,
          via: permCheck.via,
        });
        return;
      }
      case MSG.GET_PROFILE_COUNTS: {
        const counts = await getDownloadCountsByProfile();
        sendResponse({ ok: true, counts });
        return;
      }
      case MSG.CLEAR_HISTORY: {
        failedAttemptCounts.clear();
        if (msg.profileHandle) {
          const handle = String(msg.profileHandle).replace(/^@/, "").toLowerCase();
          const deleted = await clearProfileHistory(handle);
          const session = profileSessionMap.get(handle);
          if (session) {
            session.savedUids.clear();
            session.savedUrlKeys.clear();
            session.canonicalVideoTweetIds.clear();
          }
          await broadcastProfileUpdate(handle);
          persistSessionTasks().catch(() => {});
          sendResponse({ ok: true, deleted });
        } else {
          await clearAllHistory();
          for (const [handle, session] of profileSessionMap.entries()) {
            session.savedUids.clear();
            session.savedUrlKeys.clear();
            session.canonicalVideoTweetIds.clear();
            await broadcastProfileUpdate(handle);
          }
          await updateRuntimeState({
            totalSaved: 0,
            totalErrors: 0,
            recentLogs: [],
          });
          persistSessionTasks().catch(() => {});
          sendResponse({ ok: true, deletedAll: true });
        }
        return;
      }
      default:
        sendResponse({ ok: false, error: "UNKNOWN_MESSAGE" });
    }
  })().catch((err) => {
    console.error("[XPMS] Message error:", msg.type, err);
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
