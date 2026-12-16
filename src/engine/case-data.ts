// How long loaded case data stays in chrome.storage.local, and what sign out
// removes. Every function here swallows storage errors: an orphaned content
// script must not turn cleanup into an uncaught rejection.

import { FLAG_KEYS } from "../flag/storage-keys";
import { STORAGE_KEYS } from "../runner/payload";
import { DEBUG_LOG_KEY, PREFERENCE_KEYS } from "./storage-keys";

export type Portal = "myuscis" | "flag";

export const CASE_DATA_TTL_MS = 30 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;

interface CaseDataGroup {
  loadedAt: string;
  /** Any of these present means a case is loaded. */
  payload: string[];
  keys: string[];
}

const GROUPS: Record<Portal, CaseDataGroup> = {
  myuscis: {
    loadedAt: STORAGE_KEYS.loadedAt,
    payload: [STORAGE_KEYS.fieldValues, STORAGE_KEYS.caseId],
    keys: Object.values(STORAGE_KEYS).filter(
      (key) => key !== STORAGE_KEYS.accessToken && key !== STORAGE_KEYS.apiBaseUrl,
    ),
  },
  flag: {
    loadedAt: FLAG_KEYS.loadedAt,
    payload: [FLAG_KEYS.fieldValues, FLAG_KEYS.caseId],
    keys: Object.values(FLAG_KEYS),
  },
};

function isLoaded(group: CaseDataGroup, stored: Record<string, unknown>): boolean {
  return group.payload.some((key) => stored[key] !== undefined);
}

/** Remove each portal's case data once it has gone unused for the time limit. */
export async function expireCaseData(): Promise<void> {
  try {
    const groups = Object.values(GROUPS);
    const stored = await chrome.storage.local.get(groups.flatMap((g) => [g.loadedAt, ...g.payload]));
    const expired: string[] = [];
    let live = 0;
    for (const group of groups) {
      if (!isLoaded(group, stored)) continue;
      const loadedAt = stored[group.loadedAt];
      if (typeof loadedAt !== "number") {
        live += 1;
        await chrome.storage.local.set({ [group.loadedAt]: Date.now() });
      } else if (Date.now() - loadedAt > CASE_DATA_TTL_MS) {
        expired.push(...group.keys);
      } else {
        live += 1;
      }
    }
    if (!expired.length) return;
    if (!live) expired.push(DEBUG_LOG_KEY);
    await chrome.storage.local.remove(expired);
  } catch {
    /* storage unavailable */
  }
}

/** Restart the clock for a portal's case data, if it has any. */
export async function touchCaseData(portal: Portal): Promise<void> {
  try {
    const group = GROUPS[portal];
    const stored = await chrome.storage.local.get(group.payload);
    if (isLoaded(group, stored)) await chrome.storage.local.set({ [group.loadedAt]: Date.now() });
  } catch {
    /* storage unavailable */
  }
}

/** Keep a portal's data alive while `body` runs, however long it takes. */
export async function keepCaseDataAlive<T>(portal: Portal, body: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => void touchCaseData(portal), TOUCH_EVERY_MS);
  try {
    return await body();
  } finally {
    clearInterval(timer);
  }
}

/** Working on the form counts as activity; an idle tab expires its data. */
export function watchCaseActivity(portal: Portal, onForm: () => boolean): void {
  let last = 0;
  const onUse = (): void => {
    if (Date.now() - last < TOUCH_EVERY_MS || !onForm()) return;
    last = Date.now();
    void expireCaseData().then(() => touchCaseData(portal));
  };
  for (const type of ["click", "input", "keydown"]) {
    document.addEventListener(type, onUse, { capture: true, passive: true });
  }
  setInterval(() => void expireCaseData(), TOUCH_EVERY_MS);
}

/** Sign out: remove everything except the listed preferences. */
export async function clearSession(): Promise<void> {
  const keep = new Set<string>(Object.values(PREFERENCE_KEYS));
  const stored = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(stored).filter((key) => !keep.has(key)));
}
