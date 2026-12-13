import { useState } from "react";
import { MermaidCard } from "./MermaidCard";
import { optionalView } from "./optionalView";

const Diagram = optionalView(() => import("./MermaidDiagram").then((module) => module.MermaidDiagram));

export function LazyMermaidDiagram({ source, streaming }: { source: string; streaming?: boolean }) {
  // Retain the reader's choice if the drawing tools finish loading while they read the source.
  const [sourceVisible, setSourceVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const card = { source, sourceVisible, toggleSource: () => setSourceVisible((visible) => !visible) };
  return <Diagram
    key={attempt}
    {...card}
    streaming={streaming}
    loading={<MermaidCard {...card} kind="loading" />}
    failed={<MermaidCard {...card} kind="error" onRetry={() => setAttempt((value) => value + 1)} />}
  />;
}
