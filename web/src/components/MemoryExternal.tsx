import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Plug } from "lucide-react";
import { Pill, Spinner, Switch } from "./ui";
import { toast } from "../store";
import { useT } from "../i18n";
import { externalMemoryApi, type ExternalMemoryPreview, type ExternalMemorySettings, type ExternalMemoryState, type RetainTool } from "../lib/memory";

const PROVIDERS = [
  { value: "none", label: "bots.details.externalMemoryProviderNone", hint: "bots.details.externalMemoryProviderNoneHint" },
  { value: "http-webhook", label: "bots.details.externalMemoryProviderWebhook", hint: "bots.details.externalMemoryProviderWebhookHint" },
  { value: "mcp", label: "bots.details.externalMemoryProviderMcp", hint: "bots.details.externalMemoryProviderMcpHint" },
] as const;

/**
 * Details › Memory › External memory (Beta): the provider, the exact call it would make, and this
 * Bot's switch. Retain is off until both the provider is saved and this Bot is enabled after seeing
 * the call, so nothing leaves the machine by accident.
 */
export function ExternalMemoryCard({ bot }: { bot: { slug: string; name: string } }) {
  const t = useT();
  const [state, setState] = useState<ExternalMemoryState | null>(null);
  const [draft, setDraft] = useState<ExternalMemorySettings | null>(null);
  const [namespace, setNamespace] = useState("");
  const [preview, setPreview] = useState<ExternalMemoryPreview | null>(null);
  /** The identifier of the exact call that preview showed; a confirmation must quote it. */
  const [confirmation, setConfirmation] = useState<string | null>(null);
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
      setConfirmation(null);
      setTools(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryLoadFailed"));
    } finally { setBusy(null); }
  }, [apply, bot.slug, t]);

  useEffect(() => { setState(null); setDraft(null); setPreview(null); void load(); }, [load]);

  if (!state || !draft) {
    return <div className="mt-1 rounded-xl border border-line bg-card p-3 text-[12.5px] text-muted">
      {error ? <>{t("bots.details.externalMemoryLoadError", { error })} <button className="underline" onClick={() => void load()}>{t("common.retry")}</button></> : <span className="inline-flex items-center gap-2"><Spinner /> {t("bots.details.externalMemoryLoading")}</span>}
    </div>;
  }

  const saved = state.settings;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  // An unsaved namespace means the call on screen is not the one that would be confirmed.
  const namespaceDirty = Boolean(state.bot) && namespace !== state.bot!.namespace;
  const provider = draft.provider;
  const configured = saved.provider !== "none";
  // The toggle opens only after the exact call for the saved settings has been shown.
  const previewReady = Boolean(preview) && !dirty && !namespaceDirty;

  const update = (patch: Partial<ExternalMemorySettings>) => { setDraft({ ...draft, ...patch }); setPreview(null); setConfirmation(null); };

  const save = async () => {
    setBusy("save");
    try {
      const settings = await externalMemoryApi.save(draft);
      setPreview(null);
      setConfirmation(null);
      // Read the Bot back: the gateway pauses it when the destination changed, and the card must say so.
      apply({ ...(await externalMemoryApi.get(bot.slug)), settings });
      toast(settings.provider === "none" ? t("bots.details.externalMemoryOffSaved") : t("bots.details.externalMemorySettingsSaved"));
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemorySaveFailed")); }
    finally { setBusy(null); }
  };

  const showPreview = async () => {
    setBusy("preview");
    try {
      const shown = await externalMemoryApi.preview(bot.slug);
      setPreview(shown.preview);
      setConfirmation(shown.confirmation);
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryPreviewFailed")); }
    finally { setBusy(null); }
  };

  const readTools = async () => {
    setBusy("tools");
    try {
      const result = await externalMemoryApi.tools();
      setTools(result.tools);
      if (result.suggestion) update({ tool: result.suggestion.tool, textArgument: result.suggestion.textArgument });
      else if (result.tools.length) update({ tool: result.tools[0].name, textArgument: result.tools[0].arguments.find((argument) => argument.required)?.name ?? result.tools[0].arguments[0]?.name ?? "content" });
      toast(result.tools.length ? t("bots.details.externalMemoryToolsFound", { count: result.tools.length }) : t("bots.details.externalMemoryToolsEmpty"));
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryToolsFailed")); }
    finally { setBusy(null); }
  };

  const toggleRetain = async (enabled: boolean) => {
    setBusy("bot");
    try {
      const next = await externalMemoryApi.setBot(bot.slug, { enabled, namespace, confirm: enabled, ...(enabled && confirmation ? { confirmation } : {}) });
      apply({ ...state, bot: next });
      toast(enabled ? t("bots.details.externalMemoryEnabled", { bot: bot.name }) : t("bots.details.externalMemoryDisabled", { bot: bot.name }));
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryBotFailed")); }
    finally { setBusy(null); }
  };

  const confirmDestination = async () => {
    setBusy("bot");
    try {
      const next = await externalMemoryApi.setBot(bot.slug, { enabled: true, namespace, confirm: true, ...(confirmation ? { confirmation } : {}) });
      apply({ ...state, bot: next });
      toast(t("bots.details.externalMemoryDestinationConfirmed"));
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryBotFailed")); }
    finally { setBusy(null); }
  };

  const saveNamespace = async () => {
    setBusy("bot");
    try {
      // A save is never a confirmation: the Bot waits until the new call has been previewed.
      const next = await externalMemoryApi.setBot(bot.slug, { enabled: state.bot?.enabled === true, namespace, confirm: false });
      apply({ ...state, bot: next });
      // The preview names a namespace; a new one makes it describe a different destination.
      setPreview(null);
      setConfirmation(null);
      toast(t("bots.details.externalMemoryNamespaceSaved"));
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.details.externalMemoryNamespaceFailed")); }
    finally { setBusy(null); }
  };

  const pickedTool = tools?.find((tool) => tool.name === draft.tool);
  const textArguments = pickedTool?.arguments ?? [{ name: draft.textArgument, type: "string", required: true }];
  const otherNamespaces = state.enabledBots.filter((entry) => entry.slug !== bot.slug).map((entry) => entry.namespace);

  return <section aria-label={t("bots.details.externalMemoryTitle")} className="memory-external mt-2 rounded-xl border border-line bg-card p-3">
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{t("bots.details.externalMemoryTitle")} <span className="ml-1 rounded-full bg-pill-soft px-1.5 py-0.5 text-[10.5px] uppercase tracking-wide text-muted">{t("bots.details.externalMemoryBadge")}</span></div>
        <div className="text-[12px] text-muted">{t("bots.details.externalMemoryIntro")}</div>
        <div className="text-[12px] text-muted">{t("bots.details.externalMemoryMachineWide")}</div>
      </div>
    </div>

    {error && <div role="alert" className="mt-3 rounded-lg border border-line p-2 text-[12.5px] text-danger">{error}</div>}

    <div role="radiogroup" aria-label={t("bots.details.externalMemoryProvider")} className="mt-3 flex flex-wrap items-center gap-1.5">
      {PROVIDERS.map((option) => <Pill key={option.value} role="radio" aria-checked={provider === option.value} variant={provider === option.value ? "primary" : "soft"} title={t(option.hint)} disabled={Boolean(busy)} onClick={() => update({ provider: option.value })}>
        {t(option.label)}
      </Pill>)}
    </div>

    {provider !== "none" && <div className="mt-3 space-y-2.5 border-t border-line pt-3">
      <label className="block text-[12px] text-muted">{provider === "mcp" ? t("bots.details.externalMemoryMcpUrl") : t("bots.details.externalMemoryWebhookUrl")}
        <input aria-label={provider === "mcp" ? t("bots.details.externalMemoryMcpUrl") : t("bots.details.externalMemoryWebhookUrl")} value={draft.endpoint} onChange={(event) => update({ endpoint: event.target.value })} placeholder={provider === "mcp" ? "https://memory.example.com/mcp" : "http://127.0.0.1:8765/remember"} inputMode="url" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full" />
        <span className="mt-1 block text-[11.5px] text-muted">{t("bots.details.externalMemoryEndpointHint")}</span>
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 text-[12px] text-muted">{t("bots.details.externalMemoryCredential")}
          <select aria-label={t("bots.details.externalMemoryCredential")} value={draft.credentialId ?? ""} onChange={(event) => update({ credentialId: event.target.value || null })} className="settings-select mt-1 w-full">
            <option value="">{t("bots.details.externalMemoryCredentialNone")}</option>
            {state.credentials.map((credential) => <option key={credential.id} value={credential.id}>{credential.title}</option>)}
          </select>
        </label>
        <label className="text-[12px] text-muted">{t("bots.details.externalMemoryTimeout")}
          <input aria-label={t("bots.details.externalMemoryTimeout")} type="number" min={500} max={30000} step={500} value={draft.timeoutMs} onChange={(event) => update({ timeoutMs: Number(event.target.value) || 5000 })} className="settings-input mt-1 w-28" />
        </label>
      </div>
      <p className="text-[11.5px] text-muted">{t("bots.details.externalMemoryCredentialHint")}</p>

      {provider === "mcp" && <div className="rounded-lg border border-line p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 text-[12px] text-muted">{dirty ? t("bots.details.externalMemorySaveFirst") : t("bots.details.externalMemoryToolsHint")}</div>
          <Pill variant="soft" onClick={() => void readTools()} disabled={Boolean(busy) || dirty || !draft.endpoint}>{busy === "tools" ? t("bots.details.externalMemoryReading") : <><Plug size={13} aria-hidden="true" /> {t("bots.details.externalMemoryReadTools")}</>}</Pill>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <label className="text-[12px] text-muted">{t("bots.details.externalMemorySaveTool")}
            {tools ? <select aria-label={t("bots.details.externalMemorySaveTool")} value={draft.tool} onChange={(event) => { const tool = tools.find((entry) => entry.name === event.target.value); update({ tool: event.target.value, textArgument: tool?.arguments.find((argument) => argument.required && (argument.type === "string" || argument.type === "object"))?.name ?? draft.textArgument }); }} className="settings-select mt-1 w-full">
              {!draft.tool && <option value="">{t("bots.details.externalMemoryPickTool")}</option>}
              {tools.map((tool) => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
            </select> : <input aria-label={t("bots.details.externalMemorySaveTool")} value={draft.tool} onChange={(event) => update({ tool: event.target.value })} placeholder="retain" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full font-mono text-[13px]" />}
          </label>
          <label className="text-[12px] text-muted">{t("bots.details.externalMemoryTextArgument")}
            <select aria-label={t("bots.details.externalMemoryTextArgument")} value={draft.textArgument} onChange={(event) => update({ textArgument: event.target.value })} className="settings-select mt-1 w-full">
              {!textArguments.some((argument) => argument.name === draft.textArgument) && <option value={draft.textArgument}>{draft.textArgument}</option>}
              {textArguments.map((argument) => <option key={argument.name} value={argument.name}>{argument.name}{argument.required ? " *" : ""}</option>)}
            </select>
          </label>
          {state.carriesNamespace
            ? <p className="text-[11.5px] text-muted sm:col-span-2">{t("bots.details.externalMemoryNamespacePathHint")}</p>
            : <label className="text-[12px] text-muted sm:col-span-2">{t("bots.details.externalMemoryNamespaceArgument")}
              <input aria-label={t("bots.details.externalMemoryNamespaceArgument")} value={draft.namespaceArgument ?? ""} onChange={(event) => update({ namespaceArgument: event.target.value.trim() || null })} placeholder="collection" autoCapitalize="off" spellCheck={false} className="settings-input mt-1 w-full font-mono text-[13px]" />
              <span className="mt-1 block text-[11.5px] text-muted">{t("bots.details.externalMemoryNamespaceArgumentHint")}</span>
            </label>}
        </div>
      </div>}

      <div className="flex flex-wrap items-center gap-2">
        <Pill variant="primary" onClick={() => void save()} disabled={Boolean(busy) || !dirty}>{busy === "save" ? t("common.saving") : dirty ? t("bots.details.externalMemorySaveProvider") : t("common.saved")}</Pill>
        <Pill variant="soft" onClick={() => void showPreview()} disabled={Boolean(busy) || dirty || namespaceDirty || !configured}>{busy === "preview" ? t("bots.details.externalMemoryPreviewing") : t("bots.details.externalMemoryPreview")}</Pill>
        {configured && <span className="inline-flex items-center gap-1 text-[11.5px] text-muted"><ArrowRight size={12} aria-hidden="true" /> {saved.provider === "mcp" ? `${saved.tool} · ${saved.textArgument}` : t("bots.details.externalMemoryPostBody")}</span>}
      </div>
    </div>}

    {preview && <div className="mt-3 rounded-lg border border-line p-2.5">
      <div className="text-[12.5px]">{t("bots.details.externalMemoryPreviewTitle")}</div>
      <dl className="mt-1.5 space-y-1 text-[11.5px]">
        <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">{t("bots.details.externalMemoryRequest")}</dt><dd className="min-w-0 break-all font-mono">{preview.method} {preview.url}</dd></div>
        <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">{t("bots.details.externalMemoryHeaders")}</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{Object.entries(preview.headers).map(([name, value]) => `${name}: ${value}`).join("\n")}</dd></div>
        {preview.tool && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">{t("bots.details.externalMemoryTool")}</dt><dd className="min-w-0 break-all font-mono">{preview.tool}</dd></div>}
        {preview.arguments && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">{t("bots.details.externalMemoryArguments")}</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{JSON.stringify(preview.arguments, null, 2)}</dd></div>}
        {preview.body !== undefined && <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted">{t("bots.details.externalMemoryBody")}</dt><dd className="min-w-0 whitespace-pre-wrap break-all font-mono">{JSON.stringify(preview.body, null, 2)}</dd></div>}
      </dl>
      <p className="mt-2 text-[11.5px] text-muted">{preview.note}</p>
    </div>}

    {state.bot?.enabled && !state.bot.approved && <div role="alert" className="mt-3 rounded-lg border border-line p-2.5 text-[12px]">
      <div>{t("bots.details.externalMemoryDestinationChanged", { bot: bot.name })}</div>
      <Pill variant="primary" className="mt-2" disabled={Boolean(busy) || !previewReady || namespaceDirty} onClick={() => void confirmDestination()}>{t("bots.details.externalMemoryConfirmDestination")}</Pill>
    </div>}

    {provider === "none" && state.bot?.enabled && <p className="mt-2 text-[11.5px] text-muted">{t("bots.details.externalMemoryPaused", { bot: bot.name, namespace: state.bot.namespace })}</p>}

    {provider !== "none" && <div className="mt-3 space-y-2 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13px]">{t("bots.details.externalMemoryRetainTitle")}</div>
          <div className="text-[12px] text-muted">{state.bot?.enabled ? t("bots.details.externalMemoryRetainOn", { namespace }) : previewReady ? t("bots.details.externalMemoryRetainAfterPreview") : t("bots.details.externalMemoryRetainPreviewFirst")}</div>
        </div>
        <Switch label={t("bots.details.externalMemoryRetainTitle")} checked={state.bot?.enabled === true} disabled={Boolean(busy) || namespaceDirty || (!state.bot?.enabled && !previewReady)} busy={busy === "bot"} onChange={(next) => void toggleRetain(next)} />
      </div>
      <label className="block text-[12px] text-muted">{t("bots.details.externalMemoryNamespace")}
        <div className="mt-1 flex gap-2">
          <input aria-label={t("bots.details.externalMemoryNamespace")} value={namespace} onChange={(event) => { setNamespace(event.target.value); setPreview(null); setConfirmation(null); }} placeholder={`bot:${bot.slug}`} autoCapitalize="off" spellCheck={false} className="settings-input min-w-0 flex-1 font-mono text-[13px]" />
          <Pill variant="soft" disabled={Boolean(busy) || namespace === (state.bot?.namespace ?? "")} onClick={() => void saveNamespace()}>{t("common.save")}</Pill>
        </div>
        <span className="mt-1 block text-[11.5px] text-muted">{t("bots.details.externalMemoryNamespaceHint")} {otherNamespaces.length ? t("bots.details.externalMemoryNamespaceInUse", { namespaces: otherNamespaces.join(", ") }) : t("bots.details.externalMemoryNamespaceFree")}</span>
      </label>
    </div>}
  </section>;
}
