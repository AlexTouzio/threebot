// The screens before the app: the password sign-in (owner or team member) and the team invite page.
import { useEffect, useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Avatar } from "./Avatar";
import { Pill, Spinner } from "./ui";
import { api } from "../lib/api";
import { forgetDeviceCopy } from "../store";
import { useT } from "../i18n";
import {
  cleanUsername, joinTokenFromSearch, MIN_PASSWORD_LENGTH, passwordValid, TeamApiError, teamApi, usernameValid,
  withoutJoinParam, type InviteCheck,
} from "../lib/team";

const LAST_USERNAME = "threebot.lastUsername";
const inputClass = "h-10 w-full rounded-full border border-line bg-transparent px-4 text-[14px] outline-none focus:border-line-strong";

function readLastUsername() {
  try { return localStorage.getItem(LAST_USERNAME) ?? ""; } catch { return ""; }
}
function rememberUsername(username: string) {
  try {
    if (username) localStorage.setItem(LAST_USERNAME, username);
    else localStorage.removeItem(LAST_USERNAME);
  } catch { /* storage may be unavailable */ }
}

/** Sign in with the app password (the owner) or, in a team, a username and password. */
export function Login() {
  const t = useT();
  const [lastUsername] = useState(readLastUsername);
  const [asMember, setAsMember] = useState(Boolean(lastUsername));
  const [username, setUsername] = useState(lastUsername);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid h-full place-items-center overflow-y-auto bg-app px-5 py-8">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const name = asMember ? cleanUsername(username) : "";
          setBusy(true);
          setError("");
          try {
            await api.login(password, name || undefined);
            rememberUsername(name);
            location.reload();
          } catch (err) {
            setBusy(false);
            const status = (err as { status?: number }).status;
            // Too many attempts says how long to wait; anything else is a wrong password.
            setError(status === 429 && err instanceof Error ? err.message : name ? t("team.login.wrongCredentials") : t("team.login.wrongPassword"));
          }
        }}
        className="flex w-full max-w-[300px] flex-col items-center"
      >
        <Avatar shape="t3" color="violet" size={64} state="happy" />
        <h1 className="mt-5 text-[22px] font-medium">Threebot</h1>
        <p className="mt-1 text-[13.5px] text-muted">{t("team.login.tagline")}</p>
        {asMember && (
          <input type="text" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            aria-label={t("team.login.username")} value={username} onChange={(e) => setUsername(e.target.value)}
            placeholder={t("team.login.username")} className={`mt-6 ${inputClass}`} />
        )}
        <input type="password" name="password" autoComplete="current-password" aria-label={t("team.login.password")} value={password}
          onChange={(e) => setPassword(e.target.value)} placeholder={t("team.login.password")} className={`${asMember ? "mt-2" : "mt-6"} ${inputClass}`} />
        {error && <div role="alert" className="mt-2 text-center text-[12.5px] text-danger">{error}</div>}
        <Pill type="submit" disabled={busy || !password || (asMember && !username.trim())} className="mt-3 h-10 w-full text-[14px]">
          {busy ? <Spinner size={14} /> : t("team.login.submit")}
        </Pill>
        <button type="button" onClick={() => { setAsMember((v) => !v); setError(""); }} className="mt-4 min-h-9 text-[13px] text-muted underline underline-offset-2 hover:text-fg">
          {asMember ? t("team.login.asOwner") : t("team.login.asMember")}
        </button>
      </form>
    </div>
  );
}

/** A username suggested from someone's name, until they type their own. */
export function suggestUsername(name: string) {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()
    .replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "").replace(/^[._-]+/, "").slice(0, 32);
}

type JoinState = { kind: "checking" } | { kind: "invalid" } | { kind: "error" } | { kind: "ready"; invite: InviteCheck };

/** `/?join=<token>`: check the invite, then make the account and sign in. */
export function JoinTeam() {
  const t = useT();
  const [token] = useState(() => joinTokenFromSearch(location.search) ?? "");
  const [state, setState] = useState<JoinState>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [usernameEdited, setUsernameEdited] = useState(false);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<{ field: "name" | "username" | "password" | "form"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setState({ kind: "checking" });
    teamApi.checkInvite(token).then(
      (invite) => {
        if (!live) return;
        if (!invite) return setState({ kind: "invalid" });
        setState({ kind: "ready", invite });
        if (invite.name) { setName((current) => current || invite.name!); setUsername((current) => current || suggestUsername(invite.name!)); }
      },
      () => { if (live) setState({ kind: "error" }); },
    );
    return () => { live = false; };
  }, [token, attempt]);

  const signInHref = withoutJoinParam(location.href);
  const shell = (children: ReactNode) => (
    <div className="grid h-full place-items-center overflow-y-auto bg-app px-5 py-8">
      <div className="flex w-full max-w-[340px] flex-col items-center text-center">
        <Avatar shape="t3" color="violet" size={64} state="happy" />
        {children}
      </div>
    </div>
  );

  if (state.kind === "checking") {
    return shell(<p role="status" className="mt-5 flex items-center gap-2 text-[14px] text-muted"><Spinner size={16} />{t("team.join.checking")}</p>);
  }
  if (state.kind === "invalid" || state.kind === "error") {
    return shell(<>
      <h1 className="mt-5 text-[22px] font-medium">{state.kind === "invalid" ? t("team.join.invalidTitle") : t("team.join.title")}</h1>
      <p role="alert" className="mt-2 text-[13.5px] text-muted">{state.kind === "invalid" ? t("team.join.invalidDesc") : t("team.join.checkError")}</p>
      {state.kind === "error" && <Pill className="mt-5 h-10 w-full text-[14px]" onClick={() => setAttempt((n) => n + 1)}>{t("team.common.retry")}</Pill>}
      <a href={signInHref} className="mt-4 text-[13.5px] text-muted underline underline-offset-2">{t("team.join.signInInstead")}</a>
    </>);
  }

  const invite = state.invite;
  const submit = async () => {
    if (busy) return;
    const handle = cleanUsername(username);
    if (!name.trim()) return setError({ field: "name", text: t("team.error.nameMissing") });
    if (!usernameValid(handle)) return setError({ field: "username", text: t("team.error.usernameInvalid") });
    if (!passwordValid(password)) return setError({ field: "password", text: t("team.error.passwordShort", { min: MIN_PASSWORD_LENGTH }) });
    setBusy(true);
    setError(null);
    try {
      await teamApi.join({ token, username: handle, name: name.trim(), password });
      rememberUsername(handle);
      // Whatever this device kept belonged to whoever signed in here before.
      await forgetDeviceCopy();
      history.replaceState(null, "", signInHref);
      location.reload();
    } catch (err) {
      setBusy(false);
      const code = err instanceof TeamApiError ? err.code : null;
      if (code === "invite_invalid") return setState({ kind: "invalid" });
      if (code === "username_taken") return setError({ field: "username", text: t("team.error.usernameTaken") });
      if (code === "username_invalid") return setError({ field: "username", text: t("team.error.usernameInvalid") });
      if (code === "password_invalid") return setError({ field: "password", text: err instanceof Error ? err.message : t("team.error.passwordShort", { min: MIN_PASSWORD_LENGTH }) });
      setError({ field: "form", text: err instanceof TeamApiError && err.status === 429 ? err.message : t("team.error.generic") });
    }
  };
  const fieldError = (field: "name" | "username" | "password") => error?.field === field
    ? <p id={`join-${field}-error`} role="alert" className="mt-1 px-4 text-start text-[12.5px] text-danger">{error.text}</p>
    : null;

  return shell(<>
    <h1 className="mt-5 text-[22px] font-medium">{t("team.join.title")}</h1>
    <p className="mt-2 text-[13.5px] text-muted">{invite.role === "admin" ? t("team.join.subtitleAdmin") : t("team.join.subtitle")}</p>
    <form className="mt-6 flex w-full flex-col text-start" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
      <label className="px-4 text-[12.5px] text-muted" htmlFor="join-name">{t("team.join.name")}</label>
      <input id="join-name" name="name" autoComplete="name" value={name} placeholder={t("team.join.namePlaceholder")}
        aria-invalid={error?.field === "name" || undefined} aria-describedby={error?.field === "name" ? "join-name-error" : undefined}
        onChange={(e) => {
          setName(e.target.value);
          if (!usernameEdited) setUsername(suggestUsername(e.target.value));
        }} className={`mt-1 ${inputClass}`} />
      {fieldError("name")}
      <label className="mt-3 px-4 text-[12.5px] text-muted" htmlFor="join-username">{t("team.join.username")}</label>
      <input id="join-username" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={username}
        aria-invalid={error?.field === "username" || undefined} aria-describedby={error?.field === "username" ? "join-username-error" : "join-username-hint"}
        onChange={(e) => { setUsername(e.target.value); setUsernameEdited(true); }} className={`mt-1 ${inputClass}`} />
      {fieldError("username") ?? <p id="join-username-hint" className="mt-1 px-4 text-[12px] text-faint">{t("team.join.usernameHint")}</p>}
      <label className="mt-3 px-4 text-[12.5px] text-muted" htmlFor="join-password">{t("team.join.password")}</label>
      <span className="relative mt-1 block">
        <input id="join-password" name="new-password" type={showPassword ? "text" : "password"} autoComplete="new-password" value={password}
          aria-invalid={error?.field === "password" || undefined} aria-describedby={error?.field === "password" ? "join-password-error" : "join-password-hint"}
          onChange={(e) => setPassword(e.target.value)} className={`${inputClass} pe-11`} />
        <button type="button" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? t("team.common.hidePassword") : t("team.common.showPassword")}
          className="absolute end-1 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
          {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
      </span>
      {fieldError("password") ?? <p id="join-password-hint" className="mt-1 px-4 text-[12px] text-faint">{t("team.join.passwordHint", { min: MIN_PASSWORD_LENGTH })}</p>}
      {error?.field === "form" && <p role="alert" className="mt-3 text-center text-[12.5px] text-danger">{error.text}</p>}
      <Pill type="submit" disabled={busy} className="mt-5 h-10 w-full text-[14px]">{busy ? t("team.join.joining") : t("team.join.submit")}</Pill>
    </form>
    <a href={signInHref} className="mt-4 text-[13px] text-muted underline underline-offset-2">{t("team.join.signInInstead")}</a>
  </>);
}
