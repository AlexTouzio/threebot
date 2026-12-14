import { useApp } from "../store";

/** A team member is signed in: admin-only screens are hidden (the gateway refuses them anyway). */
export function useMember() {
  return useApp((s) => s.user?.role === "member");
}

/** Whether the signed-in person may change this Bot: admins always, members only their own. */
export function useCanManageBot(slug: string | null | undefined) {
  return useApp((s) => s.user?.role !== "member" || (!!slug && s.teamBots[slug]?.mine === true));
}

/** The same rule outside React (menus built in event handlers). */
export function canManageBotNow(slug: string) {
  const s = useApp.getState();
  return s.user?.role !== "member" || s.teamBots[slug]?.mine === true;
}
