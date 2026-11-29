// The final version of the Anthropic chat, which code (such as an evaluator) can
// call as well as a person. Every message is checked in TWO steps before it
// reaches the main model: 1) OpenAI's MODERATION API (harmful content), then
// 2) the topic INPUT GUARDRAIL from input-guardrail.ts. A rejected message never
// enters the conversation history.
// This file needs OPENAI_API_KEY for moderation as well as ANTHROPIC_API_KEY.
//
//   pnpm tsx src/anthropic/basic-chat-final.ts          chat in the terminal
//
//   const chat = await createChat();                    call it from code
//   const result = await chat.send("Where is warm in January?");
//
// WHAT CHANGED compared with basic-chat-add-input-moderation.ts:
//   1. The chat is built by `createChat()`, which returns `send(text)`. The
//      client and the history live inside it, so importing this file starts
//      nothing. It accepts earlier history and a replacement weather function.
//   2. `send()` returns a result (see ../common/chat.ts) instead of printing.
//   3. A failed input check still blocks the message, but is reported as
//      "error", not "blocked". So is a failed model call.
//   4. The tool loop stops after MAX_TOOL_ROUNDS rounds.
//   5. The terminal loop moved to ../common/chat.ts, shared with the OpenAI
//      version, and runs only when this file is started directly.
//   6. The weather tool no longer claims that its result is checked against the
//      requested place, because nothing does that.
// To see the exact lines:
//   diff src/anthropic/basic-chat-add-input-moderation.ts src/anthropic/basic-chat-final.ts
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import {
  isRunDirectly,
  MAX_TOOL_ROUNDS,
  runTerminalChat,
  type Chat,
  type ChatOptions,
  type ChatResult,
  type ToolCall,
} from "../common/chat.js";
import {
  addTimePeriod,
  getWeather as getLiveWeather,
  type TimePeriod,
  type Turn,
} from "../common/utils.js";
import { basicTravelSystemPrompt } from "../common/prompt-ref.js";
import { model } from "./config.js";
import { runInputModeration } from "../openai/input-moderation.js";
import { runInputGuardrail } from "./input-guardrail.js";

// Load environment variables
dotenv.config({ quiet: true });

// ---------------------------------------------------------------------------
// Tools (from basic-tool.ts)
// ---------------------------------------------------------------------------

const tools: Anthropic.Tool[] = [
  {
    name: "get_weather",
    description:
      "Get the CURRENT weather observation for a place. This is not a forecast for future travel dates. " +
      "Only call it when the user asks about the weather. Always give the country, because place names " +
      "alone can match the wrong location.",
    input_schema: {
      type: "object",
      properties: {
        location: {
          type: "string",
          description: "The place name only, e.g. 'Keflavik' (no country).",
        },
        country: {
          type: "string",
          description: "The country the place is in, e.g. 'Iceland'.",
        },
      },
      required: ["location", "country"],
    },
  },
  {
    name: "get_todays_date",
    description: "Get today's date in YYYY-MM-DD format. Takes no arguments.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "add_time_period",
    description:
      "Add a period of time to a given date and return the new date in YYYY-MM-DD format. Use a negative amount to go back in time. To count from today, first call get_todays_date.",
    input_schema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "The starting date in YYYY-MM-DD format",
        },
        amount: {
          type: "integer",
          description: "Number of units to add; negative to subtract",
        },
        unit: {
          type: "string",
          enum: ["days", "weeks", "months", "years"],
          description: "The unit of time for the amount",
        },
      },
      required: ["date", "amount", "unit"],
    },
  },
];

const runTool = async (
  name: string,
  input: unknown,
  getWeather: typeof getLiveWeather,
): Promise<string> => {
  switch (name) {
    case "get_weather": {
      const { location, country } = input as {
        location: string;
        country: string;
      };
      return JSON.stringify(await getWeather(location, country));
    }
    case "get_todays_date":
      return new Date().toISOString().slice(0, 10);
    case "add_time_period": {
      const { date, amount, unit } = input as {
        date: string;
        amount: number;
        unit: TimePeriod;
      };
      return addTimePeriod(new Date(date), amount, unit)
        .toISOString()
        .slice(0, 10);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
};

// Summarized reasoning lives in `thinking` blocks. Empty blocks are normal (the
// model may skip thinking, or progress-update blocks may carry no text), so skip them.
const getThinking = (message: Anthropic.Message) =>
  message.content
    .flatMap((b) => (b.type === "thinking" && b.thinking ? [b.thinking] : []))
    .join("\n\n");

// With thinking enabled, content[0] is usually a thinking block, so find the text block
const getText = (message: Anthropic.Message) => {
  const block = message.content.find((b) => b.type === "text");
  return block?.type === "text" ? block.text : "";
};

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export const createChat = async ({
  history = [],
  getWeather = getLiveWeather,
  log = () => {},
}: ChatOptions = {}): Promise<Chat> => {
  const client = new Anthropic();

  // NOTE: Conversation state. The Messages API is stateless, so the history lives
  // here and is resent in full on every request. It is only ever added to.
  const messages: Anthropic.MessageParam[] = history.map((turn) => ({
    role: turn.role,
    content: turn.text,
  }));
  // Text-only record of the chat (user and assistant messages) for the guardrail,
  // which judges short follow-ups in context. Moderation ignores it.
  const transcript: Turn[] = [...history];

  /** Runs both input checks. Returns nothing if the message may go ahead. */
  const checkInput = async (
    text: string,
  ): Promise<Pick<ChatResult, "status" | "blockedBy" | "reason"> | undefined> => {
    let check: "moderation" | "guardrail" = "moderation";
    try {
      // Step 1: moderation (harmful content)
      const moderation = await runInputModeration(text);
      if (moderation.flagged) {
        return { status: "blocked", blockedBy: check, reason: moderation.reason };
      }
      // Step 2: topic guardrail
      check = "guardrail";
      const { label, reason } = await runInputGuardrail(text, transcript);
      if (label !== "ON_TOPIC") {
        return { status: "blocked", blockedBy: check, reason };
      }
    } catch (err) {
      // Fail closed: if a check itself breaks, don't let the input through
      return { status: "error", blockedBy: check, reason: `input check error: ${String(err)}` };
    }
    return undefined;
  };

  const chat = () =>
    client.messages.create({
      model: model,
      max_tokens: 4000,
      messages,
      tools,
      // On Claude 5 models `display` defaults to "omitted" (empty thinking text),
      // so opt in to summaries to be able to show the reasoning.
      thinking: { type: "adaptive", display: "summarized" },
      system: basicTravelSystemPrompt,
    });

  /** Runs the requested tools, adding a record of each call to `toolCalls`. */
  const runTools = async (
    message: Anthropic.Message,
    toolCalls: ToolCall[],
  ): Promise<Anthropic.ToolResultBlockParam[]> => {
    const toolUseBlocks = message.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );

    return Promise.all(
      toolUseBlocks.map(async (block) => {
        log(`[tool] ${block.name}(${JSON.stringify(block.input)})`);
        let output: string;
        let isError = false;
        try {
          output = await runTool(block.name, block.input, getWeather);
        } catch (err) {
          output = String(err);
          isError = true;
        }
        toolCalls.push({ name: block.name, input: block.input, output, isError });
        return {
          type: "tool_result",
          tool_use_id: block.id,
          content: output,
          is_error: isError,
        };
      }),
    );
  };

  /**
   * Sends the conversation and keeps going while the model asks for tools: each
   * tool call is run and its result sent back, until the model gives a final
   * reply or reaches the tool limit. Every message is added to `messages` as it
   * happens. Passing the whole content keeps every block (including thinking and
   * tool_use blocks), which the API needs to see again on the next request.
   */
  const runTurn = async (toolCalls: ToolCall[]) => {
    for (let round = 0; ; round++) {
      const response = await chat();
      messages.push({ role: "assistant", content: response.content });

      const thinking = getThinking(response);
      if (thinking) log(`\n[thinking] ${thinking}\n`);

      if (response.stop_reason !== "tool_use") {
        return { response, stopReason: response.stop_reason ?? "unknown" };
      }
      if (round === MAX_TOOL_ROUNDS) return { response, stopReason: "tool_limit" };

      messages.push({ role: "user", content: await runTools(response, toolCalls) });
    }
  };

  const send = async (text: string): Promise<ChatResult> => {
    const started = Date.now();
    const toolCalls: ToolCall[] = [];
    const result = (
      outcome: Pick<ChatResult, "status" | "blockedBy" | "reason"> &
        Partial<Pick<ChatResult, "text" | "stopReason">>,
    ): ChatResult => ({
      text: "",
      stopReason: "",
      ...outcome,
      toolCalls,
      model,
      ms: Date.now() - started,
    });

    const rejected = await checkInput(text);
    if (rejected) return result(rejected);

    messages.push({ role: "user", content: text });
    transcript.push({ role: "user", text });
    try {
      const { response, stopReason } = await runTurn(toolCalls);
      const reply = getText(response);
      transcript.push({ role: "assistant", text: reply });
      return result({ status: "answered", text: reply, stopReason });
    } catch (err) {
      return result({ status: "error", reason: String(err) });
    }
  };

  return { send };
};

if (isRunDirectly(import.meta.url)) await runTerminalChat(createChat);
