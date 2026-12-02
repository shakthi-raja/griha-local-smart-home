/**
 * Unit tests for the deterministic natural-language rule fallback parser.
 *
 * `parseRuleFallback` is a pure function in `src/llm/fallback.ts`: it turns a
 * one-sentence automation request into a rule draft without touching the
 * database, MQTT, config or the LLM. These tests pin the condition extraction
 * (occupancy, brightness, temperature, humidity), the action target/state and
 * the deliberate `null` returned when no condition can be understood.
 *
 * Run from `backend/`:  pnpm test:unit
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseRuleFallback, type ParsedRule } from "../llm/fallback";

/** Find the single condition for a sensor; fails with a readable message. */
function conditionFor(rule: ParsedRule, sensor: string): ParsedRule["conditions"][number] {
  const condition = rule.conditions.find((entry) => entry.sensor_type === sensor);
  assert.ok(condition, `expected a ${sensor} condition in ${JSON.stringify(rule.conditions)}`);
  return condition;
}

describe("parseRuleFallback — motion + dark", () => {
  it("builds an occupancy + brightness rule", () => {
    const rule = parseRuleFallback("turn on the light when someone enters and it is dark");
    assert.ok(rule);
    assert.equal(rule.action_device, "light1");
    assert.equal(rule.action_group, undefined);
    assert.equal(rule.action_state, "ON");
    assert.equal(rule.conditions.length, 2);

    const motion = conditionFor(rule, "occupancy");
    assert.equal(motion.operator, "=");
    assert.equal(motion.value, "true");
    assert.equal(motion.duration_seconds, 0);

    const dark = conditionFor(rule, "brightness");
    assert.equal(dark.operator, "<");
    assert.equal(dark.value, "100");
    assert.match(rule.rule_name, /motion/i);
    assert.match(rule.rule_name, /dark/i);
  });

  it("detects motion without a brightness condition", () => {
    const rule = parseRuleFallback("turn on the fan when motion is detected");
    assert.ok(rule);
    assert.equal(rule.conditions.length, 1);
    assert.equal(conditionFor(rule, "occupancy").value, "true");
    assert.equal(rule.action_device, "fan");
  });

  it("honours an explicit OFF action state", () => {
    const rule = parseRuleFallback("turn off the fan when someone enters the room");
    assert.ok(rule);
    assert.equal(rule.action_state, "OFF");
    assert.equal(rule.action_device, "fan");
    assert.equal(conditionFor(rule, "occupancy").value, "true");
  });
});

describe("parseRuleFallback — empty room", () => {
  it("converts a spoken duration to seconds", () => {
    const rule = parseRuleFallback("turn off the lights when the room is empty for 5 minutes");
    assert.ok(rule);
    assert.equal(rule.action_group, "all_lights");
    assert.equal(rule.action_device, undefined);
    assert.equal(rule.action_state, "OFF");

    const occupancy = conditionFor(rule, "occupancy");
    assert.equal(occupancy.value, "false");
    assert.equal(occupancy.duration_seconds, 300);
  });

  it("defaults the empty-room duration to 60 seconds", () => {
    const rule = parseRuleFallback("turn off the lights when no one is home");
    assert.ok(rule);
    assert.equal(conditionFor(rule, "occupancy").duration_seconds, 60);
  });

  it("parses an explicit duration in seconds", () => {
    const rule = parseRuleFallback("turn off the fan when the room is empty for 30 seconds");
    assert.ok(rule);
    assert.equal(conditionFor(rule, "occupancy").duration_seconds, 30);
  });
});

describe("parseRuleFallback — temperature", () => {
  it("builds an above-threshold rule", () => {
    const rule = parseRuleFallback("turn on the fan when the temperature is above 28 degrees");
    assert.ok(rule);
    assert.equal(rule.action_device, "fan");
    assert.equal(rule.action_state, "ON");
    const temperature = conditionFor(rule, "temperature");
    assert.equal(temperature.operator, ">");
    assert.equal(temperature.value, "28");
  });

  it("builds a below-threshold rule", () => {
    const rule = parseRuleFallback("turn off the fan when the temperature drops below 20 degrees");
    assert.ok(rule);
    assert.equal(rule.action_state, "OFF");
    const temperature = conditionFor(rule, "temperature");
    assert.equal(temperature.operator, "<");
    assert.equal(temperature.value, "20");
  });
});

describe("parseRuleFallback — humidity", () => {
  it("builds a humidity rule above the threshold", () => {
    const rule = parseRuleFallback("turn on the fan when humidity above 70");
    assert.ok(rule);
    assert.equal(rule.action_device, "fan");
    const humidity = conditionFor(rule, "humidity");
    assert.equal(humidity.operator, ">");
    assert.equal(humidity.value, "70");
  });
});

describe("parseRuleFallback — brightness variants", () => {
  it("uses an explicit dark threshold when given", () => {
    const rule = parseRuleFallback("turn on the light when it is dark below 300");
    assert.ok(rule);
    const brightness = conditionFor(rule, "brightness");
    assert.equal(brightness.operator, "<");
    assert.equal(brightness.value, "300");
  });

  it("supports a bright-room condition", () => {
    const rule = parseRuleFallback("turn on the light when it is bright");
    assert.ok(rule);
    const brightness = conditionFor(rule, "brightness");
    assert.equal(brightness.operator, ">");
    assert.equal(brightness.value, "300");
  });
});

describe("parseRuleFallback — targets", () => {
  it("uses the all-lights group for collective phrasing", () => {
    const rule = parseRuleFallback("turn on all the lights when motion is detected and it is dark");
    assert.ok(rule);
    assert.equal(rule.action_group, "all_lights");
    assert.equal(rule.action_device, undefined);
    assert.equal(rule.action_state, "ON");
    assert.equal(rule.conditions.length, 2);
  });

  it("uses a single device for specific phrasing", () => {
    const rule = parseRuleFallback("turn on the desk lamp when someone enters the room");
    assert.ok(rule);
    assert.equal(rule.action_device, "light2");
    assert.equal(rule.action_group, undefined);
  });
});

describe("parseRuleFallback — unparseable input", () => {
  it("returns null when there is no condition", () => {
    assert.equal(parseRuleFallback("turn on the light"), null);
    assert.equal(parseRuleFallback("turn off the fan if it gets too hot"), null);
  });

  it("repairs command typos before parsing", () => {
    const rule = parseRuleFallback("trun on the lihgt when it is dark");
    assert.ok(rule);
    assert.equal(rule.action_device, "light1");
    assert.equal(rule.action_state, "ON");
    assert.equal(conditionFor(rule, "brightness").operator, "<");
  });
});
