// A checkout under a folder with a space (C:\Users\Some Name\...) must pass the tests (#362).
// `new URL(..., import.meta.url).pathname` percent-encodes the space (`Some%20Name`), which a bundler
// then can't find on disk; fileURLToPath gives the real path.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("a virtual entry resolves source files under a folder whose name has a space", async () => {
  const dir = await mkdtemp(join(tmpdir(), "threebot checkout with space-"));
  try {
    const src = fileURLToPath(new URL("./", pathToFileURL(join(dir, "src", "x"))));
    await writeFile(join(dir, "helper.ts"), "export const answer: number = 42;\n");
    // What the old code computed: a percent-encoded path that names no folder on disk.
    const encoded = new URL("./", pathToFileURL(join(dir, "helper.ts"))).pathname;
    assert.match(encoded, /%20/);
    assert.ok(src.includes(" "), "fileURLToPath keeps the space");

    const helper = fileURLToPath(pathToFileURL(join(dir, "helper.ts")));
    const bundle = await buildOnce({
      configFile: false,
      logLevel: "silent",
      build: { ssr: true, write: false, rollupOptions: { input: "virtual:spaced" } },
      plugins: [{
        name: "spaced",
        resolveId: (id) => (id === "virtual:spaced" ? "\0spaced" : undefined),
        load: (id) => (id === "\0spaced" ? `export { answer } from ${JSON.stringify(helper)};` : undefined),
      }],
    });
    const out = join(dir, "entry.mjs");
    await writeFile(out, entryChunk(bundle).code);
    const { answer } = await import(pathToFileURL(out).href);
    assert.equal(answer, 42);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no test turns its own location into a path with URL.pathname", async () => {
  const offenders: string[] = [];
  for (const folder of ["web/tests", "server", "scripts"]) {
    for (const name of await readdir(join(repo, folder))) {
      if (!/\.(test\.)?m?ts$/.test(name) || name === "checkout-paths.test.mts") continue; // this file names the pattern
      const text = await readFile(join(repo, folder, name), "utf8");
      // `new URL("…", import.meta.url).pathname`, the pattern that broke office-files and usage-panel.
      if (/import\.meta\.url\s*\)\s*\.pathname/.test(text)) offenders.push(`${folder}/${name}`);
    }
  }
  assert.deepEqual(offenders, [], "use fileURLToPath(new URL(..., import.meta.url)) instead");
});
