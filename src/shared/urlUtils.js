import { PROFILE_SUBROUTES, RESERVED_ROUTES } from "./constants.js";

/**
 * Extracts a lowercase X profile handle (without '@') if the URL points to a
 * profile page (/<handle>, /<handle>/media, /<handle>/with_replies, /<handle>/highlights, /<handle>/likes)
 * or a profile owner's status thread (/<handle>/status/<id>, /<handle>/status/<id>/photo|video/N).
 * Returns null for non-profile routes (e.g. /home, /explore, /user/status/123/quotes).
 */
export function extractProfileHandle(urlString) {
  if (!urlString) return null;
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return null;
  }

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
  if (!first) return null;

  const lowerFirst = first.toLowerCase();
  if (RESERVED_ROUTES.has(lowerFirst)) return null;

  // Valid X handles are 1..15 alphanumeric/underscore chars
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(first)) return null;

  if (segments.length === 1) {
    return lowerFirst;
  }

  if (segments.length === 2 && PROFILE_SUBROUTES.has(segments[1].toLowerCase())) {
    return lowerFirst;
  }

  if (segments.length === 3 && segments[1].toLowerCase() === "status" && /^\d+$/.test(segments[2])) {
    return lowerFirst;
  }

  if (
    segments.length === 5 &&
    segments[1].toLowerCase() === "status" &&
    /^\d+$/.test(segments[2]) &&
    (segments[3].toLowerCase() === "photo" || segments[3].toLowerCase() === "video")
  ) {
    return lowerFirst;
  }

  return null;
}

/**
 * Upgrades pbs.twimg.com/media URLs to request original resolution (name=orig).
 */
export function upgradePhotoUrlToOrig(urlString) {
  if (!urlString) return "";
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return urlString;
  }

  if (!parsed.hostname.endsWith("pbs.twimg.com") || !parsed.pathname.includes("/media/")) {
    return urlString;
  }

  // Handle legacy ":large" / ":orig" suffix in pathname if present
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
}

/**
 * Normalizes a media URL into a canonical dedup key so DOM fallback URLs
 * (e.g. name=small or name=900x900) match GraphQL URLs (name=orig).
 */
export function normalizeMediaUrlKey(urlString) {
  if (!urlString) return "";
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return urlString;
  }

  let pathname = parsed.pathname;
  const colonIdx = pathname.lastIndexOf(":");
  if (colonIdx > pathname.lastIndexOf("/")) {
    pathname = pathname.slice(0, colonIdx);
  }
  // Strip extension if format is in pathname so /media/ABC.jpg and /media/ABC?format=jpg match
  const dotIdx = pathname.lastIndexOf(".");
  const slashIdx = pathname.lastIndexOf("/");
  let format = parsed.searchParams.get("format")?.toLowerCase() || "";
  if (dotIdx > slashIdx) {
    if (!format) {
      format = pathname.slice(dotIdx + 1).toLowerCase();
    }
    pathname = pathname.slice(0, dotIdx);
  }

  const host = parsed.hostname.toLowerCase();
  if (host.endsWith("pbs.twimg.com")) {
    return `${host}${pathname}${format ? `.${format}` : ""}`;
  }

  // For video.twimg.com or other hosts, strip query string tokens/tags while keeping path
  return `${host}${parsed.pathname}`;
}

export function inferExtension(urlString, mediaType = "photo") {
  const defaultExt = mediaType === "photo" ? "jpg" : "mp4";
  if (!urlString) return defaultExt;

  try {
    const parsed = new URL(urlString);
    const fmt = parsed.searchParams.get("format");
    if (fmt && /^[a-zA-Z0-9]{2,5}$/.test(fmt)) {
      return fmt.toLowerCase();
    }
    let pathname = parsed.pathname;
    const colonIdx = pathname.lastIndexOf(":");
    if (colonIdx > pathname.lastIndexOf("/")) {
      pathname = pathname.slice(0, colonIdx);
    }
    const match = pathname.match(/\.([a-zA-Z0-9]{2,5})$/);
    if (match) {
      return match[1].toLowerCase();
    }
  } catch {
    // ignore
  }
  return defaultExt;
}

/**
 * Strips the query string (e.g. ?tag=12) from a media URL for 403 fallback attempts.
 */
export function stripQueryString(urlString) {
  if (!urlString) return "";
  try {
    const parsed = new URL(urlString);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    const idx = String(urlString).indexOf("?");
    return idx >= 0 ? String(urlString).slice(0, idx) : String(urlString);
  }
}

/**
 * Extracts pixel area (width * height) from video.twimg.com paths like .../1280x720/...
 */
export function inferVideoResolutionScore(urlString) {
  if (!urlString) return 0;
  const match = String(urlString).match(/\/(\d{2,4})x(\d{2,4})\//);
  if (!match) return 0;
  return Number(match[1]) * Number(match[2]);
}
