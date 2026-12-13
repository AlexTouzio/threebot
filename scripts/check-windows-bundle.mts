#!/usr/bin/env node
// Acceptance check for a staged Windows bundle (Threebot-<version>-win64), including nightly builds.
//   node scripts/check-windows-bundle.mts <path-to-Threebot-X-win64>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalDocFiles, productionTreeProblems } from "./release-files.mts";
import { createAssetManifest } from "./verify-assets.mts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const isFile = (file: string) => existsSync(file) && lstatSync(file).isFile();
const bundleDir = process.argv[2] ? path.resolve(process.argv[2]) : "";
const match = /^Threebot-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-win64$/.exec(path.basename(bundleDir));
if (!match || !existsSync(bundleDir) || !lstatSync(bundleDir).isDirectory()) {
  console.error("Usage: node scripts/check-windows-bundle.mts <existing Threebot-<version>-win64 dir>");
  process.exit(2);
}

const [, version] = match;
const appDir = path.join(bundleDir, "app");
const serverDir = path.join(appDir, "server");
const failures: string[] = [];
const counts = { docs: 0, deps: 0, assets: 0 };
async function check(name: string, fn: () => unknown) {
  try { await fn(); }
  catch (err) { failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`); }
}

await check("version/cli", () => {
  for (const rel of ["Threebot.exe", "runtime/node.exe", "app/server/cli.mjs", "app/server/gateway.mjs"]) assert.ok(isFile(path.join(bundleDir, rel)), `missing ${rel}`);
  assert.equal(readFileSync(path.join(appDir, "VERSION"), "utf8").trim(), version, "app/VERSION mismatch");
  assert.equal(readJson(path.join(appDir, "package.json")).version, version, "app/package.json mismatch");
  assert.equal(readJson(path.join(serverDir, "package.json")).version, version, "app/server/package.json mismatch");
  const cliVersion = execFileSync(path.join(bundleDir, "runtime", "node.exe"), [path.join(serverDir, "cli.mjs"), "version"], {
    encoding: "utf8", env: { ...process.env, THREEBOT_HOME: path.join(bundleDir, ".check-no-home") }, timeout: 30_000,
  }).trim();
  assert.equal(cliVersion, version, `packaged CLI printed "${cliVersion}", expected "${version}"`);
});

await check("frontend", async () => {
  const webDist = path.join(appDir, "web", "dist");
  const { files } = await createAssetManifest(webDist);
  const html = readFileSync(path.join(webDist, "index.html"), "utf8");
  const marker = /<meta name="threebot-shell" content="[0-9a-f]{64}">/.exec(html)?.[0];
  const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"?]+)"/g)].map((m) => m[1]);
  const byPath = new Set(files.map((f) => f.path));
  assert.ok(marker && refs.some((u) => u.endsWith(".js")), "web/dist/index.html missing shell marker or JS entry");
  for (const u of refs) assert.ok(byPath.has(u), `web/dist missing referenced asset ${u}`);
  const sw = readFileSync(path.join(webDist, "sw.js"), "utf8");
  assert.ok(sw.includes(JSON.stringify(marker)) && sw.includes(files.find((f) => f.path === "/index.html")!.sha256), "web/dist/sw.js out of sync with index.html");
  assert.ok(isFile(path.join(webDist, "manifest.webmanifest")) && readJson(path.join(webDist, "manifest.webmanifest")));
  const llms = path.join(webDist, "welcome", "llms.txt");
  if (!version.includes("-") && version === readJson(path.join(repoRoot, "package.json")).version) {
    assert.ok(isFile(llms) && readFileSync(llms, "utf8").includes(`**Latest version:** ${version}`), `web/dist/welcome/llms.txt mismatch for ${version}`);
  }
  counts.assets = files.length;
});

await check("docs", async () => {
  const registryUrl = pathToFileURL(path.join(serverDir, "docs-registry.mts"));
  const mod: typeof import("../server/docs-registry.mts") = await import(registryUrl.href);
  const expected = canonicalDocFiles(path.join(repoRoot, "docs")).map((f) => f.slice(0, -3).toLowerCase()).sort();
  assert.ok(expected.length > 0, "repository docs/*.md list is empty");
  const registry = mod.createDocsRegistry();
  assert.equal(path.resolve(registry.docsDir), path.resolve(appDir, "docs"), "packaged docs registry default dir mismatch");
  const actual = (await registry.list()).map((d) => d.slug).sort();
  assert.ok(actual.length > 0, "packaged docs registry returned no docs");
  assert.deepEqual(actual, expected, "packaged docs differ from repository top-level docs/*.md");
  for (const slug of expected) assert.ok((await registry.read(slug))?.content.trim(), `offline read failed for "${slug}"`);
  counts.docs = actual.length;
});

await check("prod-deps", async () => {
  const modulesReal = realpathSync.native(path.join(serverDir, "node_modules"));
  const pkgPath = path.join(serverDir, "package.json");
  const deps = Object.keys((readJson(pkgPath).dependencies ?? {}) as Record<string, string>);
  assert.ok(deps.includes("sharp") && deps.includes("open-bot-avatar-legacy"), "missing sharp or open-bot-avatar-legacy");
  const req = createRequire(pkgPath);
  for (const dep of deps) {
    const rel = path.relative(modulesReal, realpathSync.native(req.resolve(dep)));
    assert.ok(!path.isAbsolute(rel) && !rel.startsWith(`..${path.sep}`), `${dep} resolved outside bundled node_modules`);
  }
  const sharp = req("sharp");
  const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer();
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), "bundled sharp failed to produce a valid PNG");
  const legacy = req("open-bot-avatar-legacy");
  assert.ok(typeof legacy.renderAvatarSvg === "function" && typeof legacy.validateAvatar === "function", "open-bot-avatar-legacy invalid");
  counts.deps = deps.length;
});

failures.push(...productionTreeProblems(serverDir));
if (failures.length) {
  console.error(`Windows bundle check FAILED (${bundleDir}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`OK ${path.basename(bundleDir)} (${counts.docs} docs, ${counts.deps} prod deps, ${counts.assets} web assets)`);
