import { t3, threadClient, threadTarget } from "./t3";

export function workspaceClient(threadId: string | null) {
  return threadId ? threadClient(threadId) : t3;
}

export function workspaceEnvironment(threadId: string | null) {
  return threadId ? threadTarget(threadId).environmentId : undefined;
}
