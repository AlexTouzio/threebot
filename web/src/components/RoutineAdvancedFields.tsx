// A routine's advanced options: fallback models (tried in order when the routine's model is out of usage,
// rate limited or down) and a zero-token gate script (exit 0 runs; any non-zero exit skips at 0 tokens).
// Checked with the same rules the gateway uses (shared/routine-advanced.mts). Fallback models work on any
// T3 for this machine's routines, since the gateway keeps and runs them (server/model-failover.mts); the
// gate script hides when T3 says it doesn't have it.
import { useId } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import {
  GATE_SCRIPT_EXAMPLE, GATE_TIMEOUT_SECONDS, MAX_FALLBACK_FAMILIES, MAX_FALLBACK_MODELS,
  normalizeRoutineAdvanced, type RoutineAdvanced, type RoutineModelRef,
} from "../../../shared/routine-advanced.mts";
import type { Provider } from "../lib/types";
import { useT3Features } from "../lib/t3Extensions";
import { useT } from "../i18n";

export type { RoutineAdvanced } from "../../../shared/routine-advanced.mts";
export const EMPTY_ROUTINE_ADVANCED: RoutineAdvanced = { fallbackModels: [], gateScript: null };

/** The checked value and what's wrong with it, for the form's Save button. */
export function checkRoutineAdvanced(value: RoutineAdvanced, providers: readonly Provider[], primary: RoutineModelRef | null) {
  return normalizeRoutineAdvanced(value, { primary, providers: providers.map((provider) => ({ instanceId: provider.instanceId, driver: provider.driver })) });
}

export function RoutineAdvancedFields({ value, onChange, providers, primary, isWebhook = false, gateSupported, fallbacksSupported }: {
  value: RoutineAdvanced;
  onChange: (next: RoutineAdvanced) => void;
  providers: readonly Provider[];
  primary: RoutineModelRef | null;
  isWebhook?: boolean;
  gateSupported?: boolean;
  /** Whether a chain can be kept for this routine: T3 stores it, or this gateway does for its own machine. */
  fallbacksSupported?: boolean;
}) {
  const t = useT();
  const { features } = useT3Features();
  const id = useId();
  const { errors } = checkRoutineAdvanced(value, providers, primary);
  const showFallbacks = (fallbacksSupported ?? features.routineFallbackModels === "supported") || value.fallbackModels.length > 0;
  const canGate = gateSupported ?? features.routineGateScript === "supported";
  const showGate = !isWebhook && (canGate || Boolean(value.gateScript));
  const usable = providers.filter((provider) => provider.enabled && provider.models.length);
  const setModels = (fallbackModels: RoutineModelRef[]) => onChange({ ...value, fallbackModels });
  const move = (index: number, by: number) => {
    const next = [...value.fallbackModels];
    const [item] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + by)), 0, item);
    setModels(next);
  };
  const keyOf = (ref: RoutineModelRef) => `${ref.instanceId}\u0000${ref.model}`;
  if (!showFallbacks && !showGate) return null;

  return (
    <div className="space-y-4" data-routine-advanced>
      {showFallbacks && (
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium">{t("routine.fallback.title")}</legend>
          <p className="text-[12px] text-muted">{t("routine.fallback.desc", { models: MAX_FALLBACK_MODELS, providers: MAX_FALLBACK_FAMILIES })}</p>
          {value.fallbackModels.map((ref, index) => (
            <div key={`${keyOf(ref)}-${index}`} className="flex items-center gap-1">
              <select aria-label={`Fallback ${index + 1}`} value={keyOf(ref)} className="min-w-0 flex-1 truncate rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]"
                onChange={(event) => {
                  const [instanceId, model] = event.target.value.split("\u0000");
                  setModels(value.fallbackModels.map((item, i) => i === index ? { instanceId, model } : item));
                }}>
                {!usable.some((provider) => provider.instanceId === ref.instanceId && provider.models.some((model) => model.slug === ref.model)) && <option value={keyOf(ref)}>{ref.model}</option>}
                {usable.map((provider) => (
                  <optgroup key={provider.instanceId} label={provider.displayName}>
                    {provider.models.map((model) => <option key={model.slug} value={keyOf({ instanceId: provider.instanceId, model: model.slug })}>{model.name}</option>)}
                  </optgroup>
                ))}
              </select>
              <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => move(index, -1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowUp size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Move down" disabled={index === value.fallbackModels.length - 1} onClick={() => move(index, 1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowDown size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Remove" onClick={() => setModels(value.fallbackModels.filter((_, i) => i !== index))} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover"><X size={13} aria-hidden="true" /></button>
            </div>
          ))}
          {value.fallbackModels.length < MAX_FALLBACK_MODELS && usable.length > 0 && (
            <button type="button" className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg"
              onClick={() => {
                const taken = new Set([...value.fallbackModels, ...(primary ? [primary] : [])].map(keyOf));
                const free = usable.flatMap((provider) => provider.models.map((model) => ({ instanceId: provider.instanceId, model: model.slug }))).find((ref) => !taken.has(keyOf(ref)));
                if (free) setModels([...value.fallbackModels, free]);
              }}>
              <Plus size={13} aria-hidden="true" />{t("routine.fallback.add")}
            </button>
          )}
        </fieldset>
      )}

      {showGate && (
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium">Gate script</legend>
          <p className="text-[12px] text-muted" id={`${id}-gate-help`}>
            Runs in the routine&apos;s worktree or project folder before each scheduled run (not manual tests or webhooks).
            Exit 0 to start the routine; any non-zero exit skips it at 0 tokens.
            Times out after {GATE_TIMEOUT_SECONDS}s (timeout or launch error fails closed and logs an error instead of starting the model).
          </p>
          <textarea aria-label="Gate script" aria-describedby={`${id}-gate-help`} rows={4} spellCheck={false} value={value.gateScript ?? ""} placeholder={GATE_SCRIPT_EXAMPLE}
            onChange={(event) => onChange({ ...value, gateScript: event.target.value || null })}
            className="w-full rounded-xl border border-line bg-transparent px-3 py-2 font-mono text-[12px] outline-none focus:border-line-strong" />
          {!value.gateScript && (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="text-[12.5px] underline" onClick={() => onChange({ ...value, gateScript: GATE_SCRIPT_EXAMPLE })}>
                Use an example (run only when git has changes)
              </button>
            </div>
          )}
        </fieldset>
      )}

      {errors.length > 0 && <ul className="space-y-1 text-[12.5px] text-danger" role="alert">{errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </div>
  );
}
