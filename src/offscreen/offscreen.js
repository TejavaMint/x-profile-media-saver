import { MSG } from "../shared/constants.js";
import { isPermissionDeniedError, writeTaskToDirectoryHandle } from "../shared/customFolderWriter.js";
import { loadDirectoryHandle } from "../shared/db.js";
import { fetchHlsVideoChunks } from "../shared/hlsDownloader.js";

const activeBlobUrls = new Set();
let liveRootHandle = null;

try {
  const fsChannel = new BroadcastChannel("xpms-fs-handle");
  fsChannel.addEventListener("message", (event) => {
    const data = event?.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "XPMS_SET_LIVE_DIR_HANDLE") {
      liveRootHandle = data.handle || null;
    } else if (data.type === "XPMS_CLEAR_LIVE_DIR_HANDLE") {
      liveRootHandle = null;
    }
  });
} catch {
  // BroadcastChannel unavailable in restricted contexts
}

async function inspectOffscreenDirHandle() {
  let perm = "none";
  if (liveRootHandle) {
    try {
      perm = await liveRootHandle.queryPermission({ mode: "readwrite" });
      if (perm === "granted") {
        return { hasHandle: true, permission: "granted", handle: liveRootHandle };
      }
    } catch {
      // Fall back to IndexedDB handle
    }
  }

  const dbHandle = await loadDirectoryHandle();
  if (dbHandle) {
    try {
      const dbPerm = await dbHandle.queryPermission({ mode: "readwrite" });
      if (dbPerm === "granted") {
        liveRootHandle = dbHandle;
        return { hasHandle: true, permission: "granted", handle: dbHandle };
      }
      perm = dbPerm;
    } catch {
      perm = "prompt";
    }
  }

  return {
    hasHandle: Boolean(liveRootHandle || dbHandle),
    permission: perm,
    handle: null,
  };
}

async function fetchDirectVideoBlob(url, timeoutMs = 35000, defaultExt = "mp4") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} (${resp.statusText})`);
    }
    const blob = await resp.blob();
    if (!blob || blob.size === 0) {
      throw new Error("EMPTY_MEDIA_BLOB");
    }
    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.add(blobUrl);
    return {
      ok: true,
      blobUrl,
      extension: defaultExt || "mp4",
      byteLength: blob.size,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHlsVideoBlob(url) {
  const { chunks, mimeType, extension, totalBytes } = await fetchHlsVideoChunks(url);
  const blob = new Blob(chunks, { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  activeBlobUrls.add(blobUrl);
  return {
    ok: true,
    blobUrl,
    extension,
    byteLength: totalBytes || blob.size,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === MSG.OFFSCREEN_FETCH_VIDEO_BLOB) {
    (async () => {
      const result = msg.isHls
        ? await fetchHlsVideoBlob(msg.url)
        : await fetchDirectVideoBlob(msg.url, 35000, msg.extension || "mp4");
      sendResponse(result);
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });
    return true;
  }

  if (msg.type === MSG.OFFSCREEN_REVOKE_BLOB) {
    if (msg.blobUrl && activeBlobUrls.has(msg.blobUrl)) {
      URL.revokeObjectURL(msg.blobUrl);
      activeBlobUrls.delete(msg.blobUrl);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_CHECK_DIR_PERMISSION) {
    (async () => {
      const { hasHandle, permission } = await inspectOffscreenDirHandle();
      sendResponse({ ok: true, hasHandle, permission });
    })().catch((err) => {
      sendResponse({ ok: false, hasHandle: false, permission: "none", error: err?.message || String(err) });
    });
    return true;
  }

  if (msg.type === MSG.OFFSCREEN_WRITE_CUSTOM_FILE) {
    (async () => {
      const { hasHandle, handle } = await inspectOffscreenDirHandle();
      if (!handle) {
        const code = hasHandle ? "PERMISSION_REQUIRED" : "NO_CUSTOM_HANDLE";
        sendResponse({ ok: false, code, error: code });
        return;
      }
      try {
        const savedLocation = await writeTaskToDirectoryHandle(handle, msg.task, msg.settings);
        sendResponse({ ok: true, savedLocation });
      } catch (err) {
        const code = isPermissionDeniedError(err) ? "PERMISSION_REQUIRED" : "WRITE_ERROR";
        sendResponse({ ok: false, code, error: err?.message || String(err) });
      }
    })().catch((err) => {
      sendResponse({ ok: false, code: "WRITE_ERROR", error: err?.message || String(err) });
    });
    return true;
  }

  return false;
});
