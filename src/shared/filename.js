const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1F\x7F\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ALLOWED_TIME_SEPARATORS = new Set(["-", ".", "：", "_"]);

/**
 * Sanitizes a single path segment (folder name or filename component) for Windows/POSIX safety.
 */
export function sanitizeSegment(value, fallback = "unknown") {
  let cleaned = String(value ?? "")
    .replace(ILLEGAL_FILENAME_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");

  if (!cleaned) {
    cleaned = fallback;
  }

  if (WINDOWS_RESERVED_NAMES.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  return cleaned;
}

/**
 * Strips X t.co shortlinks, collapses whitespace, sanitizes illegal chars,
 * and safely truncates by Unicode code points.
 */
export function cleanTweetCaption(text, maxLength = 60) {
  if (!text) return "";

  const withoutShortLinks = String(text)
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/https?:\/\/t\.co\/[A-Za-z0-9]+/gi, " ");
  const collapsed = withoutShortLinks
    .replace(/[\r\n\t]+/g, " ")
    .replace(ILLEGAL_FILENAME_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!collapsed) return "";

  const limit = Math.max(0, Number(maxLength) || 0);
  if (limit === 0) return "";

  const codePoints = Array.from(collapsed);
  const sliced = codePoints.length > limit ? codePoints.slice(0, limit).join("") : collapsed;

  return sliced.trim().replace(/[. ]+$/g, "");
}

/**
 * Formats a tweet timestamp into local YYYY.MM.DD and HH<sep>MM<sep>SS strings.
 * Defaults separator to '-' because ':' is forbidden in Windows filenames.
 */
export function formatLocalDateTime(dateInput, timeSeparator = "-") {
  const sep = ALLOWED_TIME_SEPARATORS.has(timeSeparator) ? timeSeparator : "-";
  let date = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(date.getTime())) {
    date = new Date();
  }

  const pad2 = (n) => String(n).padStart(2, "0");
  const dateStr = `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
  const timeStr = `${pad2(date.getHours())}${sep}${pad2(date.getMinutes())}${sep}${pad2(date.getSeconds())}`;

  return { dateStr, timeStr };
}

/**
 * Builds filename matching:
 * 계정명_날짜(2026.11.11)_시간(11-11-11)_피드에 쓴 글_(여러개라면)순서.확장자
 */
export function buildMediaFilename({
  account,
  createdAt,
  text,
  index = 1,
  totalMedia = 1,
  extension = "jpg",
  timeSeparator = "-",
  maxCaptionLength = 60,
}) {
  const safeAccount = sanitizeSegment(String(account || "").replace(/^@/, ""), "unknown");
  const { dateStr, timeStr } = formatLocalDateTime(createdAt, timeSeparator);
  const safeCaption = cleanTweetCaption(text, maxCaptionLength);
  const safeExt = sanitizeSegment(String(extension || "jpg").replace(/^\./, ""), "jpg").toLowerCase();

  const parts = [safeAccount, dateStr, timeStr];
  if (safeCaption) {
    parts.push(safeCaption);
  }
  if (Number(totalMedia) > 1) {
    parts.push(String(index));
  }

  let stem = parts.join("_");
  const stemCodePoints = Array.from(stem);
  if (stemCodePoints.length > 110) {
    stem = stemCodePoints.slice(0, 110).join("").trim().replace(/[. ]+$/g, "") || safeAccount;
  }

  return `${stem}.${safeExt}`;
}

export function buildRelativeDownloadPath({
  programFolderName = "XProfileMediaSaver",
  profileHandle = "unknown",
  filename,
}) {
  const safeProgramRaw = sanitizeSegment(programFolderName, "XProfileMediaSaver");
  const safeProgram = Array.from(safeProgramRaw).slice(0, 40).join("").trim() || "XProfileMediaSaver";
  const safeHandle = sanitizeSegment(String(profileHandle).replace(/^@/, "").toLowerCase(), "unknown");
  const safeFilename = sanitizeSegment(filename, "media.jpg");
  return `${safeProgram}/${safeHandle}/${safeFilename}`;
}
