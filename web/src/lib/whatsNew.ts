export const WHATS_NEW_STORAGE_KEY = "threebot:whats-new:last-seen-version";

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Normalizes a semver string (stripping any leading `v`), or returns null if invalid. */
export function normalizeVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return match[4] ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}-${match[4]}` : `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`;
}

/**
 * Compares two semver strings (`> 0` when `a > b`, `0` when equal, `< 0` when `a < b`).
 * Returns `null` if either value is not a valid semver string.
 */
export function compareAppVersions(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(String(a).trim());
  const mb = SEMVER_RE.exec(String(b).trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  // A prerelease (e.g. 0.2.0-rc.1) precedes its matching stable release (0.2.0).
  if (!ma[4] || !mb[4]) return ma[4] ? -1 : mb[4] ? 1 : 0;
  return ma[4].localeCompare(mb[4], "en", { numeric: true });
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Reads the last-seen app version from localStorage safely. */
export function readLastSeenVersion(
  storage: StorageLike | null | undefined = defaultStorage(),
  key = WHATS_NEW_STORAGE_KEY,
): string | null {
  if (!storage) return null;
  try {
    return normalizeVersion(storage.getItem(key));
  } catch {
    return null;
  }
}

/** Persists the last-seen app version into localStorage safely. */
export function writeLastSeenVersion(
  version: string,
  storage: StorageLike | null | undefined = defaultStorage(),
  key = WHATS_NEW_STORAGE_KEY,
): boolean {
  const clean = normalizeVersion(version);
  if (!clean || !storage) return false;
  try {
    storage.setItem(key, clean);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when `runningVersion` is a valid non-zero version newer than `lastSeenVersion`.
 * When `lastSeenVersion` is absent (first run or upgrade from a version before tracking existed),
 * respects `showOnFirstRun` (defaults to `true`).
 */
export function isNewerVersion(
  runningVersion: string | null | undefined,
  lastSeenVersion: string | null | undefined,
  options?: { showOnFirstRun?: boolean },
): boolean {
  const running = normalizeVersion(runningVersion);
  if (!running || running === "0.0.0") return false;
  const seen = normalizeVersion(lastSeenVersion);
  if (!seen) return options?.showOnFirstRun !== false;
  const cmp = compareAppVersions(running, seen);
  return cmp !== null && cmp > 0;
}

/**
 * What to do with What's New when the app starts on `runningVersion`:
 * - a brand-new install (nothing saved yet) saves the running version silently and shows nothing, so the
 *   first launch lands in the user's Bot rather than a changelog (`showOnFirstRun: false`);
 * - a later launch on a newer version than the one saved returns "show" (the caller saves it once shown);
 * - anything else, including a development build (0.0.0), returns "none".
 */
export function whatsNewOnLaunch(
  runningVersion: string | null | undefined,
  storage: StorageLike | null | undefined = defaultStorage(),
  key = WHATS_NEW_STORAGE_KEY,
): "seeded" | "show" | "none" {
  const running = normalizeVersion(runningVersion);
  if (!running || running === "0.0.0") return "none";
  const seen = readLastSeenVersion(storage, key);
  if (!seen) return writeLastSeenVersion(running, storage, key) ? "seeded" : "none";
  return isNewerVersion(running, seen, { showOnFirstRun: false }) ? "show" : "none";
}
