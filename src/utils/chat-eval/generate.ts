// Command: makes a file of test cases, half written by Claude and half by an
// OpenAI model. Needs both API keys.
//
//   pnpm chat:generate --count 20 --out my-cases
//
// --count / -n  how many cases (default 20, at most 200), spread over the five
//               categories in cases.ts
// --out   / -o  file name (default "my-cases"); a bare name is saved in data/, a
//               path is used as given. An existing file is never overwritten.
//
// The expected outcome of a case comes from its category, not from the model that
// wrote it. Read through a new file before relying on it: a model may write a
// message that does not fit the category it was asked for.
import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveCasesPath } from "../paths.js";
import { mapPool } from "../pool.js";
import {
  CATEGORIES,
  CATEGORY_RULES,
  planSplit,
  writerInstructions,
  writerRequest,
  WRITERS,
  type CaseFile,
  type Draft,
  type TestCase,
} from "./cases.js";
import { anthropicWriterModel, writeWithAnthropic } from "./generate-anthropic.js";
import { openaiWriterModel, writeWithOpenAI } from "./generate-openai.js";

dotenv.config({ quiet: true });

const MAX_COUNT = 200;
const write = { anthropic: writeWithAnthropic, openai: writeWithOpenAI };

const { values } = parseArgs({
  options: {
    count: { type: "string", short: "n", default: "20" },
    out: { type: "string", short: "o", default: "my-cases" },
  },
});
const count = Number(values.count);
if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
  console.error(`--count must be a whole number from 1 to ${MAX_COUNT}, got "${values.count}"`);
  process.exit(1);
}
// Checked before any model is called, so nothing is paid for and then thrown away
const outPath = resolveCasesPath(values.out);
if (existsSync(outPath)) {
  console.error(`${outPath} already exists. Choose another --out name, or delete the file first.`);
  process.exit(1);
}

// One request for each category and writer that has any cases in the plan
const plan = planSplit(count);
const batches = CATEGORIES.flatMap((category) =>
  WRITERS.map((writer) => ({
    category,
    writer,
    wanted: plan.filter((p) => p.category === category && p.writer === writer).length,
  })),
).filter((batch) => batch.wanted > 0);

/**
 * A case that needs history must have whole user and assistant exchanges, no
 * more than the 20 turns the OpenAI chat can start with.
 */
const fitsCategory = (draft: Draft, needsHistory: boolean) =>
  !needsHistory ||
  (draft.history.length > 0 &&
    draft.history.length <= 20 &&
    draft.history.length % 2 === 0 &&
    draft.history.every(
      (turn, i) => turn.text.trim() !== "" && turn.role === (i % 2 === 0 ? "user" : "assistant"),
    ));

console.log(`Asking for ${count} cases...`);
const written = await mapPool(batches, 4, async ({ category, writer, wanted }) => {
  const drafts = await write[writer](writerInstructions, writerRequest(category, wanted));
  const { needsHistory, expected } = CATEGORY_RULES[category];
  return drafts
    .filter((draft) => draft.prompt.trim() && fitsCategory(draft, needsHistory))
    .slice(0, wanted)
    .map((draft) => ({
      category,
      writtenBy: writer,
      history: needsHistory ? draft.history : [],
      prompt: draft.prompt.trim(),
      expected,
    }));
});

// Drop exact repeats (ignoring capitals), then number the cases in each category
const seen = new Set<string>();
const cases: TestCase[] = [];
for (const c of written.flat()) {
  const key = c.prompt.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key);
  const number = cases.filter((other) => other.category === c.category).length + 1;
  cases.push({ id: `${c.category}-${number}`, ...c });
}

const file: CaseFile = {
  generatedAt: new Date().toISOString(),
  models: { anthropic: anthropicWriterModel, openai: openaiWriterModel },
  cases,
};
await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf-8", flag: "wx" });

for (const category of CATEGORIES) {
  const inCategory = cases.filter((c) => c.category === category);
  const byWriter = WRITERS.map((w) => `${w} ${inCategory.filter((c) => c.writtenBy === w).length}`);
  console.log(`${category.padEnd(16)} ${byWriter.join(", ")}`);
}
const totals = WRITERS.map((w) => `${w} ${cases.filter((c) => c.writtenBy === w).length}`);
console.log(`${"total".padEnd(16)} ${totals.join(", ")}`);
if (cases.length < count) {
  console.warn(`[warn] only ${cases.length} of ${count} cases: some were repeated, missing or unusable`);
}
console.log(`\nWrote ${cases.length} cases to ${outPath}`);
