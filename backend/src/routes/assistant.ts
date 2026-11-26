import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config";
import { llmHealth } from "../llm/ollama";
import { handleAssistantUtterance, createAutomationFromText } from "../llm/assistantService";
import { parseWith } from "./util";

const textBodySchema = z.object({
  text: z.string().min(1).max(500),
});

export async function assistantRoutes(app: FastifyInstance): Promise<void> {
  /** Parse one typed/spoken utterance and execute the resulting intent. */
  app.post("/assistant/intent", async (request) => {
    const { text } = parseWith(textBodySchema, request.body);
    return handleAssistantUtterance(text);
  });

  /** Parse a natural-language automation request and persist the rule. */
  app.post("/assistant/rule", async (request, reply) => {
    const { text } = parseWith(textBodySchema, request.body);
    const result = await createAutomationFromText(text);
    reply.code(201);
    return result;
  });

  app.get("/assistant/health", async () => {
    const health = await llmHealth(true);
    return {
      enabled: config.LLM_ENABLED,
      mode: config.LLM_MODE,
      model: config.OLLAMA_MODEL,
      ...health,
    };
  });
}
