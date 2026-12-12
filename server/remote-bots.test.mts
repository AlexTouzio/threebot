import assert from "node:assert/strict";
import { test } from "node:test";
import type { Machine } from "./machines.mts";
import {
  adoptRemoteProject, createRemoteBotOnEnvironment, hostMachine, listRemoteAdoptableProjects, remoteHosts, takenProjects, threadChoices,
  type RemotePool,
} from "./remote-bots.mts";

const machine = (environmentId: string, over: Partial<Machine> = {}): Machine => ({
  environmentId, label: environmentId.toUpperCase(), local: false, status: "online", lastSeenAt: null, t3Version: "0.2.0",
  threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null, ...over,
});
const MACHINES: Machine[] = [
  machine("env-local", { local: true, route: "local", label: "This Mac" }),
  machine("env-nas", { label: "NAS" }),
  machine("env-air", { label: "Air", laptop: true }),
  machine("env-asleep", { status: "asleep" }),
  machine("env-linked", { route: "linked" }),
];

type Shell = { projects?: any[]; threads?: any[] } | "throw";
/** A pool of fake machines, each answering its own shell snapshot and recording every call. */
function fakePool(shells: Record<string, Shell>, { http }: { http?: Record<string, any> } = {}) {
  const calls: Array<{ environmentId: string | null | undefined; tag: string; payload: any }> = [];
  const pool: RemotePool = {
    adapter: environmentId => ({ getShellSnapshot: async () => {
      calls.push({ environmentId, tag: "orchestration.subscribeShell", payload: {} });
      const shell = shells[environmentId];
      if (!shell || shell === "throw") throw new Error("unreachable");
      return shell;
    } }),
    call: async <T,>(environmentId: string | null | undefined, tag: string, payload: object = {}) => {
      calls.push({ environmentId, tag, payload });
      const shell = shells[environmentId ?? "local"];
      if (tag === "orchestration.getThreadProjection") {
        const thread = shell && shell !== "throw" ? shell.threads?.find((t) => t.id === (payload as any).threadId) : null;
        if (!thread) throw new Error("ProjectionStoreThreadNotFoundError");
        return { thread } as T;
      }
      if (tag === "projects.mutate" || tag === "orchestration.launchThread") return {} as T;
      throw new Error(`unexpected ${tag}`);
    },
    ...(http ? {
      http: async <T,>(environmentId: string | null | undefined, route: string) => {
        calls.push({ environmentId, tag: `http ${route}`, payload: null });
        if (!(environmentId! in http)) throw new Error("HTTP 503");
        return http[environmentId!] as T;
      },
    } : {}),
  };
  return { pool, calls };
}

test("remoteHosts and hostMachine accept only online, directly paired machines", () => {
  assert.deepEqual(remoteHosts(MACHINES).map((m) => m.environmentId), ["env-nas", "env-air"]);
  assert.equal(hostMachine(MACHINES, "env-nas").label, "NAS");
  assert.throws(() => hostMachine(MACHINES, "env-local"), (e: any) => e.status === 404);
  assert.throws(() => hostMachine(MACHINES, "env-unknown"), (e: any) => e.status === 404);
  assert.throws(() => hostMachine(MACHINES, "env-asleep"), /isn't online/);
  assert.throws(() => hostMachine(MACHINES, "env-linked"), /Pair .* directly/);
  assert.throws(() => hostMachine(MACHINES, "../x y"), (e: any) => e.status === 400);
});

test("takenProjects covers each Bot's active project and every placement", () => {
  const taken = takenProjects([
    { projectId: "p-local", environmentId: "local" },
    { projectId: "p-nas", environmentId: "env-nas", activeEnvironmentId: "env-nas", placements: { "env-air": { environmentId: "env-air", projectId: "p-air" } } },
  ], "env-local");
  assert.deepEqual(taken, [
    { environmentId: "env-local", projectId: "p-local" },
    { environmentId: "env-nas", projectId: "p-nas" },
    { environmentId: "env-air", projectId: "p-air" },
  ]);
});

test("threadChoices keeps top-level live threads in the project's folder, newest first", () => {
  const choices = threadChoices([
    { id: "t-old", projectId: "p", title: "Old", updatedAt: "2026-01-01" },
    { id: "t-new", projectId: "p", title: "", latestUserMessageAt: "2026-05-01" },
    { id: "t-child", projectId: "p", lineage: { parentThreadId: "t-old" } },
    { id: "t-side", projectId: "p", lineage: { sideChat: true } },
    { id: "t-archived", projectId: "p", archivedAt: "2026-02-01" },
    { id: "t-worktree", projectId: "p", worktreePath: "/w/other" },
    { id: "t-root", projectId: "p", worktreePath: "/w/proj/", updatedAt: "2026-03-01" },
    { id: "t-elsewhere", projectId: "q" },
  ], "p", "/w/proj");
  assert.deepEqual(choices.map((t) => t.id), ["t-new", "t-root", "t-old"]);
  assert.equal(choices[0].title, "Untitled thread");
});

test("listRemoteAdoptableProjects queries every online direct machine and tags projects with it", async () => {
  const errors: string[] = [];
  const { pool, calls } = fakePool({
    "env-nas": {
      projects: [
        { id: "p1", title: "Media", workspaceRoot: "/srv/media" },
        { id: "p2", workspaceRoot: "/srv/notes/", archivedAt: "2026-01-01" },
        { id: "p3", title: "Gone", workspaceRoot: "/srv/gone", deletedAt: "2026-01-01" },
        { id: "p-taken", title: "Taken", workspaceRoot: "/srv/taken" },
        { id: "", workspaceRoot: "/srv/bad" },
      ],
      threads: [{ id: "t1", projectId: "p1", title: "Encode", updatedAt: "2026-04-01" }],
    },
    "env-air": "throw",
  }, { http: { "env-air": { projects: [{ id: "a1", title: "Site", workspaceRoot: "/Users/me/site" }] } } });
  const projects = await listRemoteAdoptableProjects({
    machines: MACHINES, pool, existingAdopted: [{ environmentId: "env-nas", projectId: "p-taken" }, { environmentId: "env-air", projectId: "p1" }],
    onError: (m) => errors.push(m.environmentId),
  });
  assert.deepEqual(projects, [
    { id: "p1", title: "Media", workspaceRoot: "/srv/media", environmentId: "env-nas", machineLabel: "NAS", archived: false, exists: true, git: false, threads: [{ id: "t1", title: "Encode", updatedAt: "2026-04-01" }] },
    { id: "p2", title: "notes", workspaceRoot: "/srv/notes/", environmentId: "env-nas", machineLabel: "NAS", archived: true, exists: true, git: false, threads: [] },
    // No shell snapshot there: /api/projects, without threads.
    { id: "a1", title: "Site", workspaceRoot: "/Users/me/site", environmentId: "env-air", machineLabel: "Air", archived: false, exists: true, git: false },
  ]);
  assert.deepEqual(errors, []);
  const asked = new Set(calls.map((c) => c.environmentId));
  for (const skipped of ["env-local", "env-asleep", "env-linked", "local"]) assert.equal(asked.has(skipped), false, `${skipped} isn't asked`);
});

test("one machine that doesn't answer only drops its own projects", async () => {
  const errors: string[] = [];
  const { pool } = fakePool({ "env-nas": { projects: [{ id: "p1", workspaceRoot: "/srv/a" }] }, "env-air": "throw" });
  const projects = await listRemoteAdoptableProjects({ machines: MACHINES, pool, existingAdopted: [], onError: (m) => errors.push(m.environmentId) });
  assert.deepEqual(projects.map((p) => p.id), ["p1"]);
  assert.deepEqual(errors, ["env-air"]);
});

test("createRemoteBotOnEnvironment creates the project and launches the main thread on that machine", async () => {
  const { pool, calls } = fakePool({ "env-nas": { projects: [] } });
  const model = { instanceId: "codex", model: "gpt-6" };
  const result = await createRemoteBotOnEnvironment({
    pool, targetEnvironmentId: "env-nas", bot: { name: " Archivist " }, modelSelection: model, runtimeMode: "full-access",
    workspaceRoot: "/srv/bots/archivist", machines: MACHINES, ids: { projectId: "proj-1", threadId: "thread-1" },
  });
  assert.deepEqual(result, { projectId: "proj-1", mainThreadId: "thread-1", createdProject: true });
  const create = calls.find((c) => c.tag === "projects.mutate")!;
  assert.equal(create.environmentId, "env-nas");
  assert.deepEqual({ ...create.payload, commandId: "x" }, { type: "project.create", commandId: "x", projectId: "proj-1", title: "Archivist", workspaceRoot: "/srv/bots/archivist", createWorkspaceRootIfMissing: true, defaultModelSelection: model });
  const launch = calls.find((c) => c.tag === "orchestration.launchThread")!;
  assert.equal(launch.environmentId, "env-nas");
  assert.deepEqual({ ...launch.payload, commandId: "x" }, { commandId: "x", threadId: "thread-1", projectId: "proj-1", title: "Archivist", modelSelection: model, runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: { type: "root" } });
});

test("createRemoteBotOnEnvironment reuses a project already at that folder", async () => {
  const { pool, calls } = fakePool({ "env-nas": { projects: [{ id: "existing", workspaceRoot: "/srv/bots/archivist/" }] } });
  const result = await createRemoteBotOnEnvironment({ pool, targetEnvironmentId: "env-nas", bot: { name: "Archivist" }, workspaceRoot: "/srv/bots/archivist" });
  assert.equal(result.projectId, "existing");
  assert.equal(result.createdProject, false);
  assert.equal(calls.some((c) => c.tag === "projects.mutate"), false);
  assert.equal(calls.find((c) => c.tag === "orchestration.launchThread")!.payload.projectId, "existing");
});

test("createRemoteBotOnEnvironment refuses bad targets before calling T3", async () => {
  const { pool, calls } = fakePool({});
  await assert.rejects(createRemoteBotOnEnvironment({ pool, targetEnvironmentId: "local", bot: { name: "A" }, workspaceRoot: "/a" }), (e: any) => e.status === 400);
  await assert.rejects(createRemoteBotOnEnvironment({ pool, targetEnvironmentId: "env-asleep", bot: { name: "A" }, workspaceRoot: "/a", machines: MACHINES }), /online/);
  await assert.rejects(createRemoteBotOnEnvironment({ pool, targetEnvironmentId: "env-nas", bot: { name: "A" }, workspaceRoot: "relative/a" }), /absolute/);
  await assert.rejects(createRemoteBotOnEnvironment({ pool, targetEnvironmentId: "env-nas", bot: { name: "  " }, workspaceRoot: "/a" }), /Name/);
  assert.equal(calls.length, 0);
});

test("adoptRemoteProject keeps an existing thread and registers a pinned Bot on that machine", async () => {
  const { pool, calls } = fakePool({ "env-nas": { projects: [{ id: "p1", title: "Media", workspaceRoot: "/srv/media" }], threads: [{ id: "t1", projectId: "p1" }] } });
  const registered: any[] = [];
  const result = await adoptRemoteProject({
    pool, environmentId: "env-nas", projectId: "p1", threadId: "t1", machines: MACHINES,
    register: async (adoption) => { registered.push(adoption); return { slug: "media" }; },
  });
  assert.deepEqual(result, { slug: "media" });
  assert.equal(registered.length, 1);
  const adoption = registered[0];
  assert.equal(adoption.mainThreadId, "t1");
  assert.equal(adoption.launched, false);
  assert.equal(adoption.machineLabel, "NAS");
  assert.deepEqual(adoption.project, { id: "p1", title: "Media", workspaceRoot: "/srv/media" });
  assert.equal(adoption.patch.environmentId, "env-nas");
  assert.equal(adoption.patch.activeEnvironmentId, "env-nas");
  assert.equal(adoption.patch.homeEnvironmentId, "env-nas");
  assert.equal(adoption.patch.policy, "pinned");
  assert.equal(adoption.patch.projectId, "p1");
  assert.equal(adoption.patch.mainThreadId, "t1");
  assert.equal(adoption.patch.placements["env-nas"].role, "active");
  assert.equal(adoption.patch.name, "Media");
  assert.equal(calls.some((c) => c.tag === "orchestration.launchThread"), false);
});

test("adoptRemoteProject launches a main thread when none is kept", async () => {
  const { pool, calls } = fakePool({ "env-nas": { projects: [{ id: "p1", title: "Media", workspaceRoot: "/srv/media", defaultModelSelection: { model: "m" } }], threads: [] } });
  const adoption = await adoptRemoteProject({ pool, environmentId: "env-nas", projectId: "p1", name: "Librarian" }) as any;
  assert.equal(adoption.launched, true);
  const launch = calls.find((c) => c.tag === "orchestration.launchThread")!;
  assert.equal(launch.environmentId, "env-nas");
  assert.equal(launch.payload.threadId, adoption.mainThreadId);
  assert.equal(launch.payload.title, "Librarian");
  assert.deepEqual(launch.payload.modelSelection, { model: "m" });
  assert.equal(adoption.patch.name, "Librarian");
});

test("adoptRemoteProject validates the project, the thread and that it isn't a Bot already", async () => {
  const shells = { "env-nas": { projects: [{ id: "p1", workspaceRoot: "/srv/media" }, { id: "p2", workspaceRoot: "/srv/other" }], threads: [{ id: "t-other", projectId: "p2" }, { id: "t-wt", projectId: "p1", worktreePath: "/srv/media-wt" }] } };
  const { pool } = fakePool(shells);
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "env-nas", projectId: "missing" }), (e: any) => e.status === 404);
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "env-nas", projectId: "p1", threadId: "t-other" }), (e: any) => e.status === 400 && /isn't in this project/.test(e.message));
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "env-nas", projectId: "p1", threadId: "t-wt" }), /separate worktree/);
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "env-nas", projectId: "p1", existingAdopted: [{ environmentId: "env-nas", projectId: "p1" }] }), /already a Bot/);
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "local", projectId: "p1" }), (e: any) => e.status === 400);
  await assert.rejects(adoptRemoteProject({ pool, environmentId: "env-asleep", projectId: "p1", machines: MACHINES }), /online/);
});

test("adoptRemoteProject finds a thread by projection when the machine has no shell snapshot", async () => {
  const shells: Record<string, Shell> = { "env-air": "throw" };
  const { pool } = fakePool(shells, { http: { "env-air": { projects: [{ id: "a1", workspaceRoot: "/site" }] } } });
  // The projection call reads the same fake shell; give it a thread there.
  const withThread: RemotePool = {
    ...pool,
    call: async <T,>(environmentId: string | null | undefined, tag: string, payload: object = {}) => tag === "orchestration.getThreadProjection"
      ? ({ thread: { projectId: "a1" } } as T)
      : pool.call<T>(environmentId, tag, payload),
  };
  const adoption = await adoptRemoteProject({ pool: withThread, environmentId: "env-air", projectId: "a1", threadId: "t9" }) as any;
  assert.equal(adoption.mainThreadId, "t9");
  assert.equal(adoption.launched, false);
});
