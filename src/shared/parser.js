import {
  inferExtension,
  inferVideoResolutionScore,
  normalizeMediaUrlKey,
  stripQueryString,
  upgradePhotoUrlToOrig,
} from "./urlUtils.js";

/**
 * Recursively unwraps X GraphQL tweet wrapper types such as TweetWithVisibilityResults.
 */
export function unwrapTweetResult(rawResult) {
  let node = rawResult;
  for (let depth = 0; depth < 6 && node && typeof node === "object"; depth += 1) {
    if (node.__typename === "TweetTombstone" || node.__typename === "TweetUnavailable") {
      return null;
    }
    if (node.tweet && typeof node.tweet === "object") {
      node = node.tweet;
      continue;
    }
    if (node.result && typeof node.result === "object") {
      node = node.result;
      continue;
    }
    break;
  }
  if (!node || typeof node !== "object") return null;
  if (!node.legacy && !node.rest_id && !node.id_str) return null;
  return node;
}

/**
 * Extracts screen_name from either user.core.screen_name (newer X GraphQL) or user.legacy.screen_name.
 */
export function extractUserScreenName(userResult) {
  const unwrapped = unwrapUserResult(userResult);
  if (!unwrapped) return "";
  return (
    unwrapped.core?.screen_name ||
    unwrapped.legacy?.screen_name ||
    unwrapped.screen_name ||
    ""
  ).trim();
}

export function unwrapUserResult(rawUser) {
  let node = rawUser;
  for (let depth = 0; depth < 5 && node && typeof node === "object"; depth += 1) {
    if (node.result && typeof node.result === "object") {
      node = node.result;
      continue;
    }
    if (node.user && typeof node.user === "object") {
      node = node.user;
      continue;
    }
    break;
  }
  if (!node || typeof node !== "object") return null;
  return node;
}

export function extractTweetAuthorHandle(tweetObj) {
  const userResult = tweetObj?.core?.user_results?.result || tweetObj?.core?.user_results;
  const fromResults = extractUserScreenName(userResult);
  if (fromResults) return fromResults;
  return String(tweetObj?.user?.screen_name || tweetObj?.screen_name || "").trim();
}

export function extractTweetText(tweetObj) {
  const noteText = tweetObj?.note_tweet?.note_tweet_results?.result?.text;
  if (typeof noteText === "string" && noteText.trim()) {
    return noteText;
  }
  const fullText =
    tweetObj?.legacy?.full_text ??
    tweetObj?.legacy?.text ??
    tweetObj?.full_text ??
    tweetObj?.text ??
    "";
  return typeof fullText === "string" ? fullText : "";
}

function getCardBindingEntries(bindingValues) {
  if (!bindingValues) return [];
  if (Array.isArray(bindingValues)) {
    return bindingValues
      .filter((item) => item && typeof item === "object" && item.key)
      .map((item) => [String(item.key), item.value]);
  }
  if (typeof bindingValues === "object") {
    return Object.entries(bindingValues);
  }
  return [];
}

function extractCardMediaItems(tweetObj) {
  const bindingValues =
    tweetObj?.card?.legacy?.binding_values ||
    tweetObj?.card?.binding_values;
  const entries = getCardBindingEntries(bindingValues);
  if (entries.length === 0) return [];

  const cardMedia = [];
  const tweetId = String(tweetObj?.rest_id || tweetObj?.legacy?.id_str || "card");

  for (const [key, valObj] of entries) {
    const strVal =
      typeof valObj === "string"
        ? valObj
        : valObj?.string_value || valObj?.scribe_key || "";
    if (!strVal) continue;

    if (key === "unified_card") {
      try {
        const parsed = JSON.parse(strVal);
        const entities = parsed?.media_entities;
        if (Array.isArray(entities)) {
          entities.forEach((entVal, idx) => {
            if (entVal && typeof entVal === "object") {
              cardMedia.push({
                ...entVal,
                media_key: entVal.media_key || entVal.id_str || `uc_${idx}`,
              });
            }
          });
        } else if (entities && typeof entities === "object") {
          for (const [entKey, entVal] of Object.entries(entities)) {
            if (entVal && typeof entVal === "object") {
              cardMedia.push({
                ...entVal,
                media_key: entVal.media_key || entVal.id_str || `uc_${entKey}`,
              });
            }
          }
        }
      } catch {
        // Ignore malformed unified_card JSON
      }
    } else if (
      key === "player_stream_url" ||
      key === "stream_url" ||
      key === "amplify_url_vmap"
    ) {
      if (/\.(mp4|m3u8)(?:$|\?)/i.test(strVal)) {
        const isHls = /\.m3u8(?:$|\?)/i.test(strVal);
        cardMedia.push({
          media_key: `card_${tweetId}_${key}`,
          type: "video",
          video_info: {
            variants: [
              {
                bitrate: 0,
                content_type: isHls ? "application/x-mpegURL" : "video/mp4",
                url: strVal,
              },
            ],
          },
        });
      }
    }
  }

  return cardMedia;
}

function pushRawMediaCandidate(out, candidate, fallbackKey) {
  if (!candidate || typeof candidate !== "object") return;
  const unwrapped =
    candidate.media_info && typeof candidate.media_info === "object"
      ? { ...candidate, ...candidate.media_info }
      : candidate;
  const key = unwrapped.media_key || unwrapped.id_str || unwrapped.media_id || fallbackKey;
  out.push({
    ...unwrapped,
    media_key: key ? String(key) : fallbackKey,
  });
}

function extractNoteAndArticleMediaItems(tweetObj) {
  const out = [];
  const noteResult = tweetObj?.note_tweet?.note_tweet_results?.result;
  if (noteResult && typeof noteResult === "object") {
    const inlineMedia = noteResult.media?.inline_media;
    if (Array.isArray(inlineMedia)) {
      inlineMedia.forEach((m, idx) => pushRawMediaCandidate(out, m, `note_inline_${idx}`));
    }
    const entityMedia = noteResult.entity_set?.media;
    if (Array.isArray(entityMedia)) {
      entityMedia.forEach((m, idx) => pushRawMediaCandidate(out, m, `note_ent_${idx}`));
    }
  }

  const articleResult = tweetObj?.article?.article_results?.result;
  if (articleResult && typeof articleResult === "object") {
    if (articleResult.cover_media) {
      pushRawMediaCandidate(out, articleResult.cover_media, "article_cover");
    }
    const articleMedia = articleResult.media_entities;
    if (Array.isArray(articleMedia)) {
      articleMedia.forEach((m, idx) => pushRawMediaCandidate(out, m, `article_${idx}`));
    } else if (articleMedia && typeof articleMedia === "object") {
      Object.entries(articleMedia).forEach(([k, m]) =>
        pushRawMediaCandidate(out, m, `article_${k}`)
      );
    }
  }
  return out;
}

/**
 * Extracts original-quality media items from a single Tweet object.
 * Supports extended_entities, entities, Fiber mediaDetails, note_tweet/article media,
 * and Unified Card / Amplify videos. Does NOT recurse into quoted_status_result.
 */
export function extractMediaList(tweetObj, { includeVideos = true } = {}) {
  const legacy = tweetObj?.legacy || {};
  const rawMedia = [
    ...(Array.isArray(legacy.extended_entities?.media) ? legacy.extended_entities.media : []),
    ...(Array.isArray(tweetObj?.extended_entities?.media) ? tweetObj.extended_entities.media : []),
    ...(Array.isArray(legacy.entities?.media) ? legacy.entities.media : []),
    ...(Array.isArray(tweetObj?.entities?.media) ? tweetObj.entities.media : []),
    ...(Array.isArray(tweetObj?.mediaDetails) ? tweetObj.mediaDetails : []),
    ...(Array.isArray(tweetObj?.media) ? tweetObj.media : []),
    ...extractNoteAndArticleMediaItems(tweetObj),
    ...extractCardMediaItems(tweetObj),
  ];
  if (rawMedia.length === 0) return [];

  const results = [];
  const seenKeys = new Set();

  for (let i = 0; i < rawMedia.length; i += 1) {
    const m = rawMedia[i];
    if (!m || typeof m !== "object") continue;

    const rawType = String(m.type || m.__typename || "").toLowerCase();
    const mediaKey = String(m.media_key || m.id_str || `idx_${i}`);
    const variants = Array.isArray(m.video_info?.variants) ? m.video_info.variants : [];
    const validVariants = variants.filter((v) => v && typeof v.url === "string" && v.url);
    const hasVariants = validVariants.length > 0;
    const rawPhotoUrl = m.media_url_https || m.media_url || m.original_img_url;
    const isVideoType =
      rawType === "video" ||
      rawType === "animated_gif" ||
      rawType === "apivideo" ||
      rawType === "apigif" ||
      hasVariants;
    const isPhotoType =
      !isVideoType &&
      (rawType === "photo" || rawType === "image" || rawType === "apiimage" || Boolean(rawPhotoUrl));

    if (isVideoType) {
      if (!includeVideos || !hasVariants) continue;

      const mediaType = rawType === "animated_gif" || rawType === "apigif" ? "animated_gif" : "video";
      const mp4s = validVariants.filter((v) => {
        const ct = String(v.content_type || "").toLowerCase();
        return ct.includes("mp4") || /\.mp4(?:$|\?)/i.test(v.url);
      });
      const hlsVariants = validVariants.filter((v) => {
        const ct = String(v.content_type || "").toLowerCase();
        return ct.includes("mpegurl") || /\.m3u8(?:$|\?)/i.test(v.url);
      });

      if (mp4s.length > 0) {
        mp4s.sort((a, b) => {
          const brDiff = (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
          if (brDiff !== 0) return brDiff;
          return inferVideoResolutionScore(b.url) - inferVideoResolutionScore(a.url);
        });

        const bestUrl = mp4s[0].url;
        const urlKey = normalizeMediaUrlKey(bestUrl);
        const dedupKey = urlKey || mediaKey;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        const fallbackSet = new Set();
        const bestStripped = stripQueryString(bestUrl);
        if (bestStripped && bestStripped !== bestUrl) {
          fallbackSet.add(bestStripped);
        }
        for (let k = 1; k < mp4s.length; k += 1) {
          const altUrl = mp4s[k].url;
          if (altUrl && altUrl !== bestUrl) fallbackSet.add(altUrl);
          const altStripped = stripQueryString(altUrl);
          if (altStripped && altStripped !== bestUrl) fallbackSet.add(altStripped);
        }

        results.push({
          mediaKey,
          mediaType,
          url: bestUrl,
          urlKey,
          extension: inferExtension(bestUrl, mediaType),
          isHls: false,
          fallbackUrls: Array.from(fallbackSet),
          hlsUrl: hlsVariants[0]?.url || "",
        });
      } else if (hlsVariants.length > 0) {
        const hlsUrl = hlsVariants[0].url;
        const urlKey = normalizeMediaUrlKey(hlsUrl);
        const dedupKey = urlKey || mediaKey;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        results.push({
          mediaKey,
          mediaType,
          url: hlsUrl,
          urlKey,
          extension: "mp4",
          isHls: true,
          fallbackUrls: [],
          hlsUrl,
        });
      }
    } else if (isPhotoType) {
      if (!rawPhotoUrl) continue;
      const rawStr = String(rawPhotoUrl);
      const url = upgradePhotoUrlToOrig(rawStr);
      const urlKey = normalizeMediaUrlKey(url);
      const dedupKey = urlKey || mediaKey;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      const fallbackSet = new Set();
      try {
        const uLarge = new URL(url);
        if (uLarge.pathname.includes("/media/")) {
          uLarge.searchParams.set("name", "large");
          const largeStr = uLarge.toString();
          if (largeStr !== url) fallbackSet.add(largeStr);

          const uMedium = new URL(url);
          uMedium.searchParams.set("name", "medium");
          const mediumStr = uMedium.toString();
          if (mediumStr !== url) fallbackSet.add(mediumStr);
        }
      } catch {
        // Ignore URL fallback generation error
      }
      if (rawStr && rawStr !== url) {
        fallbackSet.add(rawStr);
      }
      results.push({
        mediaKey,
        mediaType: "photo",
        url,
        urlKey,
        extension: inferExtension(url, "photo"),
        isHls: false,
        fallbackUrls: Array.from(fallbackSet),
        hlsUrl: "",
      });
    }
  }

  return results;
}

function collectTweetItemsFromEntry(entry) {
  const collected = [];
  if (!entry || typeof entry !== "object") return collected;

  const entryId = String(entry.entryId || "");
  if (entryId.startsWith("promoted-") || entryId.startsWith("who-to-follow-")) {
    return collected;
  }

  // Handle TimelineAddToModule items (no .content wrapper)
  if (entry.itemContent && !entry.itemContent.promotedMetadata && entry.itemContent.tweet_results) {
    collected.push(entry.itemContent.tweet_results);
  }
  if (entry.item?.itemContent && !entry.item.itemContent.promotedMetadata && entry.item.itemContent.tweet_results) {
    collected.push(entry.item.itemContent.tweet_results);
  }

  const content = entry.content;
  if (!content || typeof content !== "object") return collected;

  if (content.itemContent) {
    if (!content.itemContent.promotedMetadata && content.itemContent.tweet_results) {
      collected.push(content.itemContent.tweet_results);
    }
  }

  if (Array.isArray(content.items)) {
    for (const sub of content.items) {
      const subItem = sub?.item?.itemContent || sub?.itemContent;
      if (subItem && !subItem.promotedMetadata && subItem.tweet_results) {
        collected.push(subItem.tweet_results);
      }
    }
  }

  return collected;
}

function extractTimelineInstructions(payload) {
  const userResult = unwrapUserResult(
    payload?.data?.user?.result ||
      payload?.data?.user ||
      payload?.data?.user_result?.result ||
      payload?.data?.user_result
  );
  const instructions =
    userResult?.timeline_v2?.timeline?.instructions ||
    userResult?.timeline?.timeline?.instructions ||
    userResult?.timeline?.instructions ||
    userResult?.timeline_v2?.instructions ||
    payload?.data?.user_result?.result?.timeline_response?.timeline?.instructions ||
    payload?.data?.threaded_conversation_with_injections_v2?.instructions ||
    payload?.data?.threaded_conversation_with_injections?.instructions ||
    [];
  return {
    userResult,
    instructions: Array.isArray(instructions) ? instructions : [],
  };
}

/**
 * Bounded recursive fallback walker when X introduces new timeline container nesting.
 * Skips promoted items and inner quoted/retweeted wrappers so outer tweet context stays intact.
 */
function collectTweetResultsFallback(root) {
  const found = [];
  const visited = new Set();

  function walk(node, depth) {
    if (!node || typeof node !== "object" || depth > 16) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }

    const entryId = typeof node.entryId === "string" ? node.entryId : "";
    if (entryId.startsWith("promoted-") || entryId.startsWith("who-to-follow-")) {
      return;
    }
    if (node.promotedMetadata) {
      return;
    }

    if (node.tweet_results && typeof node.tweet_results === "object") {
      found.push(node.tweet_results);
      return;
    }

    if ((node.__typename === "Tweet" || node.__typename === "TweetWithVisibilityResults") && (node.rest_id || node.tweet)) {
      found.push(node);
      return;
    }

    for (const [key, val] of Object.entries(node)) {
      if (key === "quoted_status_result" || key === "retweeted_status_result") continue;
      if (val && typeof val === "object") {
        walk(val, depth + 1);
      }
    }
  }

  walk(root, 0);
  return found;
}

/**
 * Normalizes an array of raw GraphQL Tweet wrappers/objects (used by both GraphQL & Fiber paths).
 */
export function normalizeRawTweetList(
  rawTweetResults,
  { profileHandleHint = "", excludeRetweets = true, includeVideos = true } = {}
) {
  const tweetsById = new Map();
  let skippedRetweetCount = 0;

  for (const rawWrapper of rawTweetResults || []) {
    const outerTweet = unwrapTweetResult(rawWrapper);
    if (!outerTweet) continue;

    const outerLegacy = outerTweet.legacy || {};
    const outerText = extractTweetText(outerTweet);
    const retweetResult = outerLegacy.retweeted_status_result;
    const isRetweet =
      Boolean(outerTweet.__xpmsIsRetweet) ||
      Boolean(retweetResult) ||
      outerText.startsWith("RT @");

    if (isRetweet && excludeRetweets) {
      skippedRetweetCount += 1;
      continue;
    }

    const targetTweet =
      isRetweet && retweetResult
        ? unwrapTweetResult(retweetResult) || outerTweet
        : outerTweet;

    const tweetId = String(
      targetTweet.rest_id ||
        targetTweet.legacy?.id_str ||
        targetTweet.id_str ||
        outerTweet.rest_id ||
        outerTweet.id_str ||
        ""
    );
    if (!tweetId) continue;

    const media = extractMediaList(targetTweet, { includeVideos });
    if (media.length === 0) continue;

    const outerAuthorHandle = extractTweetAuthorHandle(outerTweet).toLowerCase();
    const authorHandle = (
      extractTweetAuthorHandle(targetTweet) ||
      outerAuthorHandle ||
      profileHandleHint ||
      "unknown"
    ).toLowerCase();

    const outerAuthorId = String(outerTweet.core?.user_results?.result?.rest_id || outerLegacy.user_id_str || "");
    const createdAt =
      targetTweet.legacy?.created_at ||
      targetTweet.created_at ||
      outerLegacy.created_at ||
      outerTweet.created_at ||
      "";
    const captionText = extractTweetText(targetTweet);
    const isReply = Boolean(
      !isRetweet &&
        (targetTweet.legacy?.in_reply_to_status_id_str ||
          targetTweet.legacy?.in_reply_to_user_id_str ||
          targetTweet.in_reply_to_status_id_str ||
          targetTweet.in_reply_to_user_id_str)
    );

    const existing = tweetsById.get(tweetId);
    if (existing) {
      const existingKeys = new Set(existing.media.map((m) => m.urlKey || m.mediaKey));
      for (const m of media) {
        const key = m.urlKey || m.mediaKey;
        if (key && !existingKeys.has(key)) {
          existingKeys.add(key);
          existing.media.push(m);
        }
      }
      if (!existing.text && captionText) existing.text = captionText;
      if (!existing.createdAt && createdAt) existing.createdAt = createdAt;
      continue;
    }

    tweetsById.set(tweetId, {
      tweetId,
      outerTweetId: String(outerTweet.rest_id || outerTweet.id_str || tweetId),
      outerAuthorId,
      outerAuthorHandle,
      authorHandle,
      createdAt,
      text: captionText,
      isRetweet,
      isReply,
      media,
    });
  }

  return { tweets: Array.from(tweetsById.values()), skippedRetweetCount };
}

/**
 * Parses any X GraphQL profile response (UserByScreenName, UserTweets, UserMedia, etc.)
 * into normalized media-bearing tweet entries.
 */
export function parseGraphQLProfilePayload(
  payload,
  { profileHandleHint = "", excludeRetweets = true, includeVideos = true } = {}
) {
  const out = {
    userMapping: null,
    tweets: [],
    skippedRetweetCount: 0,
  };

  if (!payload || typeof payload !== "object") return out;

  const { userResult, instructions } = extractTimelineInstructions(payload);

  if (userResult?.rest_id) {
    const screenName = extractUserScreenName(userResult);
    if (screenName) {
      out.userMapping = {
        userId: String(userResult.rest_id),
        handle: screenName.toLowerCase(),
      };
    }
  }

  let rawTweetResults = [];
  for (const instr of instructions) {
    if (!instr || typeof instr !== "object") continue;

    if (instr.entry) {
      rawTweetResults.push(...collectTweetItemsFromEntry(instr.entry));
    }
    if (Array.isArray(instr.entries)) {
      for (const entry of instr.entries) {
        rawTweetResults.push(...collectTweetItemsFromEntry(entry));
      }
    }
    if (Array.isArray(instr.moduleItems)) {
      for (const modItem of instr.moduleItems) {
        rawTweetResults.push(...collectTweetItemsFromEntry(modItem));
      }
    }
  }

  if (rawTweetResults.length === 0 && payload?.data?.tweetResult) {
    rawTweetResults.push(payload.data.tweetResult);
  }

  if (rawTweetResults.length === 0) {
    rawTweetResults = collectTweetResultsFallback(payload?.data || payload);
  }

  const normalized = normalizeRawTweetList(rawTweetResults, {
    profileHandleHint,
    excludeRetweets,
    includeVideos,
  });

  out.tweets = normalized.tweets;
  out.skippedRetweetCount = normalized.skippedRetweetCount;
  return out;
}
