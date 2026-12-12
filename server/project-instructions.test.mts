import assert from "node:assert/strict";
import { test } from "node:test";
import { MANAGED_END, MANAGED_START } from "./bot-template.mts";
import { budgetProjectInstructions, CODEX_PROJECT_DOC_MAX_BYTES, projectInstructionWarning } from "./project-instructions.mts";

const shared = "- Shared fact: café";
const first = "- Bot fact: 明日";
const last = `- Last Bot fact: ${"🦫".repeat(60)}`;
const document = (rules: string, memory = `${shared}\n\n### This Bot (memory/MEMORY.md)\n${first}\n${last}`) =>
  `Before managed block\r\n${MANAGED_START}\nCore policy.\n<memory>\n### Shared by all Bots\n${memory}\n</memory>\n${MANAGED_END}\r\n\r\n${rules}\r\n`;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

test("the complete UTF-8 document fits exactly at Codex's limit, not one byte over", () => {
  const rules = "Never publish.";
  const exact = document(rules + "x".repeat(CODEX_PROJECT_DOC_MAX_BYTES - bytes(document(rules))));
  assert.equal(bytes(exact), 32_768);
  assert.equal(budgetProjectInstructions(exact), exact);

  const oversized = exact.replace(rules, `${rules}é`);
  assert.ok(oversized.length < CODEX_PROJECT_DOC_MAX_BYTES);
  const fitted = budgetProjectInstructions(oversized);
  assert.ok(bytes(fitted) <= CODEX_PROJECT_DOC_MAX_BYTES);
  assert.ok(fitted.endsWith(oversized.slice(oversized.indexOf(MANAGED_END))));
  assert.doesNotMatch(fitted, /�/u);
});

test("shortening keeps whole lines, dropping the Bot snapshot's tail before shared memory", () => {
  const rules = "Keep secrets private.";
  const original = document(rules);
  const firstPass = budgetProjectInstructions(original, bytes(original) - bytes(last) + 100);
  assert.ok(firstPass.includes(shared));
  assert.ok(firstPass.includes(first));
  assert.ok(!firstPass.includes(last));
  assert.match(firstPass, /Snapshot shortened[^\n]*\n<\/memory>/u);
  assert.equal(budgetProjectInstructions(firstPass, bytes(firstPass)), firstPass);

  const sharedOnly = budgetProjectInstructions(original, bytes(firstPass) - bytes(first) - 1);
  assert.ok(sharedOnly.includes(shared));
  assert.ok(!sharedOnly.includes(first));
  assert.ok(!sharedOnly.includes("### This Bot"));
  assert.equal(sharedOnly, budgetProjectInstructions(original, bytes(firstPass) - bytes(first) - 1));
});

test("unavoidable overflow keeps all custom and core instructions and reports only sizes", () => {
  const rules = `${"無".repeat(11_000)}\nDo not change billing settings.`;
  const original = document(rules);
  const fitted = budgetProjectInstructions(original);
  assert.equal(fitted, original.replace(/<memory>[\s\S]*?<\/memory>/u, ""));
  assert.deepEqual(projectInstructionWarning("AGENTS.override.md", bytes(fitted)), {
    file: "AGENTS.override.md", bytes: bytes(fitted), limitBytes: 32_768,
  });
  assert.equal(projectInstructionWarning("AGENTS.md", 32_768), null);
});

test("a memory-shaped block outside the managed section is never edited", () => {
  const original = `${MANAGED_START}\nCore policy.\n${MANAGED_END}\n<memory>\n### Shared by all Bots\n${"x".repeat(33_000)}\n</memory>\n`;
  assert.equal(budgetProjectInstructions(original), original);
});
