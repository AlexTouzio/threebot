import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOnce, entryChunk } from './support.mts';
import { fileURLToPath } from "node:url";
const src = fileURLToPath(new URL('../src/lib/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: 'virtual:package5' } }, plugins: [{ name: 'package5-data', resolveId: (id) => id === 'virtual:package5' ? '\0package5' : undefined, load: (id) => id === '\0package5' ? `export * from ${JSON.stringify(src + 'usageApi.ts')}; export * from ${JSON.stringify(src + 'skillsApi.ts')}; export * from ${JSON.stringify(src + 'librarySearch.ts')}; export * as transport from ${JSON.stringify(src + 't3.ts')};` : undefined }] });
const entry = entryChunk(bundle);
const { parseProviderUsage, peakUsage, resetsIn, parseSkills, parseFileSearch, isLibraryPage, searchLibrary, readBotSkills, requestSkillsSync, shareBotSkill, skillHarness, folderCompatibility, hasWorkspaceSnapshot, skillScopeGroup, transport } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);

test('quota windows preserve actual provider percent, reset and availability without inventing entitlements', () => {
  const rows = parseProviderUsage({ providers: [{ instanceId: 'codex', driver: 'codex', displayName: 'Codex', usageLimits: { checkedAt: '2026-10-31T00:00:00Z', windows: [{ id: 'weekly', label: 'Weekly', usedPercent: 53, resetsAt: '2026-11-04T00:00:00Z' }, { id: 'bad', label: 'Future', usedPercent: 900 }], resetCredits: { availableCount: 1 }, externalUsage: { url: 'javascript:unsafe' } } }, { instanceId: 'other', displayName: 'Other', usageLimits: { unavailable: { reason: 'unsupported' }, windows: [] } }] });
  const { id, name, driver, windows, checkedAt, unavailable, resetCredits, externalUrl } = rows[0];
  assert.deepEqual({ id, name, driver, checkedAt, unavailable, resetCredits, externalUrl },
    { id: 'codex', name: 'Codex', driver: 'codex', checkedAt: '2026-10-31T00:00:00Z', unavailable: false, resetCredits: 1, externalUrl: null });
  assert.deepEqual(windows.map(({ id, label, usedPercent, resetsAt }) => ({ id, label, usedPercent, resetsAt })),
    [{ id: 'weekly', label: 'Weekly', usedPercent: 53, resetsAt: '2026-11-04T00:00:00Z' }]);
  assert.equal(rows[1].unavailable, true); assert.deepEqual(rows[1].windows, []);
  assert.throws(() => parseProviderUsage({}));
});

test('skills select exact cwd snapshots and retain provider-qualified identity and invocation permissions', () => {
  const skill = (name, extra = {}) => ({ name, enabled: true, ...extra });
  const provider = { instanceId: 'codex', displayName: 'Codex', skills: [skill('global')], workspaceSnapshots: [{ cwd: '/lab', skills: [skill('local'), skill('agent-only', { userInvocable: false }), skill('off', { enabled: false })] }, { cwd: '/private', skills: [skill('wrong-workspace')] }] };
  assert.deepEqual(parseSkills({ providers: [provider] }, '/lab').map(({ key, invocable, enabled, cwd }) => ({ key, invocable, enabled, cwd })), [{ key: 'codex:local', invocable: true, enabled: true, cwd: '/lab' }, { key: 'codex:agent-only', invocable: false, enabled: true, cwd: '/lab' }, { key: 'codex:off', invocable: true, enabled: false, cwd: '/lab' }]);
  assert.equal(parseSkills({ providers: [provider] }, '/unknown')[0].name, 'global');
  assert.equal(parseSkills({ providers: [provider] }, null)[0].cwd, null);
});

test('a workspace snapshot is a fact about the Bot, and a scope is placed or honestly unknown', () => {
  const provider = { instanceId: 'codex', displayName: 'Codex', skills: [], workspaceSnapshots: [{ cwd: '/lab', skills: [] }] };
  assert.equal(hasWorkspaceSnapshot({ providers: [provider] }, '/lab'), true, 'an empty exact snapshot still counts');
  assert.equal(hasWorkspaceSnapshot({ providers: [provider] }, '/private'), false, 'another workspace is not this one');
  assert.equal(hasWorkspaceSnapshot({ providers: [provider] }, null), false, 'no workspace means no snapshot');
  assert.equal(hasWorkspaceSnapshot({ providers: [provider] }, '/lab', 'claudeAgent'), false, 'another provider does not answer for this one');
  assert.equal(hasWorkspaceSnapshot({ providers: [provider] }, '/lab', 'codex'), true);
  assert.equal(hasWorkspaceSnapshot({ providers: [{ instanceId: 'codex', skills: [] }] }, '/lab'), false);
  assert.throws(() => hasWorkspaceSnapshot({}, '/lab'), 'malformed provider data is an error, not an empty answer');
  for (const scope of ['workspace', 'Workspace', 'project-local', 'repo', 'repository']) assert.equal(skillScopeGroup(scope), 'workspace', scope);
  for (const scope of ['global', 'User', 'system', 'plugins', 'machine']) assert.equal(skillScopeGroup(scope), 'global', scope);
  for (const scope of ['provider', '', 'custom', 'favourites']) assert.equal(skillScopeGroup(scope), 'unknown', scope);
});

test('each harness owns its skill folders, and an unknown provider is never called incompatible', () => {
  const harness = (instanceId, driverKind = null) => skillHarness({ instanceId, driverKind });
  assert.deepEqual(harness('claudeAgent'), { id: 'claude', name: 'Claude' });
  assert.deepEqual(harness('claude', null), { id: 'claude', name: 'Claude' });
  assert.deepEqual(harness(undefined, 'codex'), { id: 'codex', name: 'Codex' });
  assert.deepEqual(harness('pi'), { id: 'pi', name: 'Pi' });
  assert.deepEqual(harness('Antigravity'), { id: 'antigravity', name: 'Antigravity' });
  assert.deepEqual(skillHarness({ instanceId: 'antigravity-personal' }, [{ instanceId: 'antigravity-personal', driver: 'antigravity' }]), { id: 'antigravity', name: 'Antigravity' });
  const unknown = harness('some-provider');
  assert.deepEqual(unknown, { id: 'unknown', name: 'This provider' });
  for (const folder of ['.agents/skills', '.claude/skills', '.codex/skills', '.pi/skills']) assert.equal(folderCompatibility(unknown, folder), 'unknown');
  const folders = ['claude', 'codex', 'pi', 'antigravity'].flatMap((id) => ['.agents/skills', '.claude/skills', '.codex/skills', '.pi/skills'].map((folder) => `${id} ${folder} ${folderCompatibility({ id, name: id }, folder)}`));
  assert.deepEqual(folders, [
    'claude .agents/skills mismatch', 'claude .claude/skills discovered', 'claude .codex/skills mismatch', 'claude .pi/skills mismatch',
    'codex .agents/skills discovered', 'codex .claude/skills mismatch', 'codex .codex/skills discovered', 'codex .pi/skills mismatch',
    'pi .agents/skills discovered', 'pi .claude/skills mismatch', 'pi .codex/skills mismatch', 'pi .pi/skills discovered',
    'antigravity .agents/skills discovered', 'antigravity .claude/skills unknown', 'antigravity .codex/skills unknown', 'antigravity .pi/skills unknown',
  ]);
  assert.deepEqual(skillHarness(null), { id: 'unknown', name: 'This provider' });
});

test("a Bot's workspace skills are read without caching, and an old gateway answers unsupported", async () => {
  const original = globalThis.fetch;
  const calls = [];
  const respond = (status, body) => { calls.push(status); return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }); };
  try {
    globalThis.fetch = (async (url, init) => {
      calls.push(String(url), init?.cache, init?.signal instanceof AbortSignal);
      return respond(200, { available: true, skills: [{ name: 'demo', title: 'Demo', description: 'Does it.', folder: '.pi/skills', path: '.pi/skills/demo/SKILL.md' }, { name: 'escape', folder: '/etc', path: 'x' }, { name: 'bad-folder', folder: '.other/skills', path: 'y' }], incomplete: true });
    });
    const controller = new AbortController();
    assert.deepEqual(await readBotSkills('alpha', controller.signal), { available: true, skills: [{ name: 'demo', title: 'Demo', description: 'Does it.', folder: '.pi/skills', path: '.pi/skills/demo/SKILL.md' }], incomplete: true, canonical: [], manifestError: false, shared: [], sharedIncomplete: false });
    assert.deepEqual(calls.slice(0, 3), ['/api/bots/alpha/skills', 'no-store', true]);
    globalThis.fetch = async () => respond(404, { error: 'not found' });
    assert.deepEqual(await readBotSkills('alpha'), { available: false, reason: 'unsupported', skills: [], incomplete: false, canonical: [], manifestError: false, shared: [], sharedIncomplete: false });
    globalThis.fetch = async () => respond(200, { available: false, reason: 'remote' });
    assert.deepEqual(await readBotSkills('alpha'), { available: false, reason: 'remote', skills: [], incomplete: false, canonical: [], manifestError: false, shared: [], sharedIncomplete: false });
    globalThis.fetch = async () => respond(500, { error: 'boom' });
    await assert.rejects(readBotSkills('alpha'), /Couldn't check this Bot's workspace/);
  } finally { globalThis.fetch = original; }
});

test('backend search retains owner thread, deduplicates content hits and rejects paths escaping the workspace', () => {
  const workspace = { workspaceRoot: '/lab', threadId: 'lab-thread' };
  const result = parseFileSearch({ truncated: true, matches: [{ path: 'unloaded/report.html', lineNumber: 1, lineContent: 'needle' }, { path: 'unloaded/report.html', lineNumber: 2, lineContent: 'needle again' }, { path: '../other/secret.txt', lineNumber: 1, lineContent: 'unsafe' }, { path: '/etc/passwd' }] }, workspace, true);
  assert.equal(result.truncated, true); assert.equal(result.entries.length, 1); assert.deepEqual(result.entries[0].resource, { _tag: 'workspace-file', threadId: 'lab-thread', path: 'unloaded/report.html' }); assert.equal(isLibraryPage(result.entries[0]), true);
  assert.throws(() => parseFileSearch({ entries: [] }, workspace, false), /unsupported/);
});


test('linked Library search runs on the owning machine and keeps results scoped', async (t) => {
  t.mock.method(transport.T3Client.prototype, 'connect', () => {});
  const local = t.mock.method(transport.t3, 'call', async () => assert.fail('unexpected local RPC'));
  const remote = t.mock.method(transport.environmentT3('peer'), 'call', async () => ({
    entries: [{ path: 'report.html', kind: 'file' }], truncated: false,
  }));
  const workspace = { workspaceRoot: '/remote/bot', threadId: 'environment:peer:remote-thread' };
  const result = await searchLibrary(workspace, 'report', false);
  assert.equal(local.mock.callCount(), 0);
  assert.equal(remote.mock.callCount(), 1);
  assert.deepEqual(remote.mock.calls[0].arguments, ['projects.searchEntries', { cwd: '/remote/bot', query: 'report', limit: 100, kind: 'file' }]);
  assert.equal(result.entries[0].resource.threadId, workspace.threadId);
});

test('usage hides disabled providers, reads resets the native way and finds the peak limit', () => {
  const limits = (usedPercent) => ({ windows: [{ id: 'weekly', label: 'Weekly', usedPercent, resetsAt: null }] });
  const rows = parseProviderUsage({ providers: [{ instanceId: 'a', displayName: 'A', enabled: true, usageLimits: limits(58) }, { instanceId: 'b', displayName: 'B', enabled: true, usageLimits: limits(96) }, { instanceId: 'c', displayName: 'C', enabled: false, usageLimits: limits(100) }] });
  assert.deepEqual(rows.map((row) => row.id), ['a', 'b']);
  assert.equal(peakUsage(rows), 96);
  assert.equal(peakUsage(parseProviderUsage({ providers: [{ instanceId: 'b', displayName: 'B', enabled: true, usageLimits: limits(99.9) }] })), 99);
  assert.equal(peakUsage([]), null);
  const now = Date.parse('2026-10-31T00:00:00Z'), at = (minutes) => new Date(now + minutes * 60000).toISOString();
  assert.equal(resetsIn(at(5760), now), 'Resets in 4 days');
  assert.equal(resetsIn(at(540), now), 'Resets in 9 hours');
  assert.equal(resetsIn(at(45), now), 'Resets in 45 minutes');
  assert.equal(resetsIn(at(1), now), 'Resets in 1 minute');
  assert.equal(resetsIn(at(-5), now), 'Resets soon');
});

test('canonical skills and the two write actions are parsed by the shape the gateway answers', async () => {
  const original = globalThis.fetch;
  const canonical = { slug: 'demo', title: 'Demo', description: 'Does it.', targets: [{ root: '.agents/skills', destination: '.agents/skills/demo/SKILL.md', status: 'modified' }, { root: '.claude/skills', destination: '.claude/skills/demo', status: 'not-a-status' }, { root: '/etc', destination: 'x', status: 'synced' }] };
  try {
    const calls = [];
    globalThis.fetch = async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), method: init.method, body: init.body });
      return new Response(JSON.stringify({
        available: true, skills: [], incomplete: false, manifestError: true,
        canonical: [canonical, { slug: '' }, 'nope'],
        summary: { written: 2, unchanged: 1, deleted: 0, conflicts: 1 },
        adopted: { slug: 'demo', sourceFolder: '.agents/skills', targets: canonical.targets },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const read = await readBotSkills('alpha');
    assert.deepEqual(read.canonical, [{ slug: 'demo', title: 'Demo', description: 'Does it.', targets: [{ root: '.agents/skills', destination: '.agents/skills/demo/SKILL.md', status: 'modified' }] }], 'one unknown status and one unknown folder are dropped');
    assert.equal(read.manifestError, true);

    const synced = await requestSkillsSync('alpha');
    assert.deepEqual(calls[1], { url: '/api/bots/alpha/skills/sync', method: 'POST', body: undefined });
    assert.deepEqual(synced.summary, { written: 2, unchanged: 1, deleted: 0, conflicts: 1 });

    const shared = await shareBotSkill('alpha', { sourceFolder: '.agents/skills', slug: 'demo' });
    assert.deepEqual(calls[2], { url: '/api/bots/alpha/skills/adopt', method: 'POST', body: JSON.stringify({ sourceFolder: '.agents/skills', slug: 'demo' }) });
    assert.deepEqual(shared.adopted, { slug: 'demo', sourceFolder: '.agents/skills', targets: [{ root: '.agents/skills', destination: '.agents/skills/demo/SKILL.md', status: 'modified' }] });

    globalThis.fetch = async () => new Response(JSON.stringify({ error: "This Bot already has its own skill named demo." }), { status: 409 });
    await assert.rejects(shareBotSkill('alpha', { sourceFolder: '.agents/skills', slug: 'demo' }), /already has its own skill/);
    globalThis.fetch = async () => new Response('not json', { status: 500 });
    await assert.rejects(requestSkillsSync('alpha'), /Couldn't update this Bot's skills/);
  } finally { globalThis.fetch = original; }
});
