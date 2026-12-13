import { useEffect, useState } from "react";
import { handoffStatus, type HandoffStatus } from "../lib/handoff";
import { useApp } from "../store";
import { useT } from "../i18n";

const labels = {
  sent: "draft.sent", waiting: "handoff.waiting", replied: "handoff.replied", failed: "handoff.failed",
  stopped: "handoff.stopped", noReply: "handoff.noReply", timeout: "handoff.timeout",
} as const satisfies Record<HandoffStatus, string>;

/** Reuse the transcript when present. Looking at a message must never start a second stream. */
export function HandoffState({ recipient, sender, id, compact = false, prefix = "" }: {
  recipient: string; sender: string; id: string; compact?: boolean; prefix?: string;
}) {
  const t = useT();
  const [, wake] = useState(0);
  const proof = useApp(s => handoffStatus(s.offline ? undefined : s.threadData[recipient], id, sender, 0));
  const due = typeof proof === "number" && proof > Date.now() ? proof : null;
  useEffect(() => {
    if (!due) return;
    const timer = setTimeout(() => wake(v => v + 1), Math.min(2_147_483_647, Math.max(1, due - Date.now())));
    return () => clearTimeout(timer);
  }, [due]);
  const status = typeof proof === "number" ? due ? "waiting" : "timeout" : proof;
  if (compact && status === "sent") return null;
  return <span data-handoff={status} className={status === "failed" ? "text-danger" : "text-muted"}>{prefix}{t(labels[status])}</span>;
}
