// Settings → Team (admins): people, pending invites and new invite links.
// Settings → Account (members): change my password.
import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { Check, Copy, Ellipsis } from "lucide-react";
import { useFormat, useT } from "../../i18n";
import { copyText } from "../../lib/t3";
import {
  inviteLink, MIN_PASSWORD_LENGTH, passwordValid, TeamApiError, teamApi,
  type TeamOverview, type TeamPerson, type TeamRole,
} from "../../lib/team";
import { refreshTeamBots, toast, useApp } from "../../store";
import { Group, Row, Select } from "../SettingsParts";
import { Menu, Pill, Spinner, type MenuItem } from "../ui";

const fieldClass = "settings-input w-full min-w-0";

export function TeamPane() {
  const t = useT();
  const [data, setData] = useState<TeamOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      setData(await teamApi.overview());
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const changed = () => {
    void load();
    // Joining, roles and removals change who owns Bots and whether team mode is on.
    void refreshTeamBots();
  };

  if (failed) return (
    <Group>
      <Row title={t("team.load.error")}><Pill variant="soft" onClick={() => void load()}>{t("team.common.retry")}</Pill></Row>
    </Group>
  );
  if (!data) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const pending = data.invites.filter((invite) => !invite.usedAt && Date.parse(invite.expiresAt) > Date.now());
  return (
    <>
      <PeopleGroup people={data.users} onChanged={changed} />
      {pending.length > 0 && <InvitesGroup invites={pending} onChanged={changed} />}
      <InviteGroup canInvite={data.canInvite} onCreated={changed} />
    </>
  );
}

function PeopleGroup({ people, onChanged }: { people: TeamPerson[]; onChanged: () => void }) {
  const t = useT();
  const me = useApp((s) => s.user);
  return (
    <Group title={t("team.people.title")}>
      <Row title={t("team.people.ownerRow")} desc={me?.owner ? t("team.people.you") : undefined}>
        <span className="shrink-0 text-[12.5px] text-muted">{t("team.role.admin")}</span>
      </Row>
      {people.map((person) => <PersonRow key={person.id} person={person} self={person.id === me?.id} onChanged={onChanged} />)}
      {people.length === 0 && <div className="settings-row px-4 py-3.5 text-[13px] text-muted">{t("team.people.empty")}</div>}
    </Group>
  );
}

function PersonRow({ person, self, onChanged }: { person: TeamPerson; self: boolean; onChanged: () => void }) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [mode, setMode] = useState<"idle" | "reset" | "remove">("idle");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const disabled = Boolean(person.disabledAt);
  const act = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError("");
    try {
      await work();
      if (done) toast(done);
      setMode("idle");
      setPassword("");
      onChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("team.people.saveError", { name: person.name }));
    } finally { setBusy(false); }
  };
  const items: MenuItem[] = [
    person.role === "admin"
      ? { label: t("team.people.makeMember"), disabled: self, onSelect: () => void act(() => teamApi.updatePerson(person.id, { role: "member" })) }
      : { label: t("team.people.makeAdmin"), onSelect: () => void act(() => teamApi.updatePerson(person.id, { role: "admin" })) },
    disabled
      ? { label: t("team.people.enable"), onSelect: () => void act(() => teamApi.updatePerson(person.id, { disabled: false })) }
      : { label: t("team.people.disable"), disabled: self, onSelect: () => void act(() => teamApi.updatePerson(person.id, { disabled: true })) },
    { label: t("team.people.resetPassword"), onSelect: () => { setMode("reset"); setError(""); } },
    "divider",
    { label: t("team.people.remove"), danger: true, disabled: self, onSelect: () => { setMode("remove"); setError(""); } },
  ];
  return (
    <div className="settings-row border-b border-line px-4 py-3 last:border-0">
      <div className="flex items-center gap-3">
        <span className={clsx("grid size-8 shrink-0 place-items-center rounded-full bg-pill-soft text-[13px] font-medium", disabled && "opacity-50")} aria-hidden="true">
          {(person.name || person.username)[0]?.toUpperCase()}
        </span>
        <div className={clsx("min-w-0 flex-1", disabled && "opacity-60")}>
          <div className="truncate text-[13.5px]">{person.name}{self && <span className="text-muted"> · {t("team.people.you")}</span>}</div>
          <div className="truncate text-[12.5px] text-muted">
            @{person.username} · {person.role === "admin" ? t("team.role.admin") : t("team.role.member")}
            {disabled && <> · <span className="text-attention">{t("team.people.disabled")}</span></>}
          </div>
        </div>
        {busy && <Spinner size={14} />}
        <button type="button" disabled={busy} aria-label={t("team.people.actionsAria", { name: person.name })} aria-haspopup="menu"
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 200, y: r.bottom + 4 }); }}
          className="grid size-9 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
          <Ellipsis size={16} />
        </button>
      </div>
      {mode === "reset" && (
        <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(e) => {
          e.preventDefault();
          if (!passwordValid(password)) return setError(t("team.error.passwordShort", { min: MIN_PASSWORD_LENGTH }));
          void act(() => teamApi.resetPassword(person.id, password), t("team.people.resetDone", { name: person.name }));
        }}>
          <input type="password" autoComplete="new-password" aria-label={t("team.people.resetTitle", { name: person.name })}
            placeholder={t("team.people.resetTitle", { name: person.name })} value={password} onChange={(e) => setPassword(e.target.value)}
            className={clsx(fieldClass, "flex-1 basis-48")} />
          <Pill type="submit" variant="soft" disabled={busy || !password}>{t("common.save")}</Pill>
          <Pill variant="ghost" disabled={busy} onClick={() => { setMode("idle"); setPassword(""); setError(""); }}>{t("common.cancel")}</Pill>
        </form>
      )}
      {mode === "remove" && (
        <div className="mt-3 rounded-xl bg-hover/60 px-3 py-2.5">
          <div className="text-[13.5px] font-medium">{t("team.people.removeTitle", { name: person.name })}</div>
          <div className="mt-0.5 text-[12.5px] text-muted">{t("team.people.removeDesc")}</div>
          <div className="mt-2.5 flex justify-end gap-2">
            <Pill variant="ghost" disabled={busy} onClick={() => setMode("idle")}>{t("common.cancel")}</Pill>
            <Pill variant="danger" disabled={busy} onClick={() => void act(() => teamApi.removePerson(person.id))}>{t("team.people.remove")}</Pill>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[12.5px] text-danger">{error}</p>}
      {menu && <Menu {...menu} items={items} onClose={() => setMenu(null)} />}
    </div>
  );
}

function InvitesGroup({ invites, onChanged }: { invites: TeamOverview["invites"]; onChanged: () => void }) {
  const t = useT();
  const { formatDate } = useFormat();
  const [busy, setBusy] = useState<string | null>(null);
  const revoke = async (id: string) => {
    setBusy(id);
    try { await teamApi.revokeInvite(id); onChanged(); }
    catch (err) { toast(err instanceof Error ? err.message : t("team.error.generic")); }
    finally { setBusy(null); }
  };
  return (
    <Group title={t("team.invites.title")}>
      {invites.map((invite) => (
        <Row key={invite.id} title={invite.name || t("team.invites.unnamed")}
          desc={`${invite.role === "admin" ? t("team.role.admin") : t("team.role.member")} · ${t("team.invites.expires", { date: formatDate(invite.expiresAt, { month: "short", day: "numeric" }) })}`}>
          <Pill variant="soft" disabled={busy === invite.id} onClick={() => void revoke(invite.id)}>{t("team.invites.revoke")}</Pill>
        </Row>
      ))}
    </Group>
  );
}

function InviteGroup({ canInvite, onCreated }: { canInvite: boolean; onCreated: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [role, setRole] = useState<TeamRole>("member");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [blocked, setBlocked] = useState(!canInvite);
  useEffect(() => setBlocked(!canInvite), [canInvite]);

  if (blocked) return (
    <Group title={t("team.invite.title")}>
      <Row title={t("team.invite.needsPassword")}>
        <Pill variant="soft" onClick={() => useApp.setState({ settingsPane: "access" })}>{t("team.invite.openAccess")}</Pill>
      </Row>
    </Group>
  );

  const create = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await teamApi.invite(role, name);
      setLink(inviteLink(result.path, location.origin));
      setCopied(false);
      onCreated();
    } catch (err) {
      if (err instanceof TeamApiError && err.code === "owner_login_needed") setBlocked(true);
      else setError(err instanceof Error ? err.message : t("team.error.generic"));
    } finally { setBusy(false); }
  };
  const copy = () => {
    if (!link) return;
    copyText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2_000); }, () => toast(t("team.error.generic")));
  };

  return (
    <Group title={t("team.invite.title")}>
      {link ? (
        <div className="settings-row px-4 py-3.5">
          <label className="text-[13.5px]" htmlFor="team-invite-link">{t("team.invite.linkLabel")}</label>
          <div className="mt-2 flex items-center gap-2">
            <input id="team-invite-link" readOnly value={link} onFocus={(e) => e.currentTarget.select()} className={clsx(fieldClass, "flex-1 font-mono text-[12px]")} />
            <Pill variant="soft" onClick={copy} aria-live="polite">{copied ? <><Check size={13} />{t("team.invite.copied")}</> : <><Copy size={13} />{t("team.invite.copy")}</>}</Pill>
          </div>
          <p className="mt-2 text-[12.5px] text-muted">{t("team.invite.note")}</p>
          <Pill variant="ghost" className="mt-2 -ms-3" onClick={() => { setLink(null); setName(""); setRole("member"); }}>{t("team.invite.another")}</Pill>
        </div>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <Row title={t("team.invite.name")}>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} aria-label={t("team.invite.name")} className="settings-input w-44 max-w-[45vw]" />
          </Row>
          <Row title={t("team.invite.role")} desc={role === "admin" ? t("team.role.adminDesc") : t("team.role.memberDesc")}>
            <Select<TeamRole> label={t("team.invite.role")} value={role} onChange={setRole}
              options={[["member", t("team.role.member")], ["admin", t("team.role.admin")]]} />
          </Row>
          <div className="settings-row flex items-center justify-end gap-3 px-4 py-3">
            {error && <p role="alert" className="min-w-0 flex-1 text-[12.5px] text-danger">{error}</p>}
            <Pill type="submit" disabled={busy}>{busy ? t("team.invite.creating") : t("team.invite.create")}</Pill>
          </div>
        </form>
      )}
    </Group>
  );
}

/** A member changes their own password. The owner's is the app password, in Remote access. */
export function MyPasswordGroup() {
  const t = useT();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    if (!passwordValid(next)) return setError(t("team.error.passwordShort", { min: MIN_PASSWORD_LENGTH }));
    setBusy(true);
    setError("");
    try {
      await teamApi.changeMyPassword(current, next);
      setCurrent("");
      setNext("");
      toast(t("team.password.done"));
    } catch (err) {
      setError(err instanceof TeamApiError && err.code === "password_wrong" ? t("team.password.wrong") : err instanceof Error ? err.message : t("team.error.generic"));
    } finally { setBusy(false); }
  };
  return (
    <Group title={t("team.password.title")}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Row title={t("team.password.current")}>
          <input type="password" autoComplete="current-password" aria-label={t("team.password.current")} value={current} onChange={(e) => setCurrent(e.target.value)} className="settings-input w-44 max-w-[45vw]" />
        </Row>
        <Row title={t("team.password.new")} desc={t("team.join.passwordHint", { min: MIN_PASSWORD_LENGTH })}>
          <input type="password" autoComplete="new-password" aria-label={t("team.password.new")} value={next} onChange={(e) => setNext(e.target.value)} className="settings-input w-44 max-w-[45vw]" />
        </Row>
        <div className="settings-row flex items-center justify-end gap-3 px-4 py-3">
          {error && <p role="alert" className="min-w-0 flex-1 text-[12.5px] text-danger">{error}</p>}
          <Pill type="submit" variant="soft" disabled={busy || !current || !next}>{busy ? t("team.password.saving") : t("team.password.save")}</Pill>
        </div>
      </form>
    </Group>
  );
}
