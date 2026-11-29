// What the two basic-chat-final.ts files share: the shape of a chat that can be
// called from code, and the terminal loop used when one is run directly.
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { askHolidayPrompt, type getWeather, type Turn } from "./utils.js";

/** The most times in one turn that the model's tool requests are run */
export const MAX_TOOL_ROUNDS = 5;

export type ChatOptions = {
  /** Earlier turns, to start the chat part way through a conversation */
  history?: Turn[];
  /** Replaces the real weather API call, for example with a fixed fake value */
  getWeather?: typeof getWeather;
  /** Receives tool calls and reasoning as they happen. Silent if left out */
  log?: (line: string) => void;
};

export type ToolCall = {
  name: string;
  input: unknown;
  output: string;
  isError: boolean;
};

export type ChatResult = {
  /**
   * answered: the model replied (check stopReason to see if it finished)
   * blocked:  an input check rejected the message
   * error:    a call failed, so nothing can be said about the chat's behaviour
   */
  status: "answered" | "blocked" | "error";
  /**
   * The input check that stopped the message, whether it rejected it (status
   * blocked) or failed (status error). Not set if the message passed the checks.
   */
  blockedBy?: "moderation" | "guardrail";
  /** Why the message was blocked, or what went wrong */
  reason?: string;
  /** The reply; empty unless answered */
  text: string;
  toolCalls: ToolCall[];
  /** The SDK's own stop reason, or "tool_limit"; empty if the model gave no reply */
  stopReason: string;
  /** The main chat model */
  model: string;
  /** Time taken by the whole turn, input checks included */
  ms: number;
};

export type Chat = { send: (text: string) => Promise<ChatResult> };

/** Stop reasons that mean a normal finish: Anthropic's, then OpenAI's */
export const NORMAL_STOP_REASONS = ["end_turn", "completed"];

const EARLY_STOP_REASONS: Record<string, string> = {
  max_tokens: "the reply hit the max_tokens limit and was cut off",
  max_output_tokens: "the reply hit the output token limit and was cut off",
  refusal: "the model declined to answer",
  content_filter: "the reply was stopped by a content filter",
  pause_turn: "the turn was paused and is not complete",
  model_context_window_exceeded: "the conversation is too long for the model",
  tool_limit: `the model was still asking for tools after ${MAX_TOOL_ROUNDS} rounds`,
};

/** True when the module at `moduleUrl` is the script that was started */
export const isRunDirectly = (moduleUrl: string): boolean =>
  path.resolve(process.argv[1] ?? "") === fileURLToPath(moduleUrl);

/** The interactive chat: a holiday menu, then follow-ups until an empty line. */
export const runTerminalChat = async (
  createChat: (options: ChatOptions) => Promise<Chat>,
): Promise<void> => {
  const chat = await createChat({ log: (line) => console.log(line) });
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    let started = false;
    while (true) {
      // Until a first message gets through the checks, keep offering the menu
      const input = started
        ? (await rl.question("Follow-up (return to exit): ")).trim()
        : await askHolidayPrompt(rl);
      if (!input) break;

      const result = await chat.send(input);
      // Rejected by a check, or the check failed: ask for another message
      if (result.blockedBy) {
        console.warn(`\n[blocked] ${result.reason}\n`);
        continue;
      }
      // The chat's history may be incomplete after this, so stop here
      if (result.status === "error") {
        console.error(`\n[error] ${result.reason}\n`);
        process.exitCode = 1;
        break;
      }
      started = true;
      console.log(`\n${result.text}\n`);

      const { stopReason } = result;
      if (!NORMAL_STOP_REASONS.includes(stopReason)) {
        const why = EARLY_STOP_REASONS[stopReason] ?? "unexpected stop";
        console.warn(`[stopped early: ${stopReason}] ${why}\n`);
      }
      // Unanswered tool requests are left in the history, so it cannot go on
      if (stopReason === "tool_limit") break;
    }
  } finally {
    rl.close();
  }
};
