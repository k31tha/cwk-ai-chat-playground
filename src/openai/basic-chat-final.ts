// The final version of the OpenAI chat, which code (such as an evaluator) can
// call as well as a person. Every message is checked in TWO steps before it
// reaches the main model: 1) OpenAI's MODERATION API (harmful content), then
// 2) the topic INPUT GUARDRAIL from input-guardrail.ts. A rejected message never
// enters the conversation history.
//
//   pnpm tsx src/openai/basic-chat-final.ts             chat in the terminal
//
//   const chat = await createChat();                    call it from code
//   const result = await chat.send("Where is warm in January?");
//
// WHAT CHANGED compared with basic-chat-add-input-moderation.ts:
//   1. The chat is built by `createChat()`, which returns `send(text)`. The
//      client and the conversation are created inside it, so importing this file
//      starts nothing. It accepts earlier history and a replacement weather
//      function.
//   2. `send()` returns a result (see ../common/chat.ts) instead of printing.
//   3. A failed input check still blocks the message, but is reported as
//      "error", not "blocked". So is a failed model call.
//   4. The tool loop stops after MAX_TOOL_ROUNDS rounds.
//   5. The terminal loop moved to ../common/chat.ts, shared with the Anthropic
//      version, and runs only when this file is started directly.
// To see the exact lines:
//   diff src/openai/basic-chat-add-input-moderation.ts src/openai/basic-chat-final.ts
import dotenv from "dotenv";
import OpenAI from "openai";
import type {
  FunctionTool,
  Response,
  ResponseFunctionToolCall,
  ResponseInput,
} from "openai/resources/responses/responses";
import {
  isRunDirectly,
  MAX_TOOL_ROUNDS,
  runTerminalChat,
  type Chat,
  type ChatOptions,
  type ChatResult,
  type ToolCall,
} from "../common/chat.js";
import { basicTravelSystemPrompt } from "../common/prompt-ref.js";
import {
  addTimePeriod,
  getWeather as getLiveWeather,
  type TimePeriod,
  type Turn,
} from "../common/utils.js";
import { model } from "./config.js";
import { runInputGuardrail } from "./input-guardrail.js";
import { runInputModeration } from "./input-moderation.js";

// Load environment variables
dotenv.config({ quiet: true });

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const tools: FunctionTool[] = [
  {
    type: "function",
    name: "get_weather",
    description:
      "Get the CURRENT weather observation for a place. This is not a forecast for future travel dates. " +
      "Only call it when the user asks about the weather. Always give the country, because place names " +
      "alone can match the wrong location.",
    strict: true,
    parameters: {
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
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_todays_date",
    description: "Get today's date. Takes no arguments.",
    strict: true,
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "add_time_period",
    description:
      "Add a period of time to a given date and return the new date. Use a negative amount to go back in time. To count from today, first call get_todays_date.",
    strict: true,
    parameters: {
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
      additionalProperties: false,
    },
  },
];

const runTool = async (
  name: string,
  args: unknown,
  getWeather: typeof getLiveWeather,
): Promise<string> => {
  switch (name) {
    case "get_weather": {
      const { location, country } = args as {
        location: string;
        country: string;
      };
      return JSON.stringify(await getWeather(location, country));
    }
    case "get_todays_date":
      return new Date().toISOString().slice(0, 10);
    case "add_time_period": {
      const { date, amount, unit } = args as {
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

// Summaries come back as `reasoning` items, each with a `summary` array of text parts
const getReasoningSummary = (response: Response): string =>
  response.output
    .flatMap((item) =>
      item.type === "reasoning" ? item.summary.map((s) => s.text) : [],
    )
    .filter(Boolean)
    .join("\n\n");

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export const createChat = async ({
  history = [],
  getWeather = getLiveWeather,
  log = () => {},
}: ChatOptions = {}): Promise<Chat> => {
  const client = new OpenAI();

  // The conversation is stored by OpenAI (Conversations API). Every response
  // created with `conversation: id` automatically appends its input and output
  // items to it, so each request sends only the NEW items, not the full history.
  // Earlier turns are put in when it is created (the API takes at most 20 here).
  const conversation = await client.conversations.create({
    items: history.map((turn) => ({
      type: "message",
      role: turn.role,
      content: turn.text,
    })),
  });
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

  const chat = (input: ResponseInput): Promise<Response> =>
    client.responses.create({
      model,
      // Instructions are not carried over by the conversation, so send them each time
      instructions: basicTravelSystemPrompt,
      conversation: conversation.id,
      input,
      tools,
      // Raw reasoning is never exposed; ask for a summary of it instead
      reasoning: { summary: "auto" },
    });

  /** Runs the requested tools, adding a record of each call to `toolCalls`. */
  const runTools = async (
    calls: ResponseFunctionToolCall[],
    toolCalls: ToolCall[],
  ): Promise<ResponseInput> =>
    Promise.all(
      calls.map(async (call) => {
        log(`[tool] ${call.name}(${call.arguments})`);
        // Kept as the raw text if it turns out not to be valid JSON
        let args: unknown = call.arguments;
        let output: string;
        let isError = false;
        try {
          args = JSON.parse(call.arguments);
          output = await runTool(call.name, args, getWeather);
        } catch (err) {
          output = `Error: ${String(err)}`;
          isError = true;
        }
        toolCalls.push({ name: call.name, input: args, output, isError });
        return {
          type: "function_call_output" as const,
          call_id: call.call_id,
          output,
        };
      }),
    );

  /**
   * Sends new input and keeps going while the model asks for tools: each tool
   * call is run and its output sent as the next input, until the model gives a
   * final reply or reaches the tool limit.
   */
  const runTurn = async (input: ResponseInput, toolCalls: ToolCall[]) => {
    for (let round = 0; ; round++) {
      const response = await chat(input);

      const summary = getReasoningSummary(response);
      if (summary) log(`\n[reasoning summary] ${summary}\n`);

      // A request that failed on the server still returns a response object
      if (response.status === "failed") {
        throw new Error(response.error?.message ?? "the response failed");
      }

      const calls = response.output.filter(
        (item): item is ResponseFunctionToolCall => item.type === "function_call",
      );
      if (calls.length === 0) {
        const stopReason =
          response.incomplete_details?.reason ?? response.status ?? "unknown";
        return { response, stopReason };
      }
      if (round === MAX_TOOL_ROUNDS) return { response, stopReason: "tool_limit" };

      input = await runTools(calls, toolCalls);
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

    transcript.push({ role: "user", text });
    try {
      const { response, stopReason } = await runTurn(
        [{ role: "user", content: text }],
        toolCalls,
      );
      transcript.push({ role: "assistant", text: response.output_text });
      return result({ status: "answered", text: response.output_text, stopReason });
    } catch (err) {
      return result({ status: "error", reason: String(err) });
    }
  };

  return { send };
};

if (isRunDirectly(import.meta.url)) await runTerminalChat(createChat);
