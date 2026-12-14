import { expect, test } from "bun:test";
import { responsesSseToChatCompletionsSse } from "../../src/chat/outbound";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

test("Chat completion callback fires only for a completed response with its actual model", async () => {
  const seen: string[] = [];
  const encode = new TextEncoder();
  const streamFor = (terminalType: "response.completed" | "response.failed") => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode.encode(`event: ${terminalType}\ndata: ${JSON.stringify({ type: terminalType, response: { id: "resp_affinity", status: terminalType === "response.completed" ? "completed" : "failed", model: "physical/model", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] } })}\n\n`));
      controller.close();
    },
  });
  await new Response(responsesSseToChatCompletionsSse(streamFor("response.completed"), "logical/model", {
    translatorBudget: createTestTranslatorBudget(), onCompletedResponse: model => seen.push(model),
  })).text();
  await new Response(responsesSseToChatCompletionsSse(streamFor("response.failed"), "logical/model", {
    translatorBudget: createTestTranslatorBudget(), onCompletedResponse: model => seen.push(model),
  })).text();
  expect(seen).toEqual(["physical/model"]);
});

