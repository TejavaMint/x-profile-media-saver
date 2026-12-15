(() => {
  if (window.__xpmsContentBridgeInstalled) return;
  window.__xpmsContentBridgeInstalled = true;

  const HOOK_SOURCE = "X_PROFILE_MEDIA_SAVER_HOOK";
  const RESERVED_ROUTES = new Set([
    "home",
    "explore",
    "notifications",
    "messages",
    "i",
    "search",
    "settings",
    "compose",
    "login",
    "logout",
    "signup",
    "lists",
    "bookmarks",
    "communities",
    "hashtag",
    "intent",
    "tos",
    "privacy",
    "about",
    "help",
    "premium",
    "verified",
    "jobs",
    "share",
    "download",
  ]);
  const PROFILE_SUBROUTES = new Set(["media", "with_replies", "highlights", "likes", "videos", "articles"]);

  const state = {
    enabled: true,
    excludeRetweets: true,
    includeOwnerReplies: true,
    showHud: true,
    autoScrollIntervalMs: 1400,
    trackedProfiles: new Set(),
    currentHandle: null,
    lastUrl: location.href,
    stats: {
      saved: 0,
      unsaved: 0,
      unsavedItems: [],
      isTracked: false,
      customDirNeedsPermission: false,
      downloadPromptWarning: false,
    },
    autoScrolling: false,
    scrollCompleted: false,
    autoScrollTimer: null,
    unchangedScrollCount: 0,
    lastScrollHeight: 0,
    seenDomTweetKeys: new Set(),
    scanTimer: null,
    togglingTrack: false,
    unsavedDrawerOpen: false,
  };

  function extractProfileHandle(urlString) {
    try {
      const parsed = new URL(urlString);
      const host = parsed.hostname.toLowerCase();
      if (
        host !== "x.com" &&
        host !== "www.x.com" &&
        host !== "twitter.com" &&
        host !== "www.twitter.com" &&
        host !== "mobile.twitter.com"
      ) {
        return null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length === 0) return null;
      const first = segments[0].replace(/^@/, "");
      if (!first || RESERVED_ROUTES.has(first.toLowerCase())) return null;
      if (!/^[a-zA-Z0-9_]{1,15}$/.test(first)) return null;
      if (segments.length === 1) return first.toLowerCase();
      if (segments.length === 2 && PROFILE_SUBROUTES.has(segments[1].toLowerCase())) {
        return first.toLowerCase();
      }
      if (segments.length === 3 && segments[1].toLowerCase() === "status" && /^\d+$/.test(segments[2])) {
        return first.toLowerCase();
      }
      if (
        segments.length === 5 &&
        segments[1].toLowerCase() === "status" &&
        /^\d+$/.test(segments[2]) &&
        (segments[3].toLowerCase() === "photo" || segments[3].toLowerCase() === "video")
      ) {
        return first.toLowerCase();
      }
      return null;
    } catch {
      return null;
    }
  }

  function upgradePhotoUrlToOrig(urlString) {
    try {
      const parsed = new URL(urlString);
      if (!parsed.hostname.endsWith("pbs.twimg.com") || !parsed.pathname.includes("/media/")) {
        return urlString;
      }
      const colonIdx = parsed.pathname.lastIndexOf(":");
      if (colonIdx > parsed.pathname.lastIndexOf("/")) {
        parsed.pathname = parsed.pathname.slice(0, colonIdx);
      }
      const extMatch = parsed.pathname.match(/\.([a-zA-Z0-9]{2,5})$/);
      if (extMatch) {
        if (!parsed.searchParams.has("format")) {
          parsed.searchParams.set("format", extMatch[1].toLowerCase());
        }
        parsed.pathname = parsed.pathname.slice(0, -extMatch[0].length);
      }
      parsed.searchParams.set("name", "orig");
      return parsed.toString();
    } catch {
      return urlString;
    }
  }

  function normalizeMediaUrlKey(urlString) {
    try {
      const parsed = new URL(urlString);
      let pathname = parsed.pathname;
      const colonIdx = pathname.lastIndexOf(":");
      if (colonIdx > pathname.lastIndexOf("/")) {
        pathname = pathname.slice(0, colonIdx);
      }
      const dotIdx = pathname.lastIndexOf(".");
      const slashIdx = pathname.lastIndexOf("/");
      let format = parsed.searchParams.get("format")?.toLowerCase() || "";
      if (dotIdx > slashIdx) {
        if (!format) format = pathname.slice(dotIdx + 1).toLowerCase();
        pathname = pathname.slice(0, dotIdx);
      }
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith("pbs.twimg.com")) {
        return `${host}${pathname}${format ? `.${format}` : ""}`;
      }
      return `${host}${parsed.pathname}`;
    } catch {
      return urlString;
    }
  }

  function safeSendMessage(message) {
    try {
      if (!chrome?.runtime?.id) return Promise.resolve(null);
      return chrome.runtime.sendMessage(message).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  // --- Shadow DOM HUD ---
  let hudRefs = null;

  function ensureHud() {
    if (hudRefs && document.documentElement.contains(hudRefs.host)) {
      return hudRefs;
    }
    if (!document.body && !document.documentElement) return null;

    const host = document.createElement("div");
    host.id = "xpms-hud-host";
    host.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";

    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        .card {
          background: rgba(15, 20, 25, 0.92);
          color: #f7f9f9;
          border: 1px solid rgba(255, 255, 255, 0.16);
          border-radius: 14px;
          padding: 10px 13px;
          min-width: 220px;
          max-width: 280px;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          backdrop-filter: blur(8px);
          font-size: 12px;
          line-height: 1.45;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          margin-bottom: 6px;
        }
        .title {
          font-weight: 700;
          color: #1d9bf0;
          font-size: 12px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .badge {
          font-size: 10px;
          padding: 2px 6px;
          border-radius: 999px;
          background: rgba(0, 186, 124, 0.2);
          color: #00ba7c;
          font-weight: 600;
          flex-shrink: 0;
        }
        .badge.off {
          background: rgba(139, 152, 165, 0.22);
          color: #8b98a5;
        }
        .grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 6px;
          text-align: center;
          margin: 6px 0 8px;
          padding: 6px 0;
          border-top: 1px solid rgba(255, 255, 255, 0.1);
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        }
        .num { font-size: 14px; font-weight: 700; color: #ffffff; }
        .num.pending { color: #ffad1f; }
        .num.clickable { text-decoration: underline dotted; }
        .grid-cell-btn {
          cursor: pointer;
          border-radius: 6px;
          padding: 2px 4px;
          transition: background 0.15s;
        }
        .grid-cell-btn:hover { background: rgba(255, 255, 255, 0.08); }
        .lbl { font-size: 10px; color: #8b98a5; }
        .unsaved-panel {
          max-height: 160px;
          overflow-y: auto;
          font-size: 10px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
          margin: -2px 0 8px;
          padding: 0 0 6px;
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .unsaved-item {
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 6px;
          padding: 4px 6px;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .unsaved-item.is-error { border-color: rgba(244, 33, 46, 0.5); }
        .unsaved-item-name {
          color: #f7f9f9;
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .unsaved-item-meta {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          color: #8b98a5;
        }
        .unsaved-item-reason.err { color: #ff8089; }
        .unsaved-item-reason.pend { color: #ffad1f; }
        .unsaved-item-link {
          color: #1d9bf0;
          text-decoration: none;
          flex-shrink: 0;
        }
        .unsaved-item-link:hover { text-decoration: underline; }
        .actions { display: flex; flex-direction: column; gap: 6px; }
        button {
          width: 100%;
          cursor: pointer;
          border: 0;
          border-radius: 8px;
          padding: 6px 8px;
          font-size: 11px;
          font-weight: 600;
          background: #1d9bf0;
          color: #fff;
        }
        button:disabled { opacity: 0.6; cursor: default; }
        button.track-add { background: #00ba7c; color: #fff; }
        button.track-remove {
          background: rgba(244, 33, 46, 0.16);
          color: #ff6b78;
          border: 1px solid rgba(244, 33, 46, 0.45);
        }
        button.retry {
          background: #ffad1f;
          color: #111;
          padding: 4px 6px;
          font-size: 10px;
        }
        button.stop { background: #f4212e; }
        button.warn { background: #ffad1f; color: #111; }
        button:hover:not(:disabled) { opacity: 0.9; }
      </style>
      <div class="card">
        <div class="header">
          <div class="title" id="xpms-handle">@profile</div>
          <div class="badge off" id="xpms-status">미등록</div>
        </div>
        <div class="grid">
          <div><div class="num" id="xpms-saved">0</div><div class="lbl">저장됨</div></div>
          <div class="grid-cell-btn" id="xpms-unsaved-toggle" title="클릭하여 미저장 파일 목록 확인">
            <div class="num" id="xpms-unsaved">0</div>
            <div class="lbl">미저장</div>
          </div>
        </div>
        <div class="unsaved-panel" id="xpms-unsaved-panel" style="display:none;"></div>
        <div class="actions">
          <button id="xpms-track-btn" class="track-add" type="button">프로필 등록</button>
          <button id="xpms-scroll-btn" type="button">끝까지 자동 스크롤</button>
          <button id="xpms-reauth-btn" class="warn" type="button" style="display:none;">폴더 권한 재승인</button>
          <button id="xpms-prompt-warn-btn" class="warn" type="button" style="display:none;">Chrome 저장위치 확인 끄기</button>
        </div>
      </div>
    `;

    (document.body || document.documentElement).appendChild(host);

    const unsavedToggle = shadow.getElementById("xpms-unsaved-toggle");
    const unsavedPanel = shadow.getElementById("xpms-unsaved-panel");
    const trackBtn = shadow.getElementById("xpms-track-btn");
    const scrollBtn = shadow.getElementById("xpms-scroll-btn");
    const reauthBtn = shadow.getElementById("xpms-reauth-btn");
    const promptWarnBtn = shadow.getElementById("xpms-prompt-warn-btn");

    unsavedToggle.addEventListener("click", () => {
      const unsavedCount = Number(state.stats.unsaved) || 0;
      if (unsavedCount > 0 || state.unsavedDrawerOpen) {
        state.unsavedDrawerOpen = !state.unsavedDrawerOpen;
        renderHud();
      }
    });

    unsavedPanel.addEventListener("click", (e) => {
      const retryEl = e.target?.closest?.("#xpms-retry-btn");
      if (retryEl && state.currentHandle) {
        safeSendMessage({
          type: "RETRY_UNSAVED",
          profileHandle: state.currentHandle,
        });
      }
    });

    trackBtn.addEventListener("click", async () => {
      const handle = state.currentHandle;
      if (!handle || state.togglingTrack) return;
      const currentlyTracked = state.trackedProfiles.has(handle);
      state.togglingTrack = true;
      renderHud();
      try {
        const res = await safeSendMessage({
          type: currentlyTracked ? "UNREGISTER_PROFILE" : "REGISTER_PROFILE",
          profileHandle: handle,
        });
        if (res?.ok && Array.isArray(res.settings?.trackedProfiles)) {
          state.trackedProfiles = new Set(
            res.settings.trackedProfiles
              .map((h) => String(h).replace(/^@/, "").toLowerCase())
              .filter(Boolean)
          );
          state.stats.isTracked = state.trackedProfiles.has(handle);
        }
      } finally {
        state.togglingTrack = false;
        renderHud();
      }
    });

    scrollBtn.addEventListener("click", () => {
      if (state.autoScrolling) {
        stopAutoScroll();
      } else {
        startAutoScroll();
      }
    });

    reauthBtn.addEventListener("click", () => {
      safeSendMessage({ type: "OPEN_OPTIONS_REAUTH" });
    });

    promptWarnBtn.addEventListener("click", () => {
      safeSendMessage({ type: "OPEN_CHROME_DOWNLOAD_SETTINGS" });
    });

    hudRefs = {
      host,
      handleEl: shadow.getElementById("xpms-handle"),
      statusEl: shadow.getElementById("xpms-status"),
      savedEl: shadow.getElementById("xpms-saved"),
      unsavedEl: shadow.getElementById("xpms-unsaved"),
      unsavedToggle,
      unsavedPanel,
      trackBtn,
      scrollBtn,
      reauthBtn,
      promptWarnBtn,
    };

    return hudRefs;
  }

  function renderUnsavedDrawer(refs, isTracked, unsavedCount) {
    if (unsavedCount === 0) {
      state.unsavedDrawerOpen = false;
    }
    if (!state.unsavedDrawerOpen || unsavedCount === 0) {
      refs.unsavedPanel.style.display = "none";
      refs.unsavedPanel.innerHTML = "";
      return;
    }

    refs.unsavedPanel.style.display = "flex";
    refs.unsavedPanel.innerHTML = "";
    const items = Array.isArray(state.stats.unsavedItems) ? state.stats.unsavedItems : [];

    if (items.length === 0) {
      const note = document.createElement("div");
      note.className = "unsaved-item";
      note.textContent = "상태 정보를 불러오는 중...";
      refs.unsavedPanel.appendChild(note);
      return;
    }

    for (const item of items) {
      const row = document.createElement("div");
      row.className =
        item.reasonCode === "error" || item.reasonCode === "permission_required"
          ? "unsaved-item is-error"
          : "unsaved-item";

      const nameDiv = document.createElement("div");
      nameDiv.className = "unsaved-item-name";
      const tag =
        item.mediaType === "video"
          ? "[영상]"
          : item.mediaType === "animated_gif"
          ? "[GIF]"
          : "[사진]";
      nameDiv.textContent = `${tag} ${item.filename}`;
      nameDiv.title = item.filename;

      const metaDiv = document.createElement("div");
      metaDiv.className = "unsaved-item-meta";

      const reasonSpan = document.createElement("span");
      const cls =
        item.reasonCode === "error" || item.reasonCode === "permission_required"
          ? "err"
          : "pend";
      reasonSpan.className = `unsaved-item-reason ${cls}`;
      const errTxt = item.lastError ? ` (${item.lastError})` : "";
      reasonSpan.textContent = `${item.reasonLabel}${errTxt}`;

      metaDiv.appendChild(reasonSpan);
      if (item.tweetUrl && String(item.tweetUrl).startsWith("https://")) {
        const link = document.createElement("a");
        link.className = "unsaved-item-link";
        link.href = item.tweetUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "트윗";
        metaDiv.appendChild(link);
      }

      row.appendChild(nameDiv);
      row.appendChild(metaDiv);
      refs.unsavedPanel.appendChild(row);
    }

    const canRetry =
      isTracked &&
      items.some(
        (it) =>
          it.reasonCode === "error" ||
          it.reasonCode === "queued" ||
          it.reasonCode === "downloading" ||
          it.reasonCode === "pending"
      );
    if (canRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.id = "xpms-retry-btn";
      retryBtn.className = "retry";
      retryBtn.type = "button";
      retryBtn.textContent = "미저장 다시 시도";
      refs.unsavedPanel.appendChild(retryBtn);
    }
  }

  function renderHud() {
    if (!state.showHud || !state.currentHandle) {
      if (hudRefs?.host) hudRefs.host.style.display = "none";
      return;
    }
    const refs = ensureHud();
    if (!refs) return;

    const isTracked = state.trackedProfiles.has(state.currentHandle);
    const savedCount = Number(state.stats.saved) || 0;
    const unsavedCount = Number(state.stats.unsaved) || 0;

    refs.host.style.display = "block";
    refs.handleEl.textContent = `@${state.currentHandle}`;
    if (!state.enabled) {
      refs.statusEl.textContent = "일시정지";
      refs.statusEl.className = "badge off";
    } else if (!isTracked) {
      refs.statusEl.textContent = "미등록";
      refs.statusEl.className = "badge off";
    } else if (state.autoScrolling) {
      refs.statusEl.textContent = "스크롤 중";
      refs.statusEl.className = "badge";
    } else if (state.scrollCompleted) {
      refs.statusEl.textContent = "자동 스크롤 완료";
      refs.statusEl.className = "badge";
    } else {
      refs.statusEl.textContent = "자동 저장 중";
      refs.statusEl.className = "badge";
    }

    refs.savedEl.textContent = String(savedCount);
    refs.unsavedEl.textContent = String(unsavedCount);
    refs.unsavedEl.className =
      unsavedCount > 0 ? "num pending clickable" : "num";

    renderUnsavedDrawer(refs, isTracked, unsavedCount);

    refs.trackBtn.disabled = state.togglingTrack;
    if (isTracked) {
      refs.trackBtn.textContent = "등록 취소";
      refs.trackBtn.className = "track-remove";
    } else {
      refs.trackBtn.textContent = "프로필 등록";
      refs.trackBtn.className = "track-add";
    }

    refs.scrollBtn.textContent = state.autoScrolling ? "자동 스크롤 정지" : "끝까지 자동 스크롤";
    refs.scrollBtn.className = state.autoScrolling ? "stop" : "";
    refs.reauthBtn.style.display = state.stats.customDirNeedsPermission ? "block" : "none";
    refs.promptWarnBtn.style.display = state.stats.downloadPromptWarning ? "block" : "none";
  }

  // --- Polite Auto-Scroller ---
  function stopAutoScroll(completed = false) {
    state.autoScrolling = false;
    state.scrollCompleted = Boolean(completed);
    if (state.autoScrollTimer) {
      clearTimeout(state.autoScrollTimer);
      state.autoScrollTimer = null;
    }
    renderHud();
  }

  function stepAutoScroll() {
    if (!state.autoScrolling || !state.currentHandle) {
      stopAutoScroll(false);
      return;
    }

    const docHeight = document.documentElement?.scrollHeight || document.body?.scrollHeight || 0;
    const atBottom = window.innerHeight + window.scrollY >= docHeight - 60;

    if (docHeight === state.lastScrollHeight && atBottom) {
      state.unchangedScrollCount += 1;
    } else {
      state.unchangedScrollCount = 0;
    }
    state.lastScrollHeight = docHeight;

    if (state.unchangedScrollCount >= 4) {
      stopAutoScroll(true);
      return;
    }

    window.scrollBy({ top: Math.max(400, Math.round(window.innerHeight * 0.85)), behavior: "smooth" });
    state.autoScrollTimer = setTimeout(stepAutoScroll, Math.max(600, state.autoScrollIntervalMs || 1400));
  }

  function startAutoScroll() {
    if (!state.currentHandle || state.autoScrolling) return;
    state.autoScrolling = true;
    state.scrollCompleted = false;
    state.unchangedScrollCount = 0;
    state.lastScrollHeight = document.documentElement?.scrollHeight || 0;
    renderHud();
    stepAutoScroll();
  }

  function isInsideQuotedCard(el, article) {
    const quoteLink = el.closest('div[role="link"][tabindex="0"]');
    if (!quoteLink || !article.contains(quoteLink)) return false;
    const qUser = quoteLink.querySelector('[data-testid="User-Name"]');
    if (!qUser) return false;
    const articleUser = article.querySelector('[data-testid="User-Name"]');
    return !articleUser || qUser !== articleUser;
  }

  function isArticleReply(article, tweetId) {
    const statusMatch = location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)/);
    if (statusMatch && tweetId && tweetId !== statusMatch[1]) {
      return true;
    }
    const nonBodyNodes = article.querySelectorAll("div[dir], span");
    for (const el of nonBodyNodes) {
      if (el.closest('[data-testid="tweetText"]')) continue;
      if (isInsideQuotedCard(el, article)) continue;
      const t = (el.textContent || "").trim().toLowerCase();
      if (!t || t.length > 80) continue;
      if (t.includes("replying to") || t.includes("님에게 보내는 답글") || t.includes("返信先")) {
        return true;
      }
    }
    return false;
  }

  // --- DOM Fallback Scanner (captures hydrated photos if GraphQL cache skipped network) ---
  function extractMediaFromArticle(article, profileHandle) {
    if (article.dataset.xpmsStale === "1") return null;

    const statusLinks = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    let tweetId = "";
    let authorHandle = "";

    for (const a of statusLinks) {
      if (isInsideQuotedCard(a, article)) {
        continue;
      }
      const href = a.getAttribute("href") || "";
      const match = href.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
      if (match) {
        // Prefer link wrapping <time> as canonical tweet status link
        if (a.querySelector("time") || !tweetId) {
          authorHandle = match[1].toLowerCase();
          tweetId = match[2];
          if (a.querySelector("time")) break;
        }
      }
    }

    if (!tweetId) return null;

    // Skip promoted tweets in DOM
    if (article.querySelector('[data-testid="placementTracking"]') && !article.querySelector("time")) {
      return null;
    }

    const socialContext = article.querySelector('[data-testid="socialContext"]');
    const socialText = (socialContext?.textContent || "").toLowerCase();
    const hasRepostBanner =
      Boolean(socialContext) &&
      (socialText.includes("repost") ||
        socialText.includes("retweet") ||
        socialText.includes("재게시") ||
        socialText.includes("리트윗") ||
        socialText.includes("リポスト") ||
        socialText.includes("リツイート"));

    // Skip unrelated author cards (e.g. reply parent context or stale SPA tweet) unless it's an explicit repost
    if (authorHandle && authorHandle !== profileHandle && !hasRepostBanner) {
      return null;
    }

    const isRetweet = hasRepostBanner;
    const isReply = !isRetweet && isArticleReply(article, tweetId);

    const timeEl = article.querySelector("time");
    const createdAt = timeEl?.getAttribute("datetime") || "";

    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText || "" : "";

    const rawPhotoUrls = [];
    for (const node of article.querySelectorAll('img[src*="pbs.twimg.com/media/"], [style*="pbs.twimg.com/media/"]')) {
      if (isInsideQuotedCard(node, article)) continue;
      if (node.tagName === "IMG") {
        if (node.src) rawPhotoUrls.push(node.src);
      } else {
        const styleVal = node.getAttribute("style") || "";
        const bgRegex = /url\(["']?(https?:\/\/[^"')]*pbs\.twimg\.com\/media\/[^"')]+)["']?\)/gi;
        let bgMatch;
        while ((bgMatch = bgRegex.exec(styleVal)) !== null) {
          if (bgMatch[1]) rawPhotoUrls.push(bgMatch[1]);
        }
      }
    }

    const media = [];
    const seenUrls = new Set();

    for (let i = 0; i < rawPhotoUrls.length; i += 1) {
      const rawSrc = rawPhotoUrls[i];
      const origUrl = upgradePhotoUrlToOrig(rawSrc);
      const urlKey = normalizeMediaUrlKey(origUrl);
      if (!urlKey || seenUrls.has(urlKey)) continue;
      seenUrls.add(urlKey);

      const mediaKeyMatch = urlKey.match(/\/media\/([A-Za-z0-9_-]+)/);
      const mediaKey = mediaKeyMatch ? `dom_${mediaKeyMatch[1]}` : `dom_${tweetId}_${i + 1}`;
      let ext = "jpg";
      const fallbackSet = new Set();
      try {
        const u = new URL(origUrl);
        const fmt = u.searchParams.get("format");
        if (fmt && /^[a-zA-Z0-9]{2,5}$/.test(fmt)) {
          ext = fmt.toLowerCase();
        } else {
          const extMatch = urlKey.match(/\.([a-z0-9]{2,5})$/);
          if (extMatch) ext = extMatch[1];
        }
        const uLarge = new URL(origUrl);
        if (uLarge.pathname.includes("/media/")) {
          uLarge.searchParams.set("name", "large");
          if (uLarge.toString() !== origUrl) fallbackSet.add(uLarge.toString());
        }
      } catch {
        // fallback jpg
      }
      if (rawSrc && rawSrc !== origUrl) {
        fallbackSet.add(rawSrc);
      }

      media.push({
        mediaKey,
        mediaType: "photo",
        url: origUrl,
        urlKey,
        extension: ext,
        fallbackUrls: Array.from(fallbackSet),
      });
    }

    const videos = Array.from(
      article.querySelectorAll('video[src*="video.twimg.com"], video source[src*="video.twimg.com"]')
    );
    for (let i = 0; i < videos.length; i += 1) {
      const vEl = videos[i];
      if (isInsideQuotedCard(vEl, article)) {
        continue;
      }

      const vSrc = vEl.getAttribute("src") || vEl.currentSrc || "";
      if (!vSrc || vSrc.startsWith("blob:")) continue;

      const urlKey = normalizeMediaUrlKey(vSrc);
      if (!urlKey || seenUrls.has(urlKey)) continue;
      seenUrls.add(urlKey);

      const isHls = /\.m3u8(?:$|\?)/i.test(vSrc);
      const isGif = vSrc.includes("/tweet_video/");
      let stripped = "";
      try {
        const u = new URL(vSrc);
        if (u.search) {
          u.search = "";
          stripped = u.toString();
        }
      } catch {
        // ignore
      }

      media.push({
        mediaKey: `dom_vid_${tweetId}_${i + 1}`,
        mediaType: isGif ? "animated_gif" : "video",
        url: vSrc,
        urlKey,
        extension: "mp4",
        isHls,
        fallbackUrls: !isHls && stripped ? [stripped] : [],
        hlsUrl: isHls ? vSrc : "",
      });
    }

    if (media.length === 0) return null;

    return {
      tweetId,
      authorHandle: authorHandle || profileHandle,
      createdAt,
      text,
      isRetweet,
      isReply,
      media,
    };
  }

  function scanDomFallback() {
    if (!state.enabled || !state.currentHandle) return;
    const containerSet = new Set(document.querySelectorAll('article[data-testid="tweet"]'));
    for (const li of document.querySelectorAll('li[role="listitem"]')) {
      if (li.querySelector('a[href*="/status/"]') && !li.querySelector('article[data-testid="tweet"]')) {
        containerSet.add(li);
      }
    }
    if (containerSet.size === 0) return;

    const mergedByTweetId = new Map();
    for (const container of containerSet) {
      const item = extractMediaFromArticle(container, state.currentHandle);
      if (!item) continue;

      const existing = mergedByTweetId.get(item.tweetId);
      if (!existing) {
        mergedByTweetId.set(item.tweetId, {
          ...item,
          media: [...item.media],
        });
        continue;
      }

      const existingKeys = new Set(existing.media.map((m) => m.urlKey || m.url));
      for (const m of item.media) {
        const key = m.urlKey || m.url;
        if (key && existingKeys.has(key)) continue;
        existingKeys.add(key);
        existing.media.push(m);
      }
      if (!existing.text && item.text) existing.text = item.text;
      if (!existing.createdAt && item.createdAt) existing.createdAt = item.createdAt;
    }

    const batch = [];
    for (const item of mergedByTweetId.values()) {
      const dedupDomKey = `${item.tweetId}:${item.isRetweet}:${item.isReply}:${item.media.map((m) => m.urlKey).join(",")}`;
      if (state.seenDomTweetKeys.has(dedupDomKey)) continue;
      state.seenDomTweetKeys.add(dedupDomKey);

      batch.push(item);
    }

    if (batch.length > 0) {
      safeSendMessage({
        type: "DOM_MEDIA_BATCH",
        pageUrl: location.href,
        profileHandle: state.currentHandle,
        tweets: batch,
      });
    }
  }

  function requestFiberScan() {
    try {
      window.postMessage(
        {
          source: HOOK_SOURCE,
          kind: "REQUEST_FIBER_SCAN",
        },
        window.location.origin
      );
    } catch {
      // Ignore
    }
  }

  function scheduleDomScan() {
    if (!state.currentHandle || !state.enabled) return;
    if (state.scanTimer) clearTimeout(state.scanTimer);
    state.scanTimer = setTimeout(scanDomFallback, 450);
  }

  function handleUrlChange(newUrl) {
    const url = newUrl || location.href;
    const nextHandle = extractProfileHandle(url);
    const prevHandle = state.currentHandle;

    if (url === state.lastUrl && nextHandle === prevHandle) return;
    state.lastUrl = url;

    if (nextHandle !== prevHandle) {
      stopAutoScroll();
      state.unsavedDrawerOpen = false;
      // Mark pre-existing DOM articles and grid items as stale so SPA transitions never leak old profile media
      document.querySelectorAll('article[data-testid="tweet"], li[role="listitem"]').forEach((node) => {
        node.dataset.xpmsStale = "1";
      });
      state.currentHandle = nextHandle;
      state.seenDomTweetKeys.clear();
      state.stats = {
        ...state.stats,
        saved: 0,
        unsaved: 0,
        unsavedItems: [],
        isTracked: state.trackedProfiles.has(nextHandle || ""),
      };
      safeSendMessage({
        type: "PAGE_CONTEXT_CHANGED",
        pageUrl: url,
        profileHandle: nextHandle,
        isFreshPageLoad: false,
      });
    } else if (nextHandle) {
      state.seenDomTweetKeys.clear();
    }

    renderHud();
    if (nextHandle) {
      scheduleDomScan();
      requestFiberScan();
    }
  }

  // Listen to MAIN world hook messages
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== HOOK_SOURCE) return;

    if (data.kind === "URL_CHANGE") {
      handleUrlChange(data.url);
      return;
    }

    if (data.kind === "GRAPHQL") {
      handleUrlChange(location.href);
      safeSendMessage({
        type: "GRAPHQL_PAYLOAD",
        pageUrl: location.href,
        operation: data.operation,
        variables: data.variables || null,
        requestUrl: data.url,
        payload: data.payload,
      });
      return;
    }

    if (data.kind === "FIBER_TWEETS") {
      handleUrlChange(location.href);
      safeSendMessage({
        type: "FIBER_MEDIA_BATCH",
        pageUrl: location.href,
        profileHandle: data.profileHandle || state.currentHandle,
        rawTweets: Array.isArray(data.rawTweets) ? data.rawTweets : [],
        extractedTweets: Array.isArray(data.extractedTweets) ? data.extractedTweets : [],
      });
    }
  });

  // Listen to stats updates & settings from background
  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "TAB_STATS_UPDATE") {
        if (!msg.profileHandle || msg.profileHandle === state.currentHandle) {
          state.stats = {
            ...state.stats,
            ...(msg.stats || {}),
          };
          if (state.currentHandle && typeof msg.stats?.isTracked === "boolean") {
            if (msg.stats.isTracked) {
              state.trackedProfiles.add(state.currentHandle);
            } else {
              state.trackedProfiles.delete(state.currentHandle);
            }
          }
          renderHud();
        }
      } else if (msg.type === "TRIGGER_RESCAN") {
        if (!msg.profileHandle || msg.profileHandle === state.currentHandle) {
          state.seenDomTweetKeys.clear();
          scheduleDomScan();
          requestFiberScan();
        }
      }
    });
  }

  function syncSettingsFromStorage(shouldRescanDom = false) {
    if (!chrome?.storage?.local) return;
    chrome.storage.local.get(["xpms_settings", "xpms_runtime"]).then((res) => {
      const s = res.xpms_settings || {};
      const r = res.xpms_runtime || {};
      const prevEnabled = state.enabled;
      const prevExcludeRt = state.excludeRetweets;
      const prevIncludeOwnerReplies = state.includeOwnerReplies;
      const prevIncludeVideos = state.includeVideos;
      const prevTracked = Array.from(state.trackedProfiles).sort().join(",");

      state.enabled = s.enabled !== false;
      state.excludeRetweets = s.excludeRetweets !== false;
      state.includeOwnerReplies = s.includeOwnerReplies !== false;
      state.includeVideos = s.includeVideos !== false;
      state.showHud = s.showHud !== false;
      state.autoScrollIntervalMs = Number(s.autoScrollIntervalMs) || 1400;
      const trackedArr = Array.isArray(s.trackedProfiles)
        ? s.trackedProfiles.map((h) => String(h).replace(/^@/, "").toLowerCase()).filter(Boolean)
        : [];
      state.trackedProfiles = new Set(trackedArr);
      state.stats.isTracked = Boolean(state.currentHandle && state.trackedProfiles.has(state.currentHandle));
      state.stats.customDirNeedsPermission =
        s.storageMode === "custom_folder" && Boolean(r.customDirNeedsPermission);
      state.stats.downloadPromptWarning = Boolean(r.downloadPromptWarning);
      renderHud();

      const nextTracked = Array.from(state.trackedProfiles).sort().join(",");
      const filterChanged =
        prevEnabled !== state.enabled ||
        prevExcludeRt !== state.excludeRetweets ||
        prevIncludeOwnerReplies !== state.includeOwnerReplies ||
        prevIncludeVideos !== state.includeVideos ||
        prevTracked !== nextTracked;
      if (state.enabled && state.currentHandle && (shouldRescanDom || filterChanged)) {
        state.seenDomTweetKeys.clear();
        scheduleDomScan();
        requestFiberScan();
      }
    }).catch(() => {});
  }

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.xpms_settings) {
        syncSettingsFromStorage(true);
      } else if (changes.xpms_runtime) {
        syncSettingsFromStorage(false);
      }
    });
  }

  function startObserver() {
    const target = document.body || document.documentElement;
    if (!target) return;
    const observer = new MutationObserver((mutations) => {
      const onlyHudMutation = mutations.every((m) => {
        if (m.target?.id === "xpms-hud-host" || m.target?.closest?.("#xpms-hud-host")) {
          return true;
        }
        const nodes = [...m.addedNodes, ...m.removedNodes];
        return nodes.length > 0 && nodes.every((n) => n?.id === "xpms-hud-host");
      });
      if (onlyHudMutation) return;

      if (state.showHud && state.currentHandle && (!hudRefs || !document.documentElement.contains(hudRefs.host))) {
        renderHud();
      }
      scheduleDomScan();
    });
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "style"],
    });
  }

  // Initialize
  state.currentHandle = extractProfileHandle(location.href);
  syncSettingsFromStorage();
  safeSendMessage({
    type: "PAGE_CONTEXT_CHANGED",
    pageUrl: location.href,
    profileHandle: state.currentHandle,
    isFreshPageLoad: true,
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      startObserver();
      renderHud();
      scheduleDomScan();
    });
  } else {
    startObserver();
    renderHud();
    scheduleDomScan();
  }
})();
