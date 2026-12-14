// Team mode on a Bot: the small badge in the sidebar and "Who can see this Bot" in its details.
import { useState, type ReactNode } from "react";
import clsx from "clsx";
import { Check, Lock, Users } from "lucide-react";
import { useT } from "../i18n";
import { botBadge, canShareBot, type BotVisibility } from "../lib/team";
import { setBotVisibility, toast, useApp } from "../store";

/** A lock on a private Bot, and the owner's name on someone else's. Nothing outside team mode. */
export function BotTeamBadge({ slug, compact = false, className }: { slug: string; compact?: boolean; className?: string }) {
  const t = useT();
  const team = useApp((s) => s.team);
  const access = useApp((s) => s.teamBots[slug]);
  const badge = botBadge(team, access);
  if (!badge) return null;
  const owner = badge.owner ? t("team.bot.ownedBy", { name: badge.owner }) : null;
  const label = [badge.private ? t("team.bot.privateBadge") : null, owner].filter(Boolean).join(" · ");
  return (
    <span className={clsx("bot-team-badge inline-flex min-w-0 shrink items-center gap-1 text-[11.5px] leading-4 text-muted", className)} title={label}>
      {badge.private && <Lock size={11} className="shrink-0" aria-hidden="true" />}
      {!compact && owner && <span className="min-w-0 truncate">{badge.owner}</span>}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** "Who can see this Bot": shared with the team or private to its owner. Owners and admins only. */
export function BotVisibilitySection({ slug }: { slug: string }) {
  const t = useT();
  const team = useApp((s) => s.team);
  const user = useApp((s) => s.user);
  const access = useApp((s) => s.teamBots[slug]);
  const [busy, setBusy] = useState(false);
  if (!access || !canShareBot(team, user, access)) return null;
  const ownerName = access.mine ? null : access.ownerName;
  const choose = async (visibility: BotVisibility) => {
    if (busy || visibility === access.visibility) return;
    setBusy(true);
    try { await setBotVisibility(slug, visibility); }
    catch (error) { toast(error instanceof Error && error.message ? error.message : t("team.bot.saveError")); }
    finally { setBusy(false); }
  };
  const options: { value: BotVisibility; icon: ReactNode; title: string; desc: string }[] = [
    { value: "shared", icon: <Users size={16} />, title: t("team.bot.shared"), desc: t("team.bot.sharedDesc") },
    {
      value: "private", icon: <Lock size={16} />,
      title: ownerName ? t("team.bot.privateOther", { name: ownerName }) : t("team.bot.private"),
      desc: ownerName ? t("team.bot.privateDescOther", { name: ownerName }) : t("team.bot.privateDescMine"),
    },
  ];
  return (
    <div className="details-visibility mb-5">
      <div className="mb-1.5 px-1 text-[12.5px] text-muted" id={`visibility-${slug}`}>{t("team.bot.visibilityTitle")}</div>
      <div role="radiogroup" aria-labelledby={`visibility-${slug}`} aria-busy={busy || undefined} className="overflow-hidden rounded-2xl bg-card">
        {options.map((option) => {
          const selected = access.visibility === option.value;
          return (
            <button key={option.value} type="button" role="radio" aria-checked={selected} disabled={busy} onClick={() => void choose(option.value)}
              className="flex min-h-12 w-full items-center gap-3 border-b border-line px-3.5 py-2.5 text-left last:border-0 enabled:hover:bg-hover">
              <span className="shrink-0 text-muted">{option.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13.5px]">{option.title}</span>
                <span className="block text-[12px] text-muted">{option.desc}</span>
              </span>
              <span className={clsx("grid size-5 shrink-0 place-items-center rounded-full border", selected ? "border-accent bg-accent text-app" : "border-line-strong")}>
                {selected && <Check size={12} aria-hidden="true" />}
              </span>
            </button>
          );
        })}
      </div>
      {access.ownerName && !access.mine && <p className="mt-1.5 px-1 text-[12px] text-muted">{t("team.bot.ownedBy", { name: access.ownerName })}</p>}
    </div>
  );
}

/** For someone else's shared Bot (a member sees it but can't change it): who made it. */
export function BotOwnerLine({ slug }: { slug: string }) {
  const t = useT();
  const line = useApp((s) => {
    const access = s.teamBots[slug];
    return s.team && access && !access.mine && !canShareBot(s.team, s.user, access) ? t("team.bot.ownedBy", { name: access.ownerName }) : null;
  });
  return line ? <p className="details-owner mb-5 px-1 text-[12.5px] text-muted">{line}</p> : null;
}
