import type { Conversation, DraftContent, ReviewedAction, Senders } from "../../../shared/reviewed-actions.mts";
import { threadTarget } from "./t3";

export type DraftList = { actions: ReviewedAction[]; senders: Senders };
export type Decision = "send" | "decline" | "edit";
export function conversation(key: string): Conversation {
  const { threadId, environmentId } = threadTarget(key);
  return { threadId, environmentId: environmentId ?? "local" };
}

export function reviewClient(source: Conversation) {
  const query = "?" + new URLSearchParams(source);
  async function request<T>(path: string, data?: object): Promise<T> {
    const response = await fetch("/api/reviewed-actions" + path + query, {
      cache: "no-store",
      ...(data && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
    });
    if (!response.ok) throw Object.assign(new Error("Draft request failed"), { status: response.status });
    return await response.json() as T;
  }
  return {
    source,
    list: () => request<DraftList>(""),
    create: (itemId: string, content: DraftContent) => request<ReviewedAction>("", { itemId, content }),
    decide: (draft: ReviewedAction, decision: Decision, content?: DraftContent) =>
      request<ReviewedAction>("/" + draft.id + "/" + decision, { revision: draft.revision, content }),
  };
}
