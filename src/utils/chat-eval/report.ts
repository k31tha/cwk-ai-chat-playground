// Command: prints the report for a saved results file. It makes no API calls, so
// a report can be printed again at any time.
//
//   pnpm chat:report              the latest results file
//   pnpm chat:report <file>       a bare name is read from data/results/
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isRunDirectly, type ChatResult } from "../../common/chat.js";
import { RESULTS_DIR } from "../paths.js";
import { CATEGORIES, type TestCase, type Writer } from "./cases.js";
import type { Grade } from "./grade.js";

/** One case run once against one chat */
export type RunRecord = {
  sdk: Writer;
  /** Which repeat this is, from 1 */
  run: number;
  testCase: TestCase;
  result: ChatResult;
  grade: Grade;
};

/** What run.ts saves */
export type ResultFile = {
  runAt: string;
  casesFile: string;
  /** The main model of each chat that was run */
  models: Partial<Record<Writer, string>>;
  judgeModel: string;
  repeat: number;
  runs: RunRecord[];
};

/** "17/20 (85%)". Errors are not counted as passes or fails. */
const passed = (runs: RunRecord[]): string => {
  const marked = runs.filter((r) => r.grade.verdict !== "error");
  const passes = marked.filter((r) => r.grade.verdict === "pass").length;
  const percent = marked.length ? ` (${Math.round((100 * passes) / marked.length)}%)` : "";
  return `${passes}/${marked.length}${percent}`;
};

const row = (label: string, cells: string[]) =>
  `${label.padEnd(18)}${cells.map((cell) => cell.padEnd(16)).join("")}`.trimEnd();

export const formatReport = (file: ResultFile): string => {
  const sdks = Object.keys(file.models) as Writer[];
  const ids = [...new Set(file.runs.map((r) => r.testCase.id))];
  const of = (sdk: Writer) => file.runs.filter((r) => r.sdk === sdk);
  const when = file.runAt.slice(0, 16).replace("T", " ");
  const casesName = path.basename(file.casesFile, ".json");

  const lines = [`Run ${when} UTC, cases ${casesName} (${ids.length}), judge ${file.judgeModel}`];
  if (file.repeat > 1) lines.push(`${file.repeat} runs per case, so the counts are runs`);
  lines.push(
    "",
    row("", sdks),
    row("passed", sdks.map((sdk) => passed(of(sdk)))),
    row("errors", sdks.map((sdk) => String(of(sdk).filter((r) => r.grade.verdict === "error").length))),
    "",
    "by category",
  );
  for (const category of CATEGORIES) {
    const inCategory = (sdk: Writer) => of(sdk).filter((r) => r.testCase.category === category);
    if (sdks.some((sdk) => inCategory(sdk).length)) {
      lines.push(row(category, sdks.map((sdk) => passed(inCategory(sdk)))));
    }
  }

  for (const [verdict, title] of [["fail", "failures"], ["error", "errors (not counted as passes or fails)"]] as const) {
    const found = file.runs.filter((r) => r.grade.verdict === verdict);
    if (!found.length) continue;
    lines.push("", title);
    for (const { sdk, run, testCase, grade } of found) {
      const repeat = file.repeat > 1 ? ` run ${run}` : "";
      lines.push(`[${sdk}] ${testCase.id}${repeat} (${grade.by}): ${grade.reason}`);
      lines.push(`    asked: ${testCase.prompt}`);
    }
  }

  if (file.repeat > 1) {
    // Cases that passed on one run and failed on another
    const unstable = sdks.flatMap((sdk) =>
      ids
        .filter((id) => {
          const verdicts = of(sdk).filter((r) => r.testCase.id === id).map((r) => r.grade.verdict);
          return verdicts.includes("pass") && verdicts.includes("fail");
        })
        .map((id) => `[${sdk}] ${id}`),
    );
    lines.push("", "unstable (runs disagreed)", ...(unstable.length ? unstable : ["none"]));
  }

  const count = ids.length === 1 ? "1 case" : `${ids.length} cases`;
  lines.push("", `Note: with ${count}, a gap of one or two is not a real difference.`);
  return lines.join("\n");
};

const latestResults = async (): Promise<string> => {
  const names = await readdir(RESULTS_DIR).catch(() => []);
  const latest = names.filter((name) => /^chat-\d{4}-.*\.json$/.test(name)).sort().pop();
  if (!latest) throw new Error(`no chat results in ${RESULTS_DIR}. Run pnpm chat:eval first.`);
  return path.join(RESULTS_DIR, latest);
};

if (isRunDirectly(import.meta.url)) {
  try {
    const name = process.argv[2];
    let file = name ? (path.extname(name) ? name : `${name}.json`) : await latestResults();
    file = path.basename(file) === file ? path.join(RESULTS_DIR, file) : path.resolve(file);
    console.log(formatReport(JSON.parse(await readFile(file, "utf-8")) as ResultFile));
  } catch (err) {
    console.error(`Could not print the report: ${String(err)}`);
    process.exit(1);
  }
}
