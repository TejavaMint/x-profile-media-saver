import { DEFAULT_SETTINGS, STORAGE_KEYS } from "./constants.js";

export const DEFAULT_RUNTIME = Object.freeze({
  totalSaved: 0,
  totalErrors: 0,
  customDirNeedsPermission: false,
  downloadPromptWarning: false,
  pendingQueueCount: 0,
  recentLogs: [],
});

let runtimeMutex = Promise.resolve();

function withRuntimeLock(fn) {
  const next = runtimeMutex.then(fn, fn);
  runtimeMutex = next.catch(() => {});
  return next;
}

export async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...(result[STORAGE_KEYS.SETTINGS] || {}),
  };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = {
    ...current,
    ...partial,
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

export async function getRuntimeState() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME);
  return {
    ...DEFAULT_RUNTIME,
    ...(result[STORAGE_KEYS.RUNTIME] || {}),
  };
}

export function updateRuntimeState(mutatorOrPartial) {
  return withRuntimeLock(async () => {
    const current = await getRuntimeState();
    const next =
      typeof mutatorOrPartial === "function"
        ? mutatorOrPartial(current)
        : { ...current, ...mutatorOrPartial };
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME]: next });
    return next;
  });
}

export function appendRecentLog(entry) {
  return updateRuntimeState((curr) => {
    const logs = Array.isArray(curr.recentLogs) ? curr.recentLogs : [];
    const nextLogs = [entry, ...logs].slice(0, 50);
    return {
      ...curr,
      recentLogs: nextLogs,
    };
  });
}
