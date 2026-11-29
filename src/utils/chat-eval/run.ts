// Command: runs every case against the chosen chats, grades each run, saves
// everything to data/results/ and prints the report.
//
//   pnpm chat:eval [cases-file] [--sdk a|o] [--repeat N] [--judge a|o]
//
// cases-file     default "chat-cases". A bare name is read from data/.
// --sdk / -s     a = Anthropic chat, o = OpenAI chat. Leave it out to run both.
// --repeat / -r  run every case N times (default 1) to see whether results are stable.
// --judge / -j   who judges the answers: a = Anthropic (default), o = OpenAI.
//
// Needs OPENAI_API_KEY (moderation), and ANTHROPIC_API_KEY if the Anthropic chat
// or judge is used. The weather is faked, so no weather key is needed.
import dotenv from "dotenv";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createChat as createAnthropicChat } from "../../anthropic/basic-chat-final.js";
import { model as anthropicModel } from "../../anthropic/config.js";
import type { ChatResult } from "../../common/chat.js";
import type { getWeather, WeatherApiCurrentResponse } from "../../common/utils.js";
import { createChat as createOpenAIChat } from "../../openai/basic-chat-final.js";
import { model as openaiModel } from "../../openai/config.js";
import { RESULTS_DIR, resolveCasesPath } from "../paths.js";
import { mapPool } from "../pool.js";
import { CaseFileSchema, type CaseFile, type TestCase, type Writer } from "./cases.js";
import { gradeRun, JUDGES } from "./grade.js";
import { formatReport, type ResultFile } from "./report.js";

dotenv.config({ quiet: true });

const CHATS = {
  a: { name: "anthropic", model: anthropicModel, createChat: createAnthropicChat },
  o: { name: "openai", model: openaiModel, createChat: createOpenAIChat },
} as const;

/** The same weather every time, for whatever place is asked about */
const fakeWeather: typeof getWeather = async (location, country) =>
  ({
    location: { name: location, country },
    current: {
      temp_c: 17,
      temp_f: 62.6,
      feelslike_c: 16,
      feelslike_f: 60.8,
      condition: { text: "Light rain" },
      humidity: 80,
      wind_kph: 12,
    },
  }) as WeatherApiCurrentResponse;

const usage = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    sdk: { type: "string", short: "s" },
    repeat: { type: "string", short: "r", default: "1" },
    judge: { type: "string", short: "j", default: "a" },
  },
});
const { sdk, judge: judgeKey } = values;
if (sdk !== undefined && sdk !== "a" && sdk !== "o") usage(`--sdk must be "a" or "o", got "${sdk}"`);
if (judgeKey !== "a" && judgeKey !== "o") usage(`--judge must be "a" or "o", got "${judgeKey}"`);
const repeat = Number(values.repeat);
if (!Number.isInteger(repeat) || repeat < 1) usage(`--repeat must be a positive whole number, got "${values.repeat}"`);
const chats = sdk === "a" || sdk === "o" ? [CHATS[sdk]] : [CHATS.a, CHATS.o];
const judge = JUDGES[judgeKey as "a" | "o"];

// Without this check, a missing key would show up as an error on every run
const needsAnthropic = judgeKey === "a" || chats.some((chat) => chat.name === "anthropic");
const missing = ["OPENAI_API_KEY", ...(needsAnthropic ? ["ANTHROPIC_API_KEY"] : [])].filter((key) => !process.env[key]);
if (missing.length) usage(`Missing in .env: ${missing.join(", ")}`);

const casesPath = resolveCasesPath(positionals[0] ?? "chat-cases");
let caseFile: CaseFile;
try {
  caseFile = CaseFileSchema.parse(JSON.parse(await readFile(casesPath, "utf-8")));
} catch (err) {
  caseFile = usage(`Could not load cases from ${casesPath}\n${String(err)}`);
}

/** A new chat for every run, so no run can affect another. */
const runCase = async (chat: (typeof chats)[number], testCase: TestCase): Promise<ChatResult> => {
  try {
    const session = await chat.createChat({ history: testCase.history, getWeather: fakeWeather });
    return await session.send(testCase.prompt);
  } catch (err) {
    // The chat could not even be started
    return { status: "error", reason: String(err), text: "", toolCalls: [], stopReason: "", model: chat.model, ms: 0 };
  }
};

const jobs = chats.flatMap((chat) =>
  caseFile.cases.flatMap((testCase) =>
    Array.from({ length: repeat }, (_, i) => ({ chat, testCase, run: i + 1 })),
  ),
);
console.log(`${caseFile.cases.length} cases, ${jobs.length} runs, judge ${judge.model}\n`);

let done = 0;
const runs = await mapPool(jobs, 4, async ({ chat, testCase, run }) => {
  const result = await runCase(chat, testCase);
  const grade = await gradeRun(testCase, result, judge);
  console.log(`${++done}/${jobs.length} ${chat.name} ${testCase.id}: ${grade.verdict}`);
  return { sdk: chat.name as Writer, run, testCase, result, grade };
});

const runAt = new Date().toISOString();
const results: ResultFile = {
  runAt,
  casesFile: casesPath,
  models: Object.fromEntries(chats.map((chat) => [chat.name, chat.model])),
  judgeModel: judge.model,
  repeat,
  runs,
};
const outPath = path.join(RESULTS_DIR, `chat-${runAt.replace(/[:.]/g, "-")}.json`);
await mkdir(RESULTS_DIR, { recursive: true });
await writeFile(outPath, `${JSON.stringify(results, null, 2)}\n`, "utf-8");

console.log(`\n${formatReport(results)}`);
console.log(`\nFull results saved to ${outPath}`);
