import { sanitizeSegment } from "./filename.js";
import { fetchHlsVideoChunks } from "./hlsDownloader.js";

/**
 * Replaces or appends the file extension cleanly.
 */
export function replaceFilenameExtension(filenameOrPath, newExt) {
  if (!newExt) return filenameOrPath;
  const cleanExt = String(newExt).replace(/^\./, "").toLowerCase();
  if (/\.[^./\\]+$/.test(filenameOrPath)) {
    return filenameOrPath.replace(/\.[^./\\]+$/, `.${cleanExt}`);
  }
  return `${filenameOrPath}.${cleanExt}`;
}

/**
 * Checks if an error indicates missing File System Access permission.
 */
export function isPermissionDeniedError(err) {
  return (
    err?.message === "PERMISSION_REQUIRED" ||
    err?.name === "NotAllowedError" ||
    err?.name === "SecurityError"
  );
}

/**
 * Resolves a non-colliding FileSystemFileHandle inside dirHandle.
 */
export async function ensureUniqueFileHandle(dirHandle, desiredName) {
  const dotIdx = desiredName.lastIndexOf(".");
  const base = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName;
  const ext = dotIdx > 0 ? desiredName.slice(dotIdx) : "";

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? desiredName : `${base} (${attempt})${ext}`;
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      // File already exists -> try next candidate
    } catch (err) {
      if (err && err.name === "NotFoundError") {
        return dirHandle.getFileHandle(candidate, { create: true });
      }
      throw err;
    }
  }
  return dirHandle.getFileHandle(`${base}_${Date.now()}${ext}`, { create: true });
}

/**
 * Fetches a media resource with timeout and bounded retries for 5xx/network faults.
 */
export async function fetchWithTimeoutAndRetry(url, { timeoutMs = 25000, maxRetries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (response.ok) {
        return response;
      }
      if (response.status >= 400 && response.status < 500) {
        throw new Error(`HTTP ${response.status} (${response.statusText})`);
      }
      lastErr = new Error(`HTTP ${response.status} (${response.statusText})`);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (err?.message?.startsWith("HTTP 4")) throw err;
    }
    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr || new Error("FETCH_FAILED");
}

/**
 * Writes a task's media payload to <rootHandle>/<programFolder>/<profileHandle>/<file>.
 */
export async function writeTaskToDirectoryHandle(rootHandle, task, settings) {
  if (!rootHandle) {
    throw new Error("NO_CUSTOM_HANDLE");
  }
  const perm = await rootHandle.queryPermission({ mode: "readwrite" });
  if (perm !== "granted") {
    throw new Error("PERMISSION_REQUIRED");
  }

  let buffer = null;
  let chunks = null;
  let desiredFilename = task.filename;

  const isVideo = task.media?.mediaType === "video" || task.media?.mediaType === "animated_gif";
  const fetchTimeoutMs = isVideo ? 45000 : 25000;

  if (!task.media.isHls) {
    const candidates = [task.media.url, ...(task.media.fallbackUrls || [])];
    let lastErr = null;
    for (const url of candidates) {
      try {
        const response = await fetchWithTimeoutAndRetry(url, { timeoutMs: fetchTimeoutMs, maxRetries: 1 });
        buffer = await response.arrayBuffer();
        if (buffer.byteLength > 0) break;
      } catch (err) {
        lastErr = err;
        buffer = null;
      }
    }
    if (!buffer && task.media.hlsUrl) {
      const hlsRes = await fetchHlsVideoChunks(task.media.hlsUrl);
      chunks = hlsRes.chunks;
      desiredFilename = replaceFilenameExtension(desiredFilename, hlsRes.extension);
    } else if (!buffer) {
      throw lastErr || new Error("CUSTOM_FOLDER_DOWNLOAD_FAILED");
    }
  } else {
    const hlsRes = await fetchHlsVideoChunks(task.media.url);
    chunks = hlsRes.chunks;
    desiredFilename = replaceFilenameExtension(desiredFilename, hlsRes.extension);
  }

  const safeProgramRaw = sanitizeSegment(settings.programFolderName, "XProfileMediaSaver");
  const safeProgram = Array.from(safeProgramRaw).slice(0, 40).join("").trim() || "XProfileMediaSaver";
  const safeProfile = sanitizeSegment(task.profileHandle, "unknown");

  let programDir;
  let accountDir;
  let fileHandle;
  try {
    programDir = await rootHandle.getDirectoryHandle(safeProgram, { create: true });
    accountDir = await programDir.getDirectoryHandle(safeProfile, { create: true });
    fileHandle = await ensureUniqueFileHandle(accountDir, desiredFilename);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      throw new Error("PERMISSION_REQUIRED");
    }
    throw err;
  }

  let writable;
  try {
    writable = await fileHandle.createWritable();
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      throw new Error("PERMISSION_REQUIRED");
    }
    throw err;
  }

  try {
    if (chunks) {
      for (const chunk of chunks) {
        await writable.write(chunk);
      }
    } else {
      await writable.write(buffer);
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // Ignore abort errors
    }
    if (isPermissionDeniedError(err)) {
      throw new Error("PERMISSION_REQUIRED");
    }
    throw err;
  }

  return `${settings.customDirName || rootHandle.name}/${safeProgram}/${safeProfile}/${fileHandle.name}`;
}
