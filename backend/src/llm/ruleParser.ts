import { z } from "zod";
import { config } from "../config";
import { logger } from "../logger";
import { isDeviceName, type CreateRuleBody, type DeviceName, type RuleConditionDto } from "@smarthome/shared";
import { normalizeDevice, parseRuleFallback } from "./fallback";
import { ollamaJson, shouldUseLlm } from "./ollama";
import { RULE_SYSTEM_PROMPT } from "./prompts";

const conditionSchema = z.object({
  sensor_type: z.enum(["temperature", "humidity", "brightness", "occupancy", "distance"]),
  operator: z.enum([">", ">=", "<", "<=", "=", "!="]),
  value: z.union([z.string(), z.number(), z.boolean()]).transform((value) => String(value)),
  duration_seconds: z.number().int().min(0).max(3600).optional(),
  logic: z.enum(["all", "any"]).optional(),
});

const ruleSchema = z.object({
  rule_name: z.string().min(3).max(128),
  description: z.string().max(500).optional(),
  action_device: z.string().optional(),
  action_group: z.string().optional(),
  action_state: z.enum(["ON", "OFF"]),
  conditions: z.array(conditionSchema).min(1).max(6),
});

type RawRule = z.infer<typeof ruleSchema>;

export interface RuleParseResult {
  rule: CreateRuleBody;
  source: "llm" | "fallback" | "fast";
  latencyMs: number;
}

function normalizeTarget(raw: RawRule): { device?: DeviceName; group?: string } | null {
  let deviceText = raw.action_device;
  let groupText = raw.action_group;

  if (deviceText) {
    const normalized = normalizeDevice(deviceText) ?? deviceText;
    if (normalized === "all_lights") {
      groupText = "all_lights";
      deviceText = undefined;
    } else if (isDeviceName(normalized)) {
      deviceText = normalized;
    } else {
      return null;
    }
  }
  if (groupText && groupText !== "all_lights") return null;
  if (!deviceText && !groupText) return null;
  return {
    device: deviceText as DeviceName | undefined,
    group: groupText,
  };
}

function normalizeRule(raw: RawRule): CreateRuleBody | null {
  const target = normalizeTarget(raw);
  if (!target) return null;
  const conditions: CreateRuleBody["conditions"] = raw.conditions.map((condition) => ({
    sensor_type: condition.sensor_type,
    operator: condition.operator,
    value: condition.value,
    duration_seconds: condition.duration_seconds ?? 0,
    logic: condition.logic ?? "all",
  }));
  return {
    rule_name: raw.rule_name.trim(),
    description: raw.description?.trim(),
    action_device: target.device ?? null,
    action_group: target.group ?? null,
    action_state: raw.action_state,
    conditions,
  };
}

export async function parseRuleText(text: string): Promise<RuleParseResult> {
  const fallbackRule = parseRuleFallback(text);
  const fallback: RuleParseResult | null = fallbackRule
    ? { rule: fallbackRule as unknown as CreateRuleBody, source: "fallback", latencyMs: 0 }
    : null;

  // The deterministic parser understands the common rule phrasings instantly.
  // Only send the request to the LLM when it does not (complex/ambiguous rules).
  if (config.LLM_FAST_PATH && fallback && text.length <= 220) {
    return { ...fallback, source: "fast" };
  }

  if (!shouldUseLlm()) {
    if (!fallback) throw new Error("Could not understand the automation request");
    return fallback;
  }

  try {
    const result = await ollamaJson({
      model: config.OLLAMA_MODEL,
      system: RULE_SYSTEM_PROMPT,
      user: text,
      schema: ruleSchema,
      numPredict: 320,
      timeoutMs: 40_000,
    });
    const normalized = normalizeRule(result.data);
    if (!normalized) {
      logger.warn({ raw: result.data }, "LLM rule response was not usable - using fallback");
      if (!fallback) throw new Error("The automation had no usable target");
      return { ...fallback, latencyMs: result.latencyMs };
    }
    return { rule: normalized, source: "llm", latencyMs: result.latencyMs };
  } catch (err) {
    if (config.LLM_MODE === "llm") throw err;
    logger.warn({ err }, "LLM rule parsing failed - using deterministic fallback");
    if (!fallback) throw new Error("Could not understand the automation request");
    return fallback;
  }
}

/** Human-readable sentence for a created rule (used in the assistant reply). */
export function describeRule(rule: {
  rule_name: string;
  action_device?: string | null;
  action_group?: string | null;
  action_state: "ON" | "OFF";
  conditions: Array<Pick<RuleConditionDto, "sensor_type" | "operator" | "value" | "duration_seconds">>;
}): string {
  const target = rule.action_group ?? rule.action_device ?? "the device";
  const conditionText = rule.conditions
    .map((condition) => {
      const suffix = condition.duration_seconds > 0 ? ` for ${condition.duration_seconds} seconds` : "";
      return `${condition.sensor_type} ${condition.operator} ${condition.value}${suffix}`;
    })
    .join(" and ");
  return `Created the rule "${rule.rule_name}". It will turn ${target === "all_lights" ? "all lights" : target} ${
    rule.action_state === "ON" ? "on" : "off"
  } when ${conditionText}.`;
}
