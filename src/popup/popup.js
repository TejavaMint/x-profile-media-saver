import { MSG } from "../shared/constants.js";
import { loadDirectoryHandle } from "../shared/db.js";

const el = {
  enabled: document.getElementById("opt-enabled"),
  excludeRetweets: document.getElementById("opt-exclude-retweets"),
  includeOwnerReplies: document.getElementById("opt-include-owner-replies"),
  includeVideos: document.getElementById("opt-include-videos"),
  showHud: document.getElementById("opt-show-hud"),
  activeProfile: document.getElementById("active-profile"),
  profileTrackBadge: document.getElementById("profile-track-badge"),
  profileTrackHint: document.getElementById("profile-track-hint"),
  btnToggleProfileWatch: document.getElementById("btn-toggle-profile-watch"),
  trackedCount: document.getElementById("tracked-count"),
  trackedProfilesList: document.getElementById("tracked-profiles-list"),
  permissionAlert: document.getElementById("permission-alert"),
  btnReauth: document.getElementById("btn-reauth"),
  btnAlertUseDownloads: document.getElementById("btn-alert-use-downloads"),
  downloadPromptAlert: document.getElementById("download-prompt-alert"),
  btnOpenChromeDlSettings: document.getElementById("btn-open-chrome-dl-settings"),
  storageModeBadge: document.getElementById("storage-mode-badge"),
  storagePathPreview: document.getElementById("storage-path-preview"),
  btnOpenOptions: document.getElementById("btn-open-options"),
  btnOpenDownloads: document.getElementById("btn-open-downloads"),
  btnResetDefault: document.getElementById("btn-reset-default"),
  statTotalDb: document.getElementById("stat-total-db"),
  statSessionSaved: document.getElementById("stat-session-saved"),
  statUnsaved: document.getElementById("stat-unsaved"),
  unsavedCard: document.getElementById("unsaved-card"),
  unsavedListCount: document.getElementById("unsaved-list-count"),
  unsavedList: document.getElementById("unsaved-list"),
  btnRetryUnsaved: document.getElementById("btn-retry-unsaved"),
  recentList: document.getElementById("recent-list"),
  btnManageHistory: document.getElementById("btn-manage-history"),
};

let currentActiveHandle = null;
let currentActiveTabId = null;
let currentIsTracked = false;
let autoHealAttempted = false;

async function tryAutoHealCustomDirPermission() {
  try {
    const handle = await loadDirectoryHandle();
    if (!handle) return;
    const perm = await handle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") return;
    try {
      const ch = new BroadcastChannel("xpms-fs-handle");
      ch.postMessage({ type: "XPMS_SET_LIVE_DIR_HANDLE", handle });
      ch.close();
    } catch {
      // Ignore BroadcastChannel errors
    }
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
    await chrome.runtime.sendMessage({ type: MSG.CUSTOM_DIR_REAUTHORIZED });
    await refresh();
  } catch {
    // Ignore permission auto-heal check errors
  }
}

function renderTrackedProfiles(list) {
  const handles = Array.isArray(list) ? list : [];
  el.trackedCount.textContent = String(handles.length);
  el.trackedProfilesList.innerHTML = "";

  if (handles.length === 0) {
    const span = document.createElement("span");
    span.className = "chip-empty";
    span.textContent = "등록된 프로필이 없습니다.";
    el.trackedProfilesList.appendChild(span);
    return;
  }

  for (const handle of handles) {
    const chip = document.createElement("span");
    chip.className = "chip";

    const label = document.createElement("span");
    label.textContent = `@${handle}`;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.title = `@${handle} 등록 해제`;
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: MSG.UNREGISTER_PROFILE,
        profileHandle: handle,
      });
      await refresh();
    });

    chip.appendChild(label);
    chip.appendChild(removeBtn);
    el.trackedProfilesList.appendChild(chip);
  }
}

function renderUnsavedItems(items, isTrackedForView) {
  const list = Array.isArray(items) ? items : [];
  el.unsavedListCount.textContent = String(list.length);
  el.unsavedList.innerHTML = "";

  if (list.length === 0) {
    el.unsavedCard.hidden = true;
    return;
  }

  el.unsavedCard.hidden = false;
  const hasRetryable = list.some(
    (item) =>
      item.reasonCode === "error" ||
      item.reasonCode === "queued" ||
      item.reasonCode === "downloading" ||
      item.reasonCode === "pending"
  );
  el.btnRetryUnsaved.hidden = !isTrackedForView && !currentActiveHandle && !hasRetryable;

  for (const item of list) {
    const li = document.createElement("li");
    if (item.reasonCode === "error" || item.reasonCode === "permission_required") {
      li.className = "is-error";
    }

    const nameRow = document.createElement("div");
    nameRow.className = "unsaved-name";
    const typeLabel =
      item.mediaType === "video"
        ? "[영상]"
        : item.mediaType === "animated_gif"
        ? "[GIF]"
        : "[사진]";
    nameRow.textContent = `${typeLabel} ${item.filename}`;

    const metaRow = document.createElement("div");
    metaRow.className = "unsaved-meta";

    const reasonSpan = document.createElement("span");
    const reasonClass =
      item.reasonCode === "error" || item.reasonCode === "permission_required"
        ? "error"
        : item.reasonCode === "downloading"
        ? "downloading"
        : "pending";
    reasonSpan.className = `unsaved-reason ${reasonClass}`;
    const errSuffix = item.lastError ? ` (${item.lastError})` : "";
    reasonSpan.textContent = `@${item.profileHandle} · ${item.source} · ${item.reasonLabel}${errSuffix}`;

    const linksSpan = document.createElement("span");
    linksSpan.className = "unsaved-links";
    if (item.tweetUrl && String(item.tweetUrl).startsWith("https://")) {
      const tweetA = document.createElement("a");
      tweetA.href = item.tweetUrl;
      tweetA.target = "_blank";
      tweetA.rel = "noopener noreferrer";
      tweetA.textContent = "트윗";
      linksSpan.appendChild(tweetA);
    }
    if (item.url && /^https?:\/\//i.test(item.url)) {
      const mediaA = document.createElement("a");
      mediaA.href = item.url;
      mediaA.target = "_blank";
      mediaA.rel = "noopener noreferrer";
      mediaA.textContent = "원본";
      linksSpan.appendChild(mediaA);
    }

    metaRow.appendChild(reasonSpan);
    metaRow.appendChild(linksSpan);
    li.appendChild(nameRow);
    li.appendChild(metaRow);
    el.unsavedList.appendChild(li);
  }
}

function renderState(res) {
  if (!res?.ok) return;
  const {
    settings,
    runtime,
    totalDbCount,
    activeProfileHandle,
    activeTabId,
    isTrackedActiveProfile,
    activeProfileCounts,
    totalUnsaved,
    unsavedItems,
  } = res;

  currentActiveHandle = activeProfileHandle || null;
  currentActiveTabId = activeTabId || null;
  currentIsTracked = Boolean(isTrackedActiveProfile);

  el.enabled.checked = settings.enabled !== false;
  el.excludeRetweets.checked = settings.excludeRetweets !== false;
  el.includeOwnerReplies.checked = settings.includeOwnerReplies !== false;
  el.includeVideos.checked = settings.includeVideos !== false;
  el.showHud.checked = settings.showHud !== false;

  el.activeProfile.textContent = currentActiveHandle
    ? `현재 프로필: @${currentActiveHandle}`
    : "등록된 프로필에 한해 자동 저장";

  if (!currentActiveHandle) {
    el.profileTrackBadge.textContent = "프로필 아님";
    el.profileTrackBadge.className = "pill";
    el.profileTrackHint.textContent = "X 프로필 페이지(x.com/<계정명>)에 들어가서 등록 버튼을 누르세요.";
    el.btnToggleProfileWatch.disabled = true;
    el.btnToggleProfileWatch.className = "btn btn-primary btn-full";
    el.btnToggleProfileWatch.textContent = "X 프로필 페이지에서 등록 가능";
  } else if (currentIsTracked) {
    el.profileTrackBadge.textContent = "등록됨";
    el.profileTrackBadge.className = "pill custom";
    el.profileTrackHint.textContent = `@${currentActiveHandle} 프로필은 기억되어 자동으로 미디어를 저장합니다.`;
    el.btnToggleProfileWatch.disabled = false;
    el.btnToggleProfileWatch.className = "btn btn-danger btn-full";
    el.btnToggleProfileWatch.textContent = `@${currentActiveHandle} 자동 저장 해제`;
  } else {
    el.profileTrackBadge.textContent = "미등록";
    el.profileTrackBadge.className = "pill";
    el.profileTrackHint.textContent = "등록 버튼을 누르면 이 프로필을 기억하고 인식된 미디어를 바로 저장합니다.";
    el.btnToggleProfileWatch.disabled = false;
    el.btnToggleProfileWatch.className = "btn btn-primary btn-full";
    el.btnToggleProfileWatch.textContent = `@${currentActiveHandle} 자동 저장 등록 (기억하기)`;
  }

  renderTrackedProfiles(settings.trackedProfiles);

  const progFolder = settings.programFolderName || "XProfileMediaSaver";
  const isCustom = settings.storageMode === "custom_folder";
  el.storageModeBadge.textContent = isCustom
    ? `사용자 지정 (${settings.customDirName || "폴더"})`
    : "기본 다운로드 폴더";
  el.storageModeBadge.className = isCustom ? "pill custom" : "pill";

  const rootLabel = isCustom ? (settings.customDirName || "선택폴더") : "다운로드";
  el.storagePathPreview.textContent = `${rootLabel}/${progFolder}/<계정명>/`;
  el.btnOpenDownloads.hidden = isCustom;
  el.btnResetDefault.hidden = !isCustom;

  const needsPerm = isCustom && Boolean(runtime.customDirNeedsPermission);
  el.permissionAlert.hidden = !needsPerm;
  el.downloadPromptAlert.hidden = !Boolean(runtime.downloadPromptWarning);
  if (!needsPerm) {
    autoHealAttempted = false;
  } else if (!autoHealAttempted) {
    autoHealAttempted = true;
    tryAutoHealCustomDirPermission().catch(() => {});
  }

  const unsavedCount = currentActiveHandle
    ? Number(activeProfileCounts?.unsaved ?? 0)
    : Number(totalUnsaved ?? 0);

  el.statTotalDb.textContent = String(totalDbCount ?? 0);
  el.statSessionSaved.textContent = String(runtime.totalSaved ?? 0);
  el.statUnsaved.textContent = String(unsavedCount);
  el.statUnsaved.className = unsavedCount > 0 ? "stat-num pending" : "stat-num";

  renderUnsavedItems(unsavedItems, currentIsTracked);

  const logs = Array.isArray(runtime.recentLogs) ? runtime.recentLogs.slice(0, 5) : [];
  el.recentList.innerHTML = "";
  if (logs.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "아직 저장된 미디어가 없습니다.";
    el.recentList.appendChild(li);
  } else {
    for (const item of logs) {
      const li = document.createElement("li");
      if (item.status === "error" || item.status === "interrupted") {
        li.className = "error";
        li.textContent = `[오류] @${item.profileHandle}: ${item.filename} (${item.error || item.status})`;
      } else {
        const typeLabel =
          item.mediaType === "video"
            ? "[영상]"
            : item.mediaType === "animated_gif"
            ? "[GIF]"
            : "[사진]";
        li.textContent = `${typeLabel} @${item.profileHandle} · ${item.filename}`;
      }
      el.recentList.appendChild(li);
    }
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_STATUS });
  renderState(res);
}

async function saveCheckboxSetting(key, value) {
  await chrome.runtime.sendMessage({
    type: MSG.UPDATE_SETTINGS,
    settings: { [key]: value },
  });
  await refresh();
}

el.btnToggleProfileWatch.addEventListener("click", async () => {
  if (!currentActiveHandle) return;
  if (currentIsTracked) {
    await chrome.runtime.sendMessage({
      type: MSG.UNREGISTER_PROFILE,
      profileHandle: currentActiveHandle,
    });
  } else {
    await chrome.runtime.sendMessage({
      type: MSG.REGISTER_PROFILE,
      profileHandle: currentActiveHandle,
      tabId: currentActiveTabId,
    });
  }
  await refresh();
});

el.enabled.addEventListener("change", () => saveCheckboxSetting("enabled", el.enabled.checked));
el.excludeRetweets.addEventListener("change", () =>
  saveCheckboxSetting("excludeRetweets", el.excludeRetweets.checked)
);
el.includeOwnerReplies.addEventListener("change", () =>
  saveCheckboxSetting("includeOwnerReplies", el.includeOwnerReplies.checked)
);
el.includeVideos.addEventListener("change", () =>
  saveCheckboxSetting("includeVideos", el.includeVideos.checked)
);
el.showHud.addEventListener("change", () => saveCheckboxSetting("showHud", el.showHud.checked));

el.btnRetryUnsaved.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({
    type: MSG.RETRY_UNSAVED,
    profileHandle: currentActiveHandle || null,
  });
  await refresh();
});

el.btnOpenOptions.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

el.btnOpenDownloads.addEventListener("click", () => {
  if (chrome?.downloads?.showDefaultFolder) {
    chrome.downloads.showDefaultFolder();
  }
});

el.btnManageHistory.addEventListener("click", () => {
  const url = chrome.runtime.getURL("src/options/options.html#history");
  chrome.tabs.create({ url });
});

el.btnReauth.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: MSG.OPEN_OPTIONS_REAUTH });
});

el.btnOpenChromeDlSettings.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: MSG.OPEN_CHROME_DOWNLOAD_SETTINGS });
});

el.btnAlertUseDownloads.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({
    type: MSG.UPDATE_SETTINGS,
    settings: { storageMode: "downloads" },
  });
  await refresh();
});

el.btnResetDefault.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: MSG.RESET_TO_DEFAULT_STORAGE });
  await refresh();
});

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.xpms_settings || changes.xpms_runtime)) {
      refresh().catch(() => {});
    }
  });
}

setInterval(() => {
  refresh().catch(() => {});
}, 800);

refresh().catch((err) => console.error("[XPMS Popup]", err));
