#!/usr/bin/env node
// Stage the same gateway, frontend and offline documentation for both release formats.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

// Installed dependencies, local configuration and tests stay out of both packages.
export function isReleaseExcluded(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.includes("node_modules")) return true;
  const base = segments.at(-1) ?? "";
  if (/\.test\.m?[jt]s$/.test(base)) return true;
  if (base === ".t3-token" || base === ".npmrc") return true;
  if (/\.env$/.test(base)) return true;
  return /^\.env\./.test(base) && base !== ".env.example";
}

// Only regular, top-level Markdown files belong to the local docs registry.
export function canonicalDocFiles(docsDir: string): string[] {
  if (!existsSync(docsDir)) return [];
  return readdirSync(docsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name).sort();
}

export function stageAppSources(root: string, stage: string): void {
  for (const dir of ["server", "shared", "web/dist"]) {
    cpSync(path.join(root, dir), path.join(stage, dir), {
      recursive: true,
      filter: (src) => !isReleaseExcluded(path.relative(root, src)),
    });
  }
  const docsDir = path.join(root, "docs");
  const docs = canonicalDocFiles(docsDir);
  // Without the guides an installed runtime answers /api/docs and threebot_docs with nothing.
  if (docs.length === 0) throw new Error(`No offline guides (docs/*.md) found in ${docsDir}.`);
  mkdirSync(path.join(stage, "docs"), { recursive: true });
  for (const name of docs) cpSync(path.join(docsDir, name), path.join(stage, "docs", name));
}

type LockEntry = { dev?: boolean; optional?: boolean; devOptional?: boolean };

// Allow optional platform packages to be absent. Reject copied development dependencies and stray top-level packages.
export function productionTreeProblems(serverDir: string): string[] {
  const lockFile = path.join(serverDir, "package-lock.json");
  if (!existsSync(lockFile)) return [`${lockFile} is missing.`];
  const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { packages?: Record<string, LockEntry> };
  if (!lock.packages) return [`${lockFile} has no "packages" (lockfileVersion 2 or later is required).`];
  const problems: string[] = [];
  const known = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key.startsWith("node_modules/")) continue;
    known.add(key);
    const present = existsSync(path.join(serverDir, key));
    if (entry.dev && present) problems.push(`development-only ${key} is installed`);
    if (!entry.dev && !entry.optional && !entry.devOptional && !present) problems.push(`production ${key} is missing`);
  }
  const modules = path.join(serverDir, "node_modules");
  if (existsSync(modules)) {
    for (const name of readdirSync(modules)) {
      if (name.startsWith(".")) continue;
      const names = name.startsWith("@") ? readdirSync(path.join(modules, name)).map((sub) => `${name}/${sub}`) : [name];
      for (const pkg of names) if (!known.has(`node_modules/${pkg}`)) problems.push(`node_modules/${pkg} is not in the lockfile`);
    }
  }
  return problems;
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  const [command, target] = process.argv.slice(2);
  if (command === "stage" && target) {
    stageAppSources(repoRoot, path.resolve(target));
  } else if (command === "verify" && target) {
    const problems = productionTreeProblems(path.resolve(target));
    if (problems.length) throw new Error(problems.join("\n"));
  } else {
    throw new Error("Usage: node scripts/release-files.mts stage <app-dir> | verify <server-dir>");
  }
}
