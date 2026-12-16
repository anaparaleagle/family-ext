// Storage keys that are not part of a loaded payload. Constants only, so every
// bundle can import this file.

/** The only keys that survive a sign out. Anything not listed here is removed. */
export const PREFERENCE_KEYS = {
  apiBaseUrl: "apiBaseUrl",
  formMaps: "formMaps",
  toolbarPos: "mkFamilyToolbarPos",
  toolbarCollapsed: "mkFamilyToolbarCollapsed",
} as const;

export const ACCESS_TOKEN_KEY = "accessToken";
export const DEBUG_LOG_KEY = "mkFamilyDebugLog";
