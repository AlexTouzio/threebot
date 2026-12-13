// One project's entry in T3 Code's `projectSettingsOverrides`, changed one writer at a time.
//
// T3 replaces a project's whole entry on `server.updateSettings`, so every writer reads the entry, changes
// its own key and sends the rest back as it read it. Two writers doing that at once (the Bot's own MCP
// servers, a user's MCP switch, a skill switch) could each send back an entry without the other's change.
// Every Threebot writer goes through `updateProjectSettingsEntry`, which runs one change per machine and
// project at a time and reads the entry inside that turn, so a change never starts from a stale copy.
//
// T3 offers no compare-and-swap, so a change made at the same moment in T3 Code's own settings page can
// still race; reading inside the turn keeps that window to one round trip.

export type ProjectSettingsCall = (environmentId: string, tag: string, payload: object) => Promise<any>;

const PROJECT_ID = /^[\w:.-]{1,256}$/;
const isRecord = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

const localAliases = new Set<string>();
/** This machine's own environment id, which names the same T3 as "local" (the gateway learns it from T3). */
export function aliasLocalEnvironment(environmentId: string | null | undefined) {
  if (environmentId && environmentId !== "local") localAliases.add(environmentId);
}

/** "local", null, "" and this machine's own id all name this machine's T3; any other id is a paired machine. */
export const settingsEnvironmentKey = (environmentId: string | null | undefined) =>
  (environmentId && environmentId !== "local" && !localAliases.has(environmentId) ? environmentId : "local");

const queues = new Map<string, Promise<unknown>>();

/** Runs `work` after every earlier change to the same machine's project, whatever the outcome of those. */
export function serializeProjectSettings<T>(environmentId: string | null | undefined, projectId: string, work: () => Promise<T>): Promise<T> {
  const key = `${settingsEnvironmentKey(environmentId)}\u0000${projectId}`;
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.then(() => {}, () => {});
  queues.set(key, tail);
  void tail.finally(() => { if (queues.get(key) === tail) queues.delete(key); });
  return next;
}

/** T3's settings, from `server.getSettings` or, on T3 Code that answers them only there, its config. */
export async function readT3Settings(call: ProjectSettingsCall, environmentId: string | null | undefined): Promise<Record<string, any> | null> {
  const environment = settingsEnvironmentKey(environmentId);
  const settings = await call(environment, "server.getSettings", {}).catch(() => null);
  if (isRecord(settings)) return settings;
  const config = await call(environment, "server.getConfig", {}).catch(() => null);
  return isRecord(config?.settings) ? config.settings : null;
}

/** The project's own entry as T3 holds it, or an empty one. */
export function projectEntry(settings: unknown, projectId: string): Record<string, any> {
  const overrides = isRecord(settings) ? settings.projectSettingsOverrides : undefined;
  const entry = isRecord(overrides) && Object.hasOwn(overrides, projectId) ? overrides[projectId] : undefined;
  return isRecord(entry) ? entry : {};
}

export type ProjectEntryChange =
  /** Nothing to write: the answer goes back as is. */
  | { write: false; value?: unknown }
  /** The whole entry to send back: every key the change doesn't own, as read. */
  | { write: true; entry: Record<string, any>; value?: unknown };

/**
 * Reads the project's entry on one machine and, when `change` asks, writes the entry it returns, all in
 * one turn for that machine's project. `change` sees the settings (null when T3 didn't answer) and the
 * entry, and decides; it can throw to refuse. Answers what `change` put in `value`, plus what T3 saved.
 */
export async function updateProjectSettingsEntry<T = unknown>({ call, environmentId, projectId, change, writeFailure = "T3 Code didn't save the project settings." }: {
  call: ProjectSettingsCall;
  environmentId: string | null | undefined;
  projectId: string;
  change: (settings: Record<string, any> | null, entry: Record<string, any>) => ProjectEntryChange | Promise<ProjectEntryChange>;
  /** The error when T3 refuses the write: a fixed message (T3's own is never echoed: it could repeat a secret), or a mapper. */
  writeFailure?: string | ((error: unknown) => Error);
}): Promise<{ written: boolean; value: T | undefined; saved: Record<string, any> | null }> {
  if (!PROJECT_ID.test(projectId)) throw failure("Invalid project.");
  const environment = settingsEnvironmentKey(environmentId);
  return serializeProjectSettings(environment, projectId, async () => {
    const settings = await readT3Settings(call, environment);
    const decision = await change(settings, projectEntry(settings, projectId));
    if (!decision.write) return { written: false, value: decision.value as T | undefined, saved: null };
    let saved: unknown;
    try {
      saved = await call(environment, "server.updateSettings", { patch: { projectSettingsOverrides: { [projectId]: decision.entry } } });
    } catch (error) {
      throw typeof writeFailure === "function" ? writeFailure(error) : failure(writeFailure, 502);
    }
    return { written: true, value: decision.value as T | undefined, saved: isRecord(saved) ? saved : null };
  });
}
