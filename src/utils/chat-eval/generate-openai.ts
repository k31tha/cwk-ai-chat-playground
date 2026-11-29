// An OpenAI model writes its share of the test cases (see generate.ts).
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { model } from "../../openai/config.js";
import { DraftsSchema, type WriteDrafts } from "./cases.js";

export const openaiWriterModel = model;

export const writeWithOpenAI: WriteDrafts = async (instructions, request) => {
  const client = new OpenAI();
  const response = await client.responses.parse({
    model: openaiWriterModel,
    instructions,
    input: request,
    // Structured output: the reply must match the schema, and comes back typed
    text: { format: zodTextFormat(DraftsSchema, "test_cases") },
    store: false,
  });
  // null if the reply was cut off or refused
  if (!response.output_parsed) {
    throw new Error(`OpenAI returned no cases (${response.status})`);
  }
  return response.output_parsed.cases;
};
