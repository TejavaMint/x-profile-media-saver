export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  excludeRetweets: true,
  includeOwnerReplies: true,
  includeVideos: true,
  showHud: true,
  storageMode: "downloads", // "downloads" | "custom_folder"
  programFolderName: "XProfileMediaSaver",
  customDirName: "",
  timeSeparator: "-", // "-" | "." | "："
  maxCaptionLength: 60,
  autoScrollIntervalMs: 1400,
  trackedProfiles: [],
});

export const RESERVED_ROUTES = new Set([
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

export const PROFILE_SUBROUTES = new Set([
  "media",
  "with_replies",
  "highlights",
  "likes",
  "videos",
  "articles",
]);

export const HOOK_SOURCE = "X_PROFILE_MEDIA_SAVER_HOOK";

export const MSG = Object.freeze({
  GRAPHQL_PAYLOAD: "GRAPHQL_PAYLOAD",
  DOM_MEDIA_BATCH: "DOM_MEDIA_BATCH",
  FIBER_MEDIA_BATCH: "FIBER_MEDIA_BATCH",
  PAGE_CONTEXT_CHANGED: "PAGE_CONTEXT_CHANGED",
  TAB_STATS_UPDATE: "TAB_STATS_UPDATE",
  GET_STATUS: "GET_STATUS",
  UPDATE_SETTINGS: "UPDATE_SETTINGS",
  REGISTER_PROFILE: "REGISTER_PROFILE",
  UNREGISTER_PROFILE: "UNREGISTER_PROFILE",
  TRIGGER_RESCAN: "TRIGGER_RESCAN",
  RETRY_UNSAVED: "RETRY_UNSAVED",
  CUSTOM_DIR_REAUTHORIZED: "CUSTOM_DIR_REAUTHORIZED",
  CLEAR_HISTORY: "CLEAR_HISTORY",
  GET_PROFILE_COUNTS: "GET_PROFILE_COUNTS",
  RESET_TO_DEFAULT_STORAGE: "RESET_TO_DEFAULT_STORAGE",
  OPEN_OPTIONS_REAUTH: "OPEN_OPTIONS_REAUTH",
  OPEN_CHROME_DOWNLOAD_SETTINGS: "OPEN_CHROME_DOWNLOAD_SETTINGS",
  OFFSCREEN_FETCH_VIDEO_BLOB: "OFFSCREEN_FETCH_VIDEO_BLOB",
  OFFSCREEN_REVOKE_BLOB: "OFFSCREEN_REVOKE_BLOB",
  OFFSCREEN_CHECK_DIR_PERMISSION: "OFFSCREEN_CHECK_DIR_PERMISSION",
  OFFSCREEN_WRITE_CUSTOM_FILE: "OFFSCREEN_WRITE_CUSTOM_FILE",
});

export const STORAGE_KEYS = Object.freeze({
  SETTINGS: "xpms_settings",
  RUNTIME: "xpms_runtime",
  SESSION_USER_MAP: "xpms_session_user_map",
  SESSION_PENDING_DOWNLOADS: "xpms_session_pending_downloads",
  SESSION_QUEUED_TASKS: "xpms_session_queued_tasks",
});
