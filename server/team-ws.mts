// Filters one member's T3 chat socket (Effect RPC, JSON) in both directions.
//
// Client → T3: every Request is checked with memberRpcDecision. Refused requests never reach T3; the
// member gets a failed Exit for that request id. Allowed ones may be rewritten (message attribution).
// T3 → client: responses to list/stream requests are filtered so other people's private Bots and their
// conversations never reach the member's browser. Chunks keep their place (possibly with no values) so
// the browser still acknowledges them and T3's stream flow control keeps moving.
import {
  filterShellSnapshot,
  filterShellValue,
  filterTasksValue,
  filterThreadListValue,
  isDropped,
  memberRpcDecision,
  type RpcFilter,
  type TaskScope,
  type View,
} from "./team-access.mts";

export type MemberRpcFilter = {
  /** What to do with one client frame: forward (possibly rewritten), or answer the client directly. */
  fromClient(text: string): { forward?: string; reply?: string };
  /** One T3 frame for the client, filtered; null drops it. */
  fromUpstream(text: string): string | null;
};

const MAX_TRACKED = 10_000;

function failure(requestId: string, message: string) {
  return JSON.stringify({
    _tag: "Exit",
    requestId,
    exit: { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: "TeamAccessDenied", message } } },
  });
}

export function createMemberRpcFilter({ viewFor, onDenied }: {
  /** The member's current view. Called per frame, so access changes apply without reconnecting. */
  viewFor: (granted: Map<string, string | null>) => View;
  onDenied?: (tag: string, reason: string) => void;
}): MemberRpcFilter {
  const granted = new Map<string, string | null>();
  const filters = new Map<string, RpcFilter>();
  // Routines this socket has been shown, with where they run, so a change can be checked against that Bot.
  const knownTasks = new Map<string, TaskScope>();
  const knownTask = (id: string) => knownTasks.get(id);
  const seeTask = (id: string, scope: TaskScope) => { if (knownTasks.size < MAX_TRACKED || knownTasks.has(id)) knownTasks.set(id, scope); };

  function fromClient(text: string) {
    let msg: any;
    try { msg = JSON.parse(text); } catch { return {}; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return {};
    if (msg._tag !== "Request") {
      // Ack, Interrupt, Ping, Eof: flow control for requests that were already allowed.
      return { forward: text };
    }
    const id = String(msg.id ?? "");
    const tag = typeof msg.tag === "string" ? msg.tag : "";
    if (!id || !tag) return {};
    const view = viewFor(granted);
    const decision = memberRpcDecision(tag, msg.payload, view, { knownTask });
    if (!decision.allow) {
      onDenied?.(tag, decision.reason);
      return { reply: failure(id, decision.reason) };
    }
    if (decision.grant) view.grantThread(decision.grant.threadId, decision.grant.projectId);
    if (decision.filter) {
      if (filters.size >= MAX_TRACKED) filters.clear();
      filters.set(id, decision.filter);
    }
    if (decision.rewrite !== undefined) {
      const payload = tag === "orchestration.dispatchCommand" ? decision.rewrite : msg.payload;
      return { forward: JSON.stringify({ ...msg, payload }) };
    }
    return { forward: text };
  }

  function filterValue(kind: RpcFilter, value: unknown, view: View): unknown {
    switch (kind) {
      case "shell": return filterShellValue(value, view);
      case "thread-list": return filterThreadListValue(value, view);
      case "tasks": return filterTasksValue(value, view, seeTask);
      case "task-result": {
        const task = (value as any)?.task;
        if (task && typeof task.id === "string") {
          seeTask(task.id, { threadId: typeof task.threadId === "string" ? task.threadId : null, projectId: typeof task.projectId === "string" ? task.projectId : null });
        }
        return value;
      }
    }
  }

  function filterMessage(msg: any, view: View): any {
    if (!msg || typeof msg !== "object") return msg;
    const id = msg.requestId != null ? String(msg.requestId) : null;
    const kind = id ? filters.get(id) : undefined;
    if (!kind) return msg;
    if (msg._tag === "Chunk" && Array.isArray(msg.values)) {
      const values = msg.values.map((v: unknown) => filterValue(kind, v, view)).filter((v: unknown) => !isDropped(v));
      return { ...msg, values };
    }
    if (msg._tag === "Exit") {
      filters.delete(id!);
      if (msg.exit?._tag === "Success") {
        const value = kind === "shell" ? filterShellSnapshot(msg.exit.value, view) : filterValue(kind, msg.exit.value, view);
        return { ...msg, exit: { ...msg.exit, value: isDropped(value) ? null : value } };
      }
    }
    return msg;
  }

  function fromUpstream(text: string) {
    if (!filters.size) return text;
    let data: any;
    try { data = JSON.parse(text); } catch { return text; }
    const view = viewFor(granted);
    if (Array.isArray(data)) return JSON.stringify(data.map((msg) => filterMessage(msg, view)));
    const out = filterMessage(data, view);
    return out === data ? text : JSON.stringify(out);
  }

  return { fromClient, fromUpstream };
}
