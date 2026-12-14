import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, LoaderCircle, RotateCcw } from "lucide-react";
import { copyText } from "../lib/t3";
import "./MermaidDiagram.css";

type CopyState = "idle" | "copying" | "copied" | "error";

export type MermaidSource = { source: string; sourceVisible: boolean; toggleSource: () => void };

/** Source and copy work even when the drawing tools have never been cached. */
export function MermaidCard({ source, sourceVisible, toggleSource, kind, actions, children, onRetry }: MermaidSource & {
  kind: "loading" | "ready" | "error";
  actions?: ReactNode;
  children?: ReactNode;
  onRetry?: () => void;
}) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const copyOperation = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    copyOperation.current = null; setCopyState("idle");
    return () => { copyOperation.current = null; };
  }, [source]);
  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const copy = async () => {
    if (copyOperation.current) return;
    const operation = Symbol(); copyOperation.current = operation; setCopyState("copying");
    try {
      await copyText(source);
      if (copyOperation.current === operation) { copyOperation.current = null; setCopyState("copied"); }
    } catch { if (copyOperation.current === operation) { copyOperation.current = null; setCopyState("error"); } }
  };
  const copyLabel = copyState === "copied" ? "Copied" : copyState === "copying" ? "Copying…" : "Copy diagram source";
  return <section className="mermaid-card" aria-label="Mermaid diagram" data-diagram-state={kind}>
    <div className="mermaid-toolbar">
      <span>Diagram</span>
      <button type="button" aria-pressed={sourceVisible} onClick={toggleSource}>Source</button>
      <button type="button" aria-label={copyLabel} title={copyLabel} aria-disabled={copyState === "copying"} onClick={copy}>
        {copyState === "copied" ? <Check size={14} aria-hidden="true" /> : copyState === "copying" ? <LoaderCircle size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      {actions}
    </div>
    {!sourceVisible && (kind === "ready" ? children
      : kind === "loading" ? <div className="mermaid-status" role="status"><LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> Rendering diagram…</div>
      : <div className="mermaid-status" role="alert">{navigator.onLine === false ? "Diagrams need a connection the first time. Reload once you're back online." : "Couldn't render this diagram."}<button type="button" onClick={onRetry}><RotateCcw size={13} aria-hidden="true" /> Try again</button></div>)}
    {(sourceVisible || kind === "error") && <pre className="mermaid-source"><code>{source}</code></pre>}
    {copyState === "error" && <div className="mermaid-copy-error" role="alert">Couldn't copy source. Try again.</div>}
    <span role="status" className="sr-only">{copyState === "copied" ? "Diagram source copied." : ""}</span>
  </section>;
}
