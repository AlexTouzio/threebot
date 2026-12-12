import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Plug } from "lucide-react";
import { Pill, Spinner, Switch } from "./ui";
import { toast } from "../store";
import { externalMemoryApi, type ExternalMemoryPreview, type ExternalMemorySettings, type ExternalMemoryState, type RetainTool } from "../lib/memory";

const PROVIDERS = [
  { value: "none", label: "Off", hint: "Nothing is read or sent." },
  { value: "http-webhook", label: "HTTP webhook", hint: "Post each completed turn to your own endpoint." },
  { value: "mcp", label: "MCP server", hint: "Call a save tool on a memory server you run." },
] as const;

/**
 * Details › Memory › External memory (Beta): the provider, the exact call it would make, and this
 * Bot's switch. Retain is off until both the provider is saved and this Bot is enabled after seeing
 * the call, so nothing leaves the machine by accident.
 */
export function ExternalMemoryCard({ bot }: { bot: { slug: string; name: string } }) {
  const [state, setState] = useState<ExternalMemoryState | null>(null);
  const [draft, setDraft] = useState<ExternalMemorySettings | null>(null);
  const [namespace, setNamespace] = useState("");
  const [preview, setPreview] = useState<ExternalMemoryPreview | null>(null);
  const [tools, setTools] = useState<RetainTool[] | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | "preview" | "tools" | "bot" | null>("load");
  const [error, setError] = useState("");

  const apply = useCallback((next: ExternalMemoryState) => {
    setState(next);
    setDraft(next.settings);
    setNamespace(next.bot?.namespace ?? `bot:${next.bot?.slug ?? ""}`);
  }, []);

  const load = useCallback(async () => {
    setBusy((current) => current ?? "load");
    try {
      const next = await externalMemoryApi.get(bot.slug);
      apply(next);
      setError("");
      setPreview(null);
      setTools(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't load external memory settings");
    } finally { setBusy(null); }
  }, [apply, bot.slug]);

  useEffect(() => { setState(null); setDraft(null); setPreview(null); void load(); }, [load]);

  if (!state || !draft) {
    return <div className="mt-1 rounded-xl border border-line bg-card p-3 text-[12.5px] text-muted">
      {error ? <>Couldn't load external memory: {error} <button className="underline" onClick={() => void load()}>Retry</button></> : <span className="inline-flex items-center gap-2"><Spinner /> Loading external memory…</span>}
    </div>;
  }

  const saved = state.settings;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const provider = draft.provider;
  const configured = saved.provider !== "none";
  // The toggle opens only after the exact call for the saved settings has been shown.
  const previewReady = Boolean(preview) && !dirty;

  const update = (patch: Partial<ExternalMemorySettings>) => { setDraft({ ...draft, ...patch }); setPreview(null); };

  const save = async () => {
    setBusy("save");
    try {
      const settings = await externalMemoryApi.save(draft);
      apply({ ...state, settings });
      setPreview(null);
      toast(settings.provider === "none" ? "External memory is off" : "External memory settings saved");
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't save external memory settings"); }
    finally { setBusy(null); }
  };

  const showPreview = async () => {
    setBusy("preview");
    try {
      setPreview(await externalMemoryApi.preview(bot.slug));
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't build the preview"); }
    finally { setBusy(null); }
  };

  const readTools = async () => {
    setBusy("tools");
    try {
      const result = await externalMemoryApi.tools(draft.endpoint, draft.credentialId);
      setTools(result.tools);
      if (result.suggestion) update({ tool: result.suggestion.tool, textArgument: result.suggestion.textArgument });
      else if (result.tools.length) update({ tool: result.tools[0].name, textArgument: result.tools[0].arguments.find((argument) => argument.required)?.name ?? result.tools[0].arguments[0]?.name ?? "content" });
      toast(result.tools.length ? `${result.tools.length} tool${result.tools.length === 1 ? "" : "s"} found` : "That server listed no tools");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't read the server's tools"); }
    finally { setBusy(null); }
  };

  const toggleRetain = async (enabled: boolean) => {
    setBusy("bot");
    try {
      const next = await externalMemoryApi.setBot(bot.slug, { enabled, namespace, confirm: enabled });
      apply({ ...state, bot: next });
      toast(enabled ? `${bot.name} now stores completed turns externally` : `External retain off for ${bot.name}`);
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't change this Bot's external memory"); }
    finally { setBusy(null); }
  };

  const saveNamespace = async () => {
    setBusy("bot");
    try {
      const next = await externalMemoryApi.setBot(bot.slug, { enabled: state.bot?.enabled === true, namespace });
      apply({ ...state, bot: next });
      toast("Namespace saved");
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't save the namespace"); }
    finally { setBusy(null); }
  };

  const pickedTool = tools?.find((tool) => tool.name === draft.tool);
  const textArguments = pickedTool?.arguments ?? [{ name: draft.textArgument, type: "string", required: true }];

  return <section aria-label="External memory" className="memory-external mt-2 rounded-xl border border-line bg-card p-3">
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">External memory <span className="ml-1 rounded-full bg-pill-soft px-1.5 py-0.5 text-[10.5px] uppercase tracking-wide text-muted">Beta</span></div>
        <div className="text-[12px] text-muted">Off by default. When on, finished turns are copied to a memory service you run. Nothing is read from this Bot until you enable it below.</div>
      </div>
    </div>

    {error && <div role="alert" className="mt-3 rounded-lg border border-line p-2 text-[12.5px] text-danger">{error}</div>}

    <div role="radiogroup" aria-label="Memory provider" className="mt-3 flex flex-wrap items-center gap-1.5">
      {PROVIDERS.map((option) => <Pill key={option.value} role="radio" aria-checked={provider === option.value} variant={provider === option.value ? "primary" : "soft"} title={option.hint} disabled={Boolean(busy)} onClick={() => update({ provider: option.value })}>
        {option.label}
      </Pill>)}
    </div>

    {provider !== "none" && <div className="mt-3 space-y-2.5 border-t border-line pt-3">
      <label className="block text-[12px] text-muted">{provider === "mcp" ? "MCP server URL" : "Webhook URL"}
        <input aria-label={provider === "mcp" ? "MCP server URL" : "Webhook URL"} value={draft.endpoint} onChange={(event) => update({ endpoint: event.target.value })} placeholder={provider === "mcp" ? "http://127.0.0.1:8765/mcp" : "http://127.0.0.1:8765/remember"} inputMode="url" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full" />
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 text-[12px] text-muted">Token from the Vault
          <select aria-label="Vault login for the token" value={draft.credentialId ?? ""} onChange={(event) => update({ credentialId: event.target.value || null })} className="settings-select mt-1 w-full">
            <option value="">No token</option>
            {state.credentials.map((credential) => <option key={credential.id} value={credential.id}>{credential.title}</option>)}
          </select>
        </label>
        <label className="text-[12px] text-muted">Timeout (ms)
          <input aria-label="Timeout in milliseconds" type="number" min={500} max={30000} step={500} value={draft.timeoutMs} onChange={(event) => update({ timeoutMs: Number(event.target.value) || 5000 })} className="settings-input mt-1 w-28" />
        </label>
      </div>

      {provider === "mcp" && <div className="rounded-lg border border-line p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 text-[12px] text-muted">Pick the tool that saves text, and the argument that receives it.</div>
          <Pill variant="soft" onClick={() => void readTools()} disabled={Boolean(busy) || !draft.endpoint}><Plug size={13} aria-hidden="true" /> {busy === "tools" ? "Reading…" : "Read tools"}</Pill>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <label className="text-[12px] text-muted">Save tool
            {tools ? <select aria-label="Save tool" value={draft.tool} onChange={(event) => { const tool = tools.find((entry) => entry.name === event.target.value); update({ tool: event.target.value, textArgument: tool?.arguments.find((argument) => argument.required && (argument.type === "string" || argument.type === "object"))?.name ?? draft.textArgument }); }} className="settings-select mt-1 w-full">
              {!draft.tool && <option value="">Pick a tool</option>}
              {tools.map((tool) => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
            </select> : <input aria-label="Save tool" value={draft.tool} onChange={(event) => update({ tool: event.target.value })} placeholder="retain" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full font-mono text-[13px]" />}
          </label>
          <label className="text-[12px] text-muted">Text argument
            <select aria-label="Text argument" value={draft.textArgument} onChange={(event) => update({ textArgument: event.target.value })} className="settings-select mt-1 w-full">
              {!textArguments.some((argument) => argument.name === draft.textArgument) && <option value={draft.textArgument}>{draft.textArgument}</option>}
              {textArguments.map((argument) => <option key={argument.name} value={argument.name}>{argument.name}{argument.required ? " *" : ""}</option>)}
            </select>
          </label>
          <label className="text-[12px] text-muted sm:col-span-2">Namespace argument <span className="text-muted">(optional)</span>
            <input aria-label="Namespace argument" value={draft.namespaceArgument ?? ""} onChange={(event) => update({ namespaceArgument: event.target.value.trim() || null })} placeholder="collection" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full font-mono text-[13px]" />
            <span className="mt-1 block text-[11.5px] text-muted">The argument that receives this Bot's namespace. Leave empty when the server keeps namespaces itself.</span>
          </label>
        </div>
      </div>}

      <div className="flex flex-wrap items-center gap-2">
        <Pill variant="primary" onClick={() => void save()} disabled={Boolean(busy) || !dirty}>{busy === "save" ? "Saving…" : dirty ? "Save provider" : "Saved"}</Pill>
        <Pill variant="soft" onClick={() => void showPreview()} disabled={Boolean(busy) || dirty || !configured}>{busy === "preview" ? "Building…" : "Preview the outgoing call"}</Pill>
        {configured && <span className="inline-flex items-center gap-1 text-[11.5px] text-muted"><ArrowRight size={12} aria-hidden="true" /> {saved.provider === "mcp" ? `${saved.tool} · ${saved.textArgument}` : "POST body"}</span>}
      </div>
    </div>}

    {preview && <div className="mt-3 rounded-lg border border-line p-2.5">
      <div className="text-[12.5px]">This is exactly what leaves the machine</div>
      <dl className="mt-1.5 space-y-1 text-[11.5px]">
        <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">Request</dt><dd className="min-w-0 break-all font-mono">{preview.method} {preview.url}</dd></div>
        <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">Headers</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{Object.entries(preview.headers).map(([name, value]) => `${name}: ${value}`).join("\n")}</dd></div>
        {preview.tool && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">Tool</dt><dd className="min-w-0 break-all font-mono">{preview.tool}</dd></div>}
        {preview.arguments && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">Arguments</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{JSON.stringify(preview.arguments, null, 2)}</dd></div>}
        {preview.body !== undefined && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">Body</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{JSON.stringify(preview.body, null, 2)}</dd></div>}
      </dl>
      <p className="mt-2 text-[11.5px] text-muted">{preview.note}</p>
    </div>}

    {provider === "none" && state.bot?.enabled && <p className="mt-2 text-[11.5px] text-muted">Retain is paused for {bot.name} while the provider is off. Its namespace {state.bot.namespace} is kept.</p>}

    {provider !== "none" && <div className="mt-3 space-y-2 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13px]">Retain this Bot's completed turns</div>
          <div className="text-[12px] text-muted">{state.bot?.enabled ? `On · writes to ${namespace}` : previewReady ? "Show the call above, then turn this on." : "Show the exact outgoing call first."}</div>
        </div>
        <Switch label={`Retain completed turns for ${bot.name}`} checked={state.bot?.enabled === true} disabled={Boolean(busy) || (!state.bot?.enabled && !previewReady)} busy={busy === "bot"} onChange={(next) => void toggleRetain(next)} />
      </div>
      <label className="block text-[12px] text-muted">This Bot's namespace
        <div className="mt-1 flex gap-2">
          <input aria-label="Memory namespace" value={namespace} onChange={(event) => setNamespace(event.target.value)} placeholder={`bot:${bot.slug}`} autoCapitalize="off" spellCheck={false} className="settings-input min-w-0 flex-1 font-mono text-[13px]" />
          <Pill variant="soft" disabled={Boolean(busy) || namespace === (state.bot?.namespace ?? "")} onClick={() => void saveNamespace()}>Save</Pill>
        </div>
        <span className="mt-1 block text-[11.5px] text-muted">Every Bot keeps its own namespace, so two Bots never share one memory. {state.enabledBots.filter((entry) => entry.slug !== bot.slug).length > 0 ? "In use: " + state.enabledBots.filter((entry) => entry.slug !== bot.slug).map((entry) => entry.namespace).join(", ") : "No other Bot retains externally yet."}</span>
      </label>
    </div>}
  </section>;
}
