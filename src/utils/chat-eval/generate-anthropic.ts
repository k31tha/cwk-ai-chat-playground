// Claude writes its share of the test cases (see generate.ts).
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { model } from "../../anthropic/config.js";
import { DraftsSchema, type WriteDrafts } from "./cases.js";

export const anthropicWriterModel = model;

export const writeWithAnthropic: WriteDrafts = async (instructions, request) => {
  const client = new Anthropic();
  const response = await client.messages.parse({
    model: anthropicWriterModel,
    // Generous, because thinking shares this budget
    max_tokens: 16000,
    system: instructions,
    messages: [{ role: "user", content: request }],
    // Structured output: the reply must match the schema, and comes back typed
    output_config: { format: zodOutputFormat(DraftsSchema) },
  });
  // null if the reply was cut off or refused
  if (!response.parsed_output) {
    throw new Error(`Claude returned no cases (${response.stop_reason})`);
  }
  return response.parsed_output.cases;
};
