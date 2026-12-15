(() => {
  if (window.__xpmsPageHookInstalled) return;
  window.__xpmsPageHookInstalled = true;

  const HOOK_SOURCE = "X_PROFILE_MEDIA_SAVER_HOOK";
  const EXCLUDED_OPERATIONS = new Set([
    "HomeTimeline",
    "HomeLatestTimeline",
    "SearchTimeline",
    "ExplorePage",
    "ExploreSidebar",
    "NotificationsTimeline",
    "Bookmarks",
    "Viewer",
    "AudioSpaceById",
    "ConnectTabTimeline",
    "UseFetchProfileSections",
  ]);
  const ALLOWED_OP_PATTERN = /^(User|Profile|Tweet|Likes|Media|Conversation|Threaded)/i;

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
  const PROFILE_SUBROUTES = new Set([
    "media",
    "with_replies",
    "highlights",
    "likes",
    "videos",
    "articles",
  ]);

  const seenFiberKeys = new Set();
  let lastProfileHandle = null;
  let fiberScanTimer = null;

  function extractProfileHandle(urlString) {
    try {
      const parsed = new URL(urlString || window.location.href);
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

  function parseGraphQLMeta(rawUrl, requestBody) {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      const match = parsed.pathname.match(/\/(?:i\/api\/)?graphql\/[^/]+\/([A-Za-z0-9_-]+)/);
      if (!match) return null;

      const operation = match[1];
      if (EXCLUDED_OPERATIONS.has(operation) || !ALLOWED_OP_PATTERN.test(operation)) {
        return null;
      }

      let variables = null;
      const varsParam = parsed.searchParams.get("variables");
      if (varsParam) {
        try {
          variables = JSON.parse(varsParam);
        } catch {
          variables = null;
        }
      } else if (typeof requestBody === "string" && requestBody.trim().startsWith("{")) {
        try {
          const bodyObj = JSON.parse(requestBody);
          if (bodyObj && typeof bodyObj.variables === "object") {
            variables = bodyObj.variables;
          }
        } catch {
          variables = null;
        }
      }

      return { operation, variables, url: parsed.toString() };
    } catch {
      return null;
    }
  }

  function emitGraphQL(meta, payload) {
    if (!payload || typeof payload !== "object") return;
    try {
      window.postMessage(
        {
          source: HOOK_SOURCE,
          kind: "GRAPHQL",
          operation: meta.operation,
          variables: meta.variables,
          url: meta.url,
          payload,
        },
        window.location.origin
      );
    } catch {
      // Ignore postMessage serialization edge cases
    }
  }

  function emitUrlChange() {
    const nextHandle = extractProfileHandle(window.location.href);
    if (nextHandle !== lastProfileHandle) {
      lastProfileHandle = nextHandle;
      seenFiberKeys.clear();
    }
    try {
      window.postMessage(
        {
          source: HOOK_SOURCE,
          kind: "URL_CHANGE",
          url: window.location.href,
        },
        window.location.origin
      );
    } catch {
      // Ignore
    }
    scheduleFiberScan();
  }

  // --- Network Hooking (fetch + XMLHttpRequest) ---
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function xpmsPatchedFetch(input, init) {
      const rawUrl = typeof input === "string" ? input : input?.url || "";
      const body = init?.body;
      const meta = parseGraphQLMeta(rawUrl, body);
      const response = await origFetch.apply(this, arguments);

      if (meta && response && response.ok) {
        try {
          const cloned = response.clone();
          cloned
            .json()
            .then((json) => emitGraphQL(meta, json))
            .catch(() => {});
        } catch {
          // Never interfere with X's fetch response
        }
      }
      return response;
    };
  }

  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function xpmsPatchedXhrOpen(method, url) {
    this.__xpmsUrl = typeof url === "string" ? url : String(url || "");
    return origXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function xpmsPatchedXhrSend(body) {
    const meta = this.__xpmsUrl ? parseGraphQLMeta(this.__xpmsUrl, body) : null;
    if (meta) {
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300) {
          try {
            if (this.responseType === "json" && this.response) {
              emitGraphQL(meta, this.response);
            } else if (!this.responseType || this.responseType === "text") {
              if (this.responseText) emitGraphQL(meta, JSON.parse(this.responseText));
            } else if (this.responseType === "arraybuffer" && this.response) {
              const text = new TextDecoder("utf-8").decode(this.response);
              if (text) emitGraphQL(meta, JSON.parse(text));
            } else if (this.responseType === "blob" && this.response instanceof Blob) {
              this.response
                .text()
                .then((t) => {
                  if (t) emitGraphQL(meta, JSON.parse(t));
                })
                .catch(() => {});
            }
          } catch {
            // Ignore JSON parse errors
          }
        }
      });
    }
    return origXhrSend.apply(this, arguments);
  };

  // --- MAIN-world React Fiber & Direct <video> Extractor ---
  function getReactInternals(node) {
    if (!node || typeof node !== "object") return [];
    const results = [];
    for (const key of Object.keys(node)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactProps$")) {
        if (node[key] && typeof node[key] === "object") {
          results.push(node[key]);
        }
      }
    }
    return results;
  }

  function isInsideQuotedCard(el, container) {
    const quoteLink = el.closest('div[role="link"][tabindex="0"]');
    if (!quoteLink || !container.contains(quoteLink)) return false;
    const qUser = quoteLink.querySelector('[data-testid="User-Name"]');
    if (!qUser) return false;
    const containerUser = container.querySelector('[data-testid="User-Name"]');
    return !containerUser || qUser !== containerUser;
  }

  function isArticleReply(article, tweetId) {
    const statusMatch = window.location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)/);
    if (statusMatch && tweetId && tweetId !== statusMatch[1]) {
      return true;
    }
    const nonBodyNodes = article.querySelectorAll('div[dir], span');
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

  function extractArticleDomMeta(article, profileHandle) {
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
        if (a.querySelector("time") || !tweetId) {
          authorHandle = match[1].toLowerCase();
          tweetId = match[2];
          if (a.querySelector("time")) break;
        }
      }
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

    if (authorHandle && authorHandle !== profileHandle && !hasRepostBanner) {
      return null;
    }

    const timeEl = article.querySelector("time");
    const createdAt = timeEl?.getAttribute("datetime") || "";
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText || "" : "";
    const isReply = !hasRepostBanner && isArticleReply(article, tweetId);

    return {
      tweetId,
      authorHandle: authorHandle || profileHandle,
      createdAt,
      text,
      isRetweet: hasRepostBanner,
      isReply,
    };
  }

  function cloneBoundedPlain(value, depth, seen) {
    if (value === null || typeof value !== "object") {
      if (typeof value === "function" || typeof value === "symbol") return undefined;
      return value;
    }
    if (typeof Node !== "undefined" && value instanceof Node) return undefined;
    if (depth > 12) return undefined;
    if (seen.has(value)) return undefined;
    seen.add(value);

    try {
      if (Array.isArray(value)) {
        const arr = [];
        for (let i = 0; i < value.length; i += 1) {
          const item = cloneBoundedPlain(value[i], depth + 1, seen);
          if (item !== undefined) arr.push(item);
        }
        return arr;
      }

      const out = {};
      for (const key of Object.keys(value)) {
        if (key.startsWith("__react") || key.startsWith("_owner") || key === "stateNode") continue;
        const cloned = cloneBoundedPlain(value[key], depth + 1, seen);
        if (cloned !== undefined) {
          out[key] = cloned;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  function safeCloneTweetForPostMessage(tweetObj) {
    try {
      return cloneBoundedPlain(tweetObj, 0, new WeakSet());
    } catch {
      return null;
    }
  }

  function findFiberDataFromElements(elements) {
    let rawTweet = null;
    const directVariants = [];
    const directSourceUrls = [];

    for (const el of elements) {
      const internals = getReactInternals(el);
      for (const startNode of internals) {
        let cur = startNode;
        for (let depth = 0; depth < 25 && cur; depth += 1) {
          const props = cur.memoizedProps || cur.pendingProps || cur;
          if (props && typeof props === "object") {
            const candidateTweet =
              props.tweet ||
              props.item?.itemContent?.tweet_results?.result ||
              props.tweetResult?.result ||
              props.data?.tweetResult?.result;
            if (
              !rawTweet &&
              candidateTweet &&
              typeof candidateTweet === "object" &&
              (candidateTweet.legacy ||
                candidateTweet.tweet ||
                candidateTweet.rest_id ||
                (candidateTweet.id_str &&
                  (candidateTweet.extended_entities ||
                    candidateTweet.entities ||
                    candidateTweet.mediaDetails)))
            ) {
              rawTweet = candidateTweet;
            }

            const variantsCandidate =
              props.videoInfo?.variants ||
              props.variants ||
              props.source?.variants ||
              props.media?.video_info?.variants ||
              props.mediaDetails?.video_info?.variants;
            if (Array.isArray(variantsCandidate) && variantsCandidate.length > 0) {
              for (const v of variantsCandidate) {
                if (v && typeof v.url === "string" && v.url) {
                  directVariants.push({
                    bitrate: Number(v.bitrate) || 0,
                    content_type: String(v.content_type || ""),
                    url: v.url,
                  });
                }
              }
            }

            if (typeof props.source?.url === "string" && props.source.url.includes("video.twimg.com")) {
              directSourceUrls.push(props.source.url);
            }
            if (typeof props.src === "string" && props.src.includes("video.twimg.com")) {
              directSourceUrls.push(props.src);
            }
          }
          cur = cur.return;
        }
      }
    }

    return { rawTweet, directVariants, directSourceUrls };
  }

  function pickBestVideoFromVariantsOrUrls(variants, sourceUrls, tweetId, indexSeed) {
    const valid = variants.filter((v) => v && typeof v.url === "string" && v.url);
    const mp4s = valid.filter((v) => {
      const ct = String(v.content_type || "").toLowerCase();
      return ct.includes("mp4") || /\.mp4(?:$|\?)/i.test(v.url);
    });
    const hlsList = valid.filter((v) => {
      const ct = String(v.content_type || "").toLowerCase();
      return ct.includes("mpegurl") || /\.m3u8(?:$|\?)/i.test(v.url);
    });

    for (const sUrl of sourceUrls) {
      if (!sUrl || sUrl.startsWith("blob:")) continue;
      if (/\.m3u8(?:$|\?)/i.test(sUrl)) {
        hlsList.push({ bitrate: 0, content_type: "application/x-mpegURL", url: sUrl });
      } else {
        mp4s.push({ bitrate: 0, content_type: "video/mp4", url: sUrl });
      }
    }

    if (mp4s.length > 0) {
      mp4s.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      const bestUrl = mp4s[0].url;
      const fallbackUrls = [];
      try {
        const u = new URL(bestUrl);
        if (u.search) {
          u.search = "";
          fallbackUrls.push(u.toString());
        }
      } catch {
        // ignore
      }
      for (let i = 1; i < mp4s.length; i += 1) {
        if (mp4s[i].url && mp4s[i].url !== bestUrl && !fallbackUrls.includes(mp4s[i].url)) {
          fallbackUrls.push(mp4s[i].url);
        }
      }
      return {
        mediaKey: `fiber_${tweetId}_${indexSeed}`,
        mediaType: bestUrl.includes("/tweet_video/") ? "animated_gif" : "video",
        url: bestUrl,
        extension: "mp4",
        isHls: false,
        fallbackUrls,
        hlsUrl: hlsList[0]?.url || "",
      };
    }

    if (hlsList.length > 0) {
      return {
        mediaKey: `fiber_hls_${tweetId}_${indexSeed}`,
        mediaType: "video",
        url: hlsList[0].url,
        extension: "mp4",
        isHls: true,
        fallbackUrls: [],
        hlsUrl: hlsList[0].url,
      };
    }

    return null;
  }

  function countRawVideoEntries(rawTweet) {
    const t = rawTweet?.tweet || rawTweet?.result || rawTweet;
    const list =
      t?.legacy?.extended_entities?.media ||
      t?.extended_entities?.media ||
      t?.mediaDetails ||
      [];
    if (!Array.isArray(list)) return 0;
    return list.filter((m) => {
      const tp = String(m?.type || "").toLowerCase();
      return tp === "video" || tp === "animated_gif" || Boolean(m?.video_info?.variants?.length);
    }).length;
  }

  function scanReactFiberAndVideos() {
    const profileHandle = extractProfileHandle(window.location.href);
    if (!profileHandle) return;
    lastProfileHandle = profileHandle;

    const rawTweets = [];
    const extractedTweets = [];

    const containerSet = new Set(document.querySelectorAll('article[data-testid="tweet"]'));
    for (const li of document.querySelectorAll('li[role="listitem"]')) {
      if (li.querySelector('a[href*="/status/"]') && !li.querySelector('article[data-testid="tweet"]')) {
        containerSet.add(li);
      }
    }

    for (const container of containerSet) {
      if (container.dataset.xpmsStale === "1") continue;
      const domMeta = extractArticleDomMeta(container, profileHandle);
      if (!domMeta) continue;

      const videoSlotSet = new Set();
      for (const el of container.querySelectorAll('[data-testid="videoPlayer"]')) {
        if (!isInsideQuotedCard(el, container)) videoSlotSet.add(el);
      }
      for (const el of container.querySelectorAll('[data-testid="videoComponent"]')) {
        if (!isInsideQuotedCard(el, container) && !el.querySelector('[data-testid="videoPlayer"]')) {
          videoSlotSet.add(el);
        }
      }
      for (const v of container.querySelectorAll("video")) {
        if (isInsideQuotedCard(v, container)) continue;
        const hostSlot = v.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
        if (hostSlot && container.contains(hostSlot)) continue;
        videoSlotSet.add(v);
      }
      const videoSlots = Array.from(videoSlotSet);

      const probeNodes = [container, ...videoSlots];
      const { rawTweet } = findFiberDataFromElements(probeNodes);

      let rawVideoCount = 0;
      if (rawTweet) {
        const cloned = safeCloneTweetForPostMessage(rawTweet);
        if (cloned) {
          if (domMeta.isRetweet) {
            cloned.__xpmsIsRetweet = true;
          }
          rawVideoCount = countRawVideoEntries(cloned);
          const rawMediaList =
            cloned?.legacy?.extended_entities?.media ||
            cloned?.extended_entities?.media ||
            cloned?.legacy?.entities?.media ||
            cloned?.mediaDetails ||
            [];
          const mediaCount = Array.isArray(rawMediaList) ? rawMediaList.length : 0;
          const tid = String(
            cloned.rest_id || cloned.id_str || cloned.tweet?.rest_id || cloned.legacy?.id_str || domMeta.tweetId || ""
          );
          const dedupKey = `raw:${tid}:${domMeta.isRetweet}:${mediaCount}`;
          if (!seenFiberKeys.has(dedupKey)) {
            seenFiberKeys.add(dedupKey);
            rawTweets.push(cloned);
          }
        }
      }

      if (rawVideoCount > 0 && rawVideoCount >= videoSlots.length) {
        continue;
      }

      if (videoSlots.length > 0 && domMeta.tweetId) {
        const extractedMedia = [];
        const seenSlotUrls = new Set();

        for (let slotIdx = 0; slotIdx < videoSlots.length; slotIdx += 1) {
          const slot = videoSlots[slotIdx];
          const slotFiber = findFiberDataFromElements([slot]);
          const slotUrls = [...slotFiber.directSourceUrls];

          if (slot.matches?.("video")) {
            const src = slot.getAttribute("src") || slot.currentSrc || "";
            if (src && !src.startsWith("blob:") && src.includes("video.twimg.com")) {
              slotUrls.push(src);
            }
          }
          for (const vEl of slot.querySelectorAll("video, video source")) {
            if (isInsideQuotedCard(vEl, container)) continue;
            const src = vEl.getAttribute("src") || vEl.currentSrc || "";
            if (src && !src.startsWith("blob:") && src.includes("video.twimg.com")) {
              slotUrls.push(src);
            }
          }

          if (slotFiber.directVariants.length === 0 && slotUrls.length === 0) continue;
          const mediaItem = pickBestVideoFromVariantsOrUrls(
            slotFiber.directVariants,
            slotUrls,
            domMeta.tweetId,
            slotIdx + 1
          );
          if (mediaItem) {
            const normSlotUrl = String(mediaItem.url || "").split("?")[0];
            if (normSlotUrl && seenSlotUrls.has(normSlotUrl)) continue;
            if (normSlotUrl) seenSlotUrls.add(normSlotUrl);
            extractedMedia.push(mediaItem);
          }
        }

        if (extractedMedia.length > 0) {
          const dedupKey = `ext:${domMeta.tweetId}:${extractedMedia.map((m) => m.url).join(",")}`;
          if (!seenFiberKeys.has(dedupKey)) {
            seenFiberKeys.add(dedupKey);
            extractedTweets.push({
              tweetId: domMeta.tweetId,
              authorHandle: domMeta.authorHandle,
              createdAt: domMeta.createdAt,
              text: domMeta.text,
              isRetweet: domMeta.isRetweet,
              isReply: Boolean(domMeta.isReply),
              media: extractedMedia,
            });
          }
        }
      }
    }

    if (rawTweets.length > 0 || extractedTweets.length > 0) {
      try {
        window.postMessage(
          {
            source: HOOK_SOURCE,
            kind: "FIBER_TWEETS",
            profileHandle,
            rawTweets,
            extractedTweets,
          },
          window.location.origin
        );
      } catch {
        // Ignore
      }
    }
  }

  function scheduleFiberScan() {
    if (fiberScanTimer) clearTimeout(fiberScanTimer);
    fiberScanTimer = setTimeout(scanReactFiberAndVideos, 500);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.source === HOOK_SOURCE && event.data?.kind === "REQUEST_FIBER_SCAN") {
      seenFiberKeys.clear();
      scheduleFiberScan();
    }
  });

  function startFiberObserver() {
    const target = document.body || document.documentElement;
    if (!target) return;
    const obs = new MutationObserver((mutations) => {
      const onlyHud = mutations.every((m) => {
        if (m.target?.id === "xpms-hud-host" || m.target?.closest?.("#xpms-hud-host")) {
          return true;
        }
        const nodes = [...m.addedNodes, ...m.removedNodes];
        return nodes.length > 0 && nodes.every((n) => n?.id === "xpms-hud-host");
      });
      if (!onlyHud) scheduleFiberScan();
    });
    obs.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "style"],
    });
    scheduleFiberScan();
  }

  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;

  history.pushState = function xpmsPushState() {
    const res = origPushState.apply(this, arguments);
    emitUrlChange();
    return res;
  };

  history.replaceState = function xpmsReplaceState() {
    const res = origReplaceState.apply(this, arguments);
    emitUrlChange();
    return res;
  };

  window.addEventListener("popstate", emitUrlChange);

  lastProfileHandle = extractProfileHandle(window.location.href);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startFiberObserver);
  } else {
    startFiberObserver();
  }
})();
