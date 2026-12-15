import { MSG } from "../shared/constants.js";
import { loadDirectoryHandle, saveDirectoryHandle } from "../shared/db.js";
import { buildMediaFilename, buildRelativeDownloadPath } from "../shared/filename.js";

const el = {
  reauthBanner: document.getElementById("reauth-banner"),
  reauthFeedback: document.getElementById("reauth-feedback"),
  btnReauthBanner: document.getElementById("btn-reauth-banner"),
  btnSwitchDownloadsBanner: document.getElementById("btn-switch-downloads-banner"),
  modeDownloads: document.getElementById("mode-downloads"),
  modeCustom: document.getElementById("mode-custom"),
  customDirName: document.getElementById("custom-dir-name"),
  customPermStatus: document.getElementById("custom-perm-status"),
  btnPickFolder: document.getElementById("btn-pick-folder"),
  btnReauthFolder: document.getElementById("btn-reauth-folder"),
  btnTestWrite: document.getElementById("btn-test-write"),
  btnChromeDownloadSettings: document.getElementById("btn-chrome-download-settings"),
  folderFeedback: document.getElementById("folder-feedback"),
  inputProgramFolder: document.getElementById("input-program-folder"),
  selectTimeSep: document.getElementById("select-time-sep"),
  inputMaxCaption: document.getElementById("input-max-caption"),
  inputScrollInterval: document.getElementById("input-scroll-interval"),
  excludeRetweets: document.getElementById("opt-exclude-retweets"),
  includeOwnerReplies: document.getElementById("opt-include-owner-replies"),
  includeVideos: document.getElementById("opt-include-videos"),
  showHud: document.getElementById("opt-show-hud"),
  previewSingle: document.getElementById("preview-single"),
  previewMulti: document.getElementById("preview-multi"),
  saveStatusMsg: document.getElementById("save-status-msg"),
  btnSaveSettings: document.getElementById("btn-save-settings"),
  historyList: document.getElementById("history-list"),
  optionsTrackedList: document.getElementById("options-tracked-list"),
  btnClearAllHistory: document.getElementById("btn-clear-all-history"),
};

let currentSettings = null;
let currentRuntime = null;
let cachedDirHandle = null;

function clearReauthQueryParam() {
  if (!location.search) return;
  const params = new URLSearchParams(location.search);
  if (!params.has("reauth")) return;
  params.delete("reauth");
  const nextQuery = params.toString();
  const nextUrl = `${location.pathname}${nextQuery ? `?${nextQuery}` : ""}${location.hash}`;
  try {
    history.replaceState(null, "", nextUrl);
  } catch {
    // Ignore history replaceState errors
  }
}

function showBannerFeedback(message) {
  el.folderFeedback.textContent = message;
  if (message) {
    el.reauthFeedback.textContent = message;
    el.reauthFeedback.hidden = false;
  } else {
    el.reauthFeedback.textContent = "";
    el.reauthFeedback.hidden = true;
  }
}

async function broadcastLiveDirHandle(handle) {
  if (!handle) return;
  try {
    const sw =
      navigator.serviceWorker?.controller ||
      (await navigator.serviceWorker?.ready)?.active;
    if (sw) {
      sw.postMessage({ type: "XPMS_SET_LIVE_DIR_HANDLE", handle });
    }
  } catch {
    // Ignore SW postMessage failure
  }
  try {
    const ch = new BroadcastChannel("xpms-fs-handle");
    ch.postMessage({ type: "XPMS_SET_LIVE_DIR_HANDLE", handle });
    ch.close();
  } catch {
    // Ignore BroadcastChannel failure
  }
}

async function shareLiveDirHandle(handle, { persist = true } = {}) {
  if (!handle) return;
  if (persist) {
    await saveDirectoryHandle(handle);
  }
  await broadcastLiveDirHandle(handle);
}

function updatePreview() {
  const progFolder = el.inputProgramFolder.value.trim() || "XProfileMediaSaver";
  const timeSep = el.selectTimeSep.value || "-";
  const maxCap = Number(el.inputMaxCaption.value) || 60;
  const isCustom = el.modeCustom.checked;
  const rootLabel = isCustom ? (el.customDirName.textContent || "선택폴더") : "다운로드";

  const sampleDate = new Date(2026, 10, 11, 11, 11, 11);
  const singleFile = buildMediaFilename({
    account: "example_user",
    createdAt: sampleDate,
    text: "오늘 그린 새 일러스트입니다! https://t.co/xyz",
    index: 1,
    totalMedia: 1,
    extension: "jpg",
    timeSeparator: timeSep,
    maxCaptionLength: maxCap,
  });
  const multiFile = buildMediaFilename({
    account: "example_user",
    createdAt: sampleDate,
    text: "여러 장 올리는 피드 테스트",
    index: 2,
    totalMedia: 3,
    extension: "png",
    timeSeparator: timeSep,
    maxCaptionLength: maxCap,
  });

  el.previewSingle.textContent = `단일: ${rootLabel}/${buildRelativeDownloadPath({
    programFolderName: progFolder,
    profileHandle: "example_user",
    filename: singleFile,
  })}`;
  el.previewMulti.textContent = `다중: ${rootLabel}/${buildRelativeDownloadPath({
    programFolderName: progFolder,
    profileHandle: "example_user",
    filename: multiFile,
  })}`;
}

async function refreshFolderPermissionStatus() {
  const handle = await loadDirectoryHandle();
  cachedDirHandle = handle;
  const isCustomMode = currentSettings?.storageMode === "custom_folder";

  if (!handle) {
    el.customDirName.textContent = currentSettings?.customDirName || "선택되지 않음";
    el.customPermStatus.textContent = "미지정";
    el.customPermStatus.className = "perm-pill";
    el.btnReauthFolder.hidden = true;
    if (!isCustomMode) {
      el.reauthBanner.hidden = true;
      el.reauthFeedback.hidden = true;
      clearReauthQueryParam();
      if (currentRuntime?.customDirNeedsPermission) {
        currentRuntime.customDirNeedsPermission = false;
        await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED }).catch(() => {});
      }
    } else {
      const hasReauthParam = new URLSearchParams(location.search).get("reauth") === "1";
      el.reauthBanner.hidden = !(hasReauthParam || currentRuntime?.customDirNeedsPermission);
    }
    return;
  }

  el.customDirName.textContent = handle.name || currentSettings?.customDirName || "선택된 폴더";
  const perm = await handle.queryPermission({ mode: "readwrite" });

  if (!isCustomMode) {
    el.customPermStatus.textContent = perm === "granted" ? "쓰기 허용됨" : "재승인 필요";
    el.customPermStatus.className = perm === "granted" ? "perm-pill granted" : "perm-pill prompt";
    el.btnReauthFolder.hidden = true;
    el.reauthBanner.hidden = true;
    el.reauthFeedback.hidden = true;
    clearReauthQueryParam();
    if (currentRuntime?.customDirNeedsPermission) {
      currentRuntime.customDirNeedsPermission = false;
      await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED }).catch(() => {});
    }
    return;
  }

  if (perm === "granted") {
    el.customPermStatus.textContent = "쓰기 허용됨";
    el.customPermStatus.className = "perm-pill granted";
    el.btnReauthFolder.hidden = true;
    el.reauthBanner.hidden = true;
    el.reauthFeedback.hidden = true;
    clearReauthQueryParam();
    await broadcastLiveDirHandle(handle);
    if (currentRuntime?.customDirNeedsPermission) {
      currentRuntime.customDirNeedsPermission = false;
      await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED }).catch(() => {});
    }
  } else {
    el.customPermStatus.textContent = "재승인 필요";
    el.customPermStatus.className = "perm-pill prompt";
    el.btnReauthFolder.hidden = false;
    el.reauthBanner.hidden = false;
  }
}

async function pickCustomFolder() {
  try {
    if (typeof window.showDirectoryPicker !== "function") {
      showBannerFeedback("이 브라우저는 사용자 폴더 선택 API(showDirectoryPicker)를 지원하지 않습니다.");
      return;
    }
    const dirHandle = await window.showDirectoryPicker({
      id: "x-profile-media-saver",
      mode: "readwrite",
    });
    let perm = await dirHandle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") {
      perm = await dirHandle.requestPermission({ mode: "readwrite" });
    }
    if (perm !== "granted") {
      showBannerFeedback("폴더 쓰기 권한이 거부되었습니다.");
      return;
    }

    cachedDirHandle = dirHandle;
    await shareLiveDirHandle(dirHandle);
    el.modeCustom.checked = true;
    el.modeDownloads.checked = false;
    el.reauthBanner.hidden = true;
    el.reauthFeedback.hidden = true;
    clearReauthQueryParam();
    await chrome.runtime.sendMessage({
      type: MSG.UPDATE_SETTINGS,
      settings: {
        storageMode: "custom_folder",
        customDirName: dirHandle.name,
      },
    });
    const reauthRes = await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED });
    await broadcastLiveDirHandle(dirHandle);
    el.reauthFeedback.hidden = true;
    el.folderFeedback.textContent =
      reauthRes?.flushed > 0
        ? `저장 위치가 '${dirHandle.name}' 폴더로 지정되었으며 대기 중이던 ${reauthRes.flushed}개 작업을 재개했습니다.`
        : `저장 위치가 '${dirHandle.name}' 폴더로 지정되었습니다.`;
    await loadAll();
  } catch (err) {
    if (err?.name === "AbortError") return;
    showBannerFeedback(`폴더 선택 오류: ${err?.message || err}`);
  }
}

async function reauthorizeCustomFolder() {
  try {
    let handle = cachedDirHandle;
    if (!handle) {
      handle = await loadDirectoryHandle();
      cachedDirHandle = handle;
    }
    if (!handle) {
      await pickCustomFolder();
      return;
    }
    const perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm === "granted") {
      cachedDirHandle = handle;
      el.reauthBanner.hidden = true;
      el.btnReauthFolder.hidden = true;
      el.reauthFeedback.hidden = true;
      el.reauthFeedback.textContent = "";
      clearReauthQueryParam();
      await shareLiveDirHandle(handle);
      const res = await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED });
      await broadcastLiveDirHandle(handle);
      currentRuntime = { ...(currentRuntime || {}), customDirNeedsPermission: false };
      el.folderFeedback.textContent =
        res?.flushed > 0
          ? `폴더 쓰기 권한이 다시 허용되었으며 대기 중이던 ${res.flushed}개 저장 작업을 재개했습니다.`
          : "폴더 쓰기 권한이 다시 허용되었습니다.";
      await refreshFolderPermissionStatus();
    } else {
      showBannerFeedback("권한 허용이 취소되었습니다. '권한 다시 허용하기'에서 허용하거나 '기본 다운로드 폴더로 전환'을 선택하세요.");
    }
  } catch (err) {
    showBannerFeedback(`권한 재승인 오류: ${err?.message || err}`);
  }
}

async function testCustomFolderWrite() {
  try {
    let handle = cachedDirHandle;
    if (!handle) {
      handle = await loadDirectoryHandle();
      cachedDirHandle = handle;
    }
    if (!handle) {
      el.folderFeedback.textContent = "먼저 '폴더 선택...'으로 사용자 지정 폴더를 선택해주세요.";
      return;
    }
    let perm = await handle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") {
      perm = await handle.requestPermission({ mode: "readwrite" });
    }
    if (perm !== "granted") {
      showBannerFeedback("쓰기 권한이 필요합니다.");
      return;
    }
    const progName = el.inputProgramFolder.value.trim() || "XProfileMediaSaver";
    const progDir = await handle.getDirectoryHandle(progName, { create: true });
    const testFile = await progDir.getFileHandle(".xpms_write_test.txt", { create: true });
    const writable = await testFile.createWritable();
    await writable.write("write ok");
    await writable.close();
    await progDir.removeEntry(".xpms_write_test.txt");
    await shareLiveDirHandle(handle);
    await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED });
    await broadcastLiveDirHandle(handle);
    el.reauthBanner.hidden = true;
    el.reauthFeedback.hidden = true;
    clearReauthQueryParam();
    el.folderFeedback.textContent = `쓰기 테스트 성공: '${handle.name}/${progName}/' 생성 및 쓰기 확인 완료.`;
    await refreshFolderPermissionStatus();
  } catch (err) {
    showBannerFeedback(`쓰기 테스트 실패: ${err?.message || err}`);
  }
}

async function switchToDefaultDownloadsMode() {
  await chrome.runtime.sendMessage({
    type: MSG.UPDATE_SETTINGS,
    settings: { storageMode: "downloads" },
  });
  currentSettings = { ...(currentSettings || {}), storageMode: "downloads" };
  currentRuntime = { ...(currentRuntime || {}), customDirNeedsPermission: false };
  el.modeDownloads.checked = true;
  el.modeCustom.checked = false;
  el.reauthBanner.hidden = true;
  el.btnReauthFolder.hidden = true;
  el.reauthFeedback.hidden = true;
  el.reauthFeedback.textContent = "";
  clearReauthQueryParam();
  el.folderFeedback.textContent = "기본 다운로드 폴더 저장 모드로 전환했습니다.";
  updatePreview();
  await refreshFolderPermissionStatus();
}

async function renderHistory() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_PROFILE_COUNTS });
  const counts = res?.counts || {};
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);

  el.historyList.innerHTML = "";
  if (entries.length === 0) {
    el.historyList.innerHTML = '<div class="empty">저장된 이력이 없습니다.</div>';
    return;
  }

  for (const [handle, count] of entries) {
    const row = document.createElement("div");
    row.className = "history-item";
    const info = document.createElement("span");
    info.textContent = `@${handle} — ${count}개 저장됨`;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary";
    btn.textContent = "이 계정 이력 초기화";
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: MSG.CLEAR_HISTORY, profileHandle: handle });
      await renderHistory();
    });

    row.appendChild(info);
    row.appendChild(btn);
    el.historyList.appendChild(row);
  }
}

async function saveAllSettings() {
  const storageMode = el.modeCustom.checked ? "custom_folder" : "downloads";
  if (storageMode === "custom_folder") {
    const handle = await loadDirectoryHandle();
    if (!handle) {
      el.folderFeedback.textContent = "사용자 지정 폴더를 먼저 선택해주세요.";
      el.modeDownloads.checked = true;
      return;
    }
  }

  const next = {
    storageMode,
    programFolderName: el.inputProgramFolder.value.trim() || "XProfileMediaSaver",
    timeSeparator: el.selectTimeSep.value || "-",
    maxCaptionLength: Math.max(0, Math.min(140, Number(el.inputMaxCaption.value) || 60)),
    autoScrollIntervalMs: Math.max(600, Math.min(10000, Number(el.inputScrollInterval.value) || 1400)),
    excludeRetweets: el.excludeRetweets.checked,
    includeOwnerReplies: el.includeOwnerReplies.checked,
    includeVideos: el.includeVideos.checked,
    showHud: el.showHud.checked,
  };

  await chrome.runtime.sendMessage({ type: MSG.UPDATE_SETTINGS, settings: next });
  el.saveStatusMsg.textContent = "설정이 저장되었습니다.";
  setTimeout(() => {
    el.saveStatusMsg.textContent = "";
  }, 2500);
  await loadAll();
}

async function loadAll() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_STATUS });
  if (!res?.ok) return;
  const s = res.settings;
  currentSettings = s;
  currentRuntime = res.runtime || {};

  el.modeDownloads.checked = s.storageMode !== "custom_folder";
  el.modeCustom.checked = s.storageMode === "custom_folder";
  el.inputProgramFolder.value = s.programFolderName || "XProfileMediaSaver";
  el.selectTimeSep.value = s.timeSeparator || "-";
  el.inputMaxCaption.value = String(s.maxCaptionLength ?? 60);
  el.inputScrollInterval.value = String(s.autoScrollIntervalMs ?? 1400);
  el.excludeRetweets.checked = s.excludeRetweets !== false;
  el.includeOwnerReplies.checked = s.includeOwnerReplies !== false;
  el.includeVideos.checked = s.includeVideos !== false;
  el.showHud.checked = s.showHud !== false;

  const params = new URLSearchParams(location.search);
  const showBanner =
    s.storageMode === "custom_folder" &&
    (params.get("reauth") === "1" || Boolean(currentRuntime.customDirNeedsPermission));
  el.reauthBanner.hidden = !showBanner;

  await refreshFolderPermissionStatus();
  updatePreview();
  renderTrackedList(s.trackedProfiles);
  await renderHistory();
}

function renderTrackedList(list) {
  const handles = Array.isArray(list) ? list : [];
  el.optionsTrackedList.innerHTML = "";
  if (handles.length === 0) {
    el.optionsTrackedList.innerHTML = '<div class="empty">등록된 프로필이 없습니다.</div>';
    return;
  }
  for (const handle of handles) {
    const row = document.createElement("div");
    row.className = "history-item";
    const info = document.createElement("span");
    info.textContent = `@${handle}`;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary";
    btn.textContent = "등록 해제";
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: MSG.UNREGISTER_PROFILE,
        profileHandle: handle,
      });
      await loadAll();
    });

    row.appendChild(info);
    row.appendChild(btn);
    el.optionsTrackedList.appendChild(row);
  }
}

el.btnPickFolder.addEventListener("click", pickCustomFolder);
el.btnReauthFolder.addEventListener("click", reauthorizeCustomFolder);
el.btnReauthBanner.addEventListener("click", reauthorizeCustomFolder);
el.btnSwitchDownloadsBanner.addEventListener("click", switchToDefaultDownloadsMode);
el.btnTestWrite.addEventListener("click", testCustomFolderWrite);
el.btnChromeDownloadSettings.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: MSG.OPEN_CHROME_DOWNLOAD_SETTINGS });
});
el.btnSaveSettings.addEventListener("click", saveAllSettings);

el.modeDownloads.addEventListener("change", async () => {
  if (el.modeDownloads.checked) {
    await switchToDefaultDownloadsMode();
  }
});

el.modeCustom.addEventListener("change", async () => {
  if (el.modeCustom.checked) {
    const handle = await loadDirectoryHandle();
    if (!handle) {
      await pickCustomFolder();
    } else {
      await chrome.runtime.sendMessage({
        type: MSG.UPDATE_SETTINGS,
        settings: { storageMode: "custom_folder" },
      });
      currentSettings = { ...(currentSettings || {}), storageMode: "custom_folder" };
      await refreshFolderPermissionStatus();
    }
    updatePreview();
  }
});

el.inputProgramFolder.addEventListener("input", updatePreview);
el.selectTimeSep.addEventListener("change", updatePreview);
el.inputMaxCaption.addEventListener("input", updatePreview);

el.btnClearAllHistory.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: MSG.CLEAR_HISTORY });
  await renderHistory();
});

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.xpms_settings?.newValue) {
      currentSettings = { ...(currentSettings || {}), ...changes.xpms_settings.newValue };
      el.modeDownloads.checked = currentSettings.storageMode !== "custom_folder";
      el.modeCustom.checked = currentSettings.storageMode === "custom_folder";
      updatePreview();
    }
    if (changes.xpms_runtime?.newValue) {
      currentRuntime = { ...(currentRuntime || {}), ...changes.xpms_runtime.newValue };
    }
    if (changes.xpms_settings || changes.xpms_runtime) {
      refreshFolderPermissionStatus().catch(() => {});
    }
  });
}

loadAll().catch((err) => console.error("[XPMS Options]", err));
