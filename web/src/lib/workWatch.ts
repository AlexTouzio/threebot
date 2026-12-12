import { recentWork, workState, WORK_DAY } from "./workOverview.ts";
import type { Machine, Subagent, ThreadPreview, ThreadShell } from "./types.ts";

export type RemoteWork = ThreadPreview["remoteWork"];

export type WorkWatchInput = {
  /** The Work panel is on screen: its rows want children's outcomes too, not just what needs the user. */
  open: boolean;
  /** This machine's session is open; nothing is read without it. */
  online: boolean;
  /** Another machine is paired or linked, at any status: work may have been delegated to it. */
  peers: boolean;
  threads: Record<string, ThreadShell>;
  /** Bot main threads and routine threads: Work reads their families while it is open. */
  roots: ReadonlyMap<string, unknown>;
  /** Threads the roster's preview batch already covers, so they need no probe of their own. */
  previewed: (id: string) => boolean;
  /** Remote child → the thread that delegated it, from loaded parent projections. */
  delegates: ReadonlyMap<string, string>;
  agents: ReadonlyMap<string, Subagent>;
  routes: ReadonlyMap<string, Machine["route"]>;
  /** The gateway preview's summary of a thread's delegations to other machines, when known. */
  remoteWork: (id: string) => RemoteWork | undefined;
  owned: (id: string) => boolean;
  now: number;
};

export type WorkWatchPlan = {
  /** Conversations whose projection stream Work holds open. */
  watch: Set<string>;
  /** Families to read once, for children T3 leaves out of the shell. */
  families: Set<string>;
  /** Local threads whose gateway preview should be checked for delegations (batched, cached by stamp). */
  probe: string[];
};

const EMPTY: WorkWatchPlan = { watch: new Set(), families: new Set(), probe: [] };

/**
 * What the Work overview keeps open. Nothing is opened for an idle conversation: with Work closed, a
 * conversation is streamed only while it holds an actionable delegation to another machine, which the
 * gateway's batched preview reports without opening anything. Opening Work adds what its rows show.
 */
export function planWorkWatch(input: WorkWatchInput): WorkWatchPlan {
  const { open, online, peers, threads, roots, previewed, delegates, agents, routes, remoteWork, owned, now } = input;
  if (!online || (!open && !peers)) return EMPTY;
  const watch = new Set<string>();
  const families = new Set<string>();
  const probe: string[] = [];
  const streamable = (thread: ThreadShell) => !thread.environmentId || routes.get(thread.environmentId) === "direct";

  // A loaded parent whose delegation is still working stays watched until it finishes, whatever its preview says.
  const delegating = new Set<string>();
  for (const [child, parent] of delegates) if (workState(undefined, agents.get(child))?.group === "working") delegating.add(parent);

  for (const thread of Object.values(threads)) {
    if (thread.archivedAt || !streamable(thread)) continue;
    const recentlyUpdated = Date.parse(thread.updatedAt) >= now - WORK_DAY;
    const state = recentWork(thread, now);
    if (!recentlyUpdated && !state && !delegating.has(thread.id) && remoteWork(thread.id)?.kind !== "active") continue;
    if (!owned(thread.id)) continue;
    if (peers) {
      const delegated = remoteWork(thread.id);
      const doneToday = delegated?.kind === "done" && Date.parse(delegated.at) >= now - WORK_DAY;
      if (delegated?.kind === "active" || delegating.has(thread.id) || (open && doneToday)) watch.add(thread.id);
      // Bot main threads have the roster's preview already; other local conversations active today are checked in one batch.
      else if (!thread.environmentId && !previewed(thread.id) && (recentlyUpdated || state)) probe.push(thread.id);
    }
    if (!open) continue;
    const parent = thread.lineage?.parentThreadId;
    if (parent && thread.lineage.relationshipToParent === "subagent") watch.add(parent);
    if (state) watch.add(thread.id);
    // Another machine's shell leaves its idle subagents out too: its family read brings them back.
    if (thread.environmentId && state) families.add(thread.lineage?.rootThreadId || thread.id);
  }
  // Work lists a child's outcome for a day: a root quiet longer than that has none to add.
  if (open) for (const id of roots.keys()) {
    const root = threads[id];
    if (root && !root.archivedAt && (Date.parse(root.updatedAt) >= now - WORK_DAY || recentWork(root, now) || delegating.has(id))) families.add(id);
  }
  return { watch, families, probe: probe.sort() };
}
