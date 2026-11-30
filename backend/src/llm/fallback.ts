import type { DeviceName, DeviceState, IntentKind, RuleOperator, SensorType } from "@smarthome/shared";

/**
 * Deterministic fallback parsers.
 *
 * The local LLM is the primary parser, but the smart home must keep working
 * when Ollama is off / loading / out of memory. These parsers cover the common
 * utterances and are also what the benchmark calls "fast path".
 */

export interface ParsedIntent {
  intent: IntentKind;
  confidence: number;
  device?: DeviceName | "all_lights";
  state?: DeviceState;
  sensor?: SensorType;
  period?: string;
  effect_mode?: "blink";
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  restore?: boolean;
  reply?: string;
}

export interface ParsedRule {
  rule_name: string;
  description: string;
  action_device?: DeviceName;
  action_group?: "all_lights";
  action_state: DeviceState;
  conditions: Array<{
    sensor_type: SensorType;
    operator: RuleOperator;
    value: string;
    duration_seconds: number;
    logic: "all";
  }>;
}

const DEVICE_WORDS: Array<[RegExp, DeviceName]> = [
  [/\blight\s*(?:1|one)\b/, "light1"],
  [/\blight\s*(?:2|two)\b/, "light2"],
  [/\blight\s*(?:3|three)\b/, "light3"],
  [/\b(?:ceiling|main)\s+light\b/, "light1"],
  [/\b(?:desk|lamp)\b/, "light2"],
  [/\b(?:ambient|accent)\b/, "light3"],
  [/\bfan\b/, "fan"],
];

const ALL_LIGHTS = /\b(?:all\s+(?:the\s+)?lights?|the\s+lights|lights)\b/;

/** Normalise a device mention ("light 2", "lamp", "all lights", "the fan"). */
export function normalizeDevice(text: string): DeviceName | "all_lights" | undefined {
  const value = text.toLowerCase();
  // A specific device always wins over the generic "lights" word.
  for (const [pattern, device] of DEVICE_WORDS) {
    if (pattern.test(value)) return device;
  }
  if (ALL_LIGHTS.test(value)) return "all_lights";
  if (/\blight\b/.test(value)) return "light1";
  return undefined;
}

export function normalizeState(text: string): DeviceState | undefined {
  const value = text.toLowerCase();
  if (/\b(?:turn|switch|put)\s+(?:it\s+)?on\b|\benable\b|\bactivate\b|\bons?\b/.test(value)) {
    if (/\b(?:turn|switch|put)\s+(?:it\s+)?on\b|\benable\b|\bactivate\b/.test(value)) return "ON";
  }
  if (/\b(?:turn|switch|put)\s+(?:it\s+)?off\b|\bdisable\b|\bdeactivate\b|\boff\b/.test(value)) return "OFF";
  return undefined;
}

export function detectSensor(text: string): SensorType | undefined {
  const value = text.toLowerCase();
  if (/temperature|\btemp\b|how (?:hot|cold|warm)/.test(value)) return "temperature";
  if (/humidity|humid|how damp/.test(value)) return "humidity";
  if (/brightness|lux|how bright|light level/.test(value)) return "brightness";
  if (/occupancy|occupied|empty|anyone|someone|somebody|people|presence/.test(value)) return "occupancy";
  if (/distance|far away|how far/.test(value)) return "distance";
  return undefined;
}

export function detectPeriod(text: string): string {
  const value = text.toLowerCase();
  if (/yesterday/.test(value)) return "yesterday";
  if (/last week|7 days|seven days/.test(value)) return "last_7_days";
  if (/last (?:24|twenty[- ]four) hours|last day|past day/.test(value)) return "last_24_hours";
  if (/last hour|past hour/.test(value)) return "last_hour";
  if (/today|tonight|this morning|this afternoon|this evening/.test(value)) return "today";
  return "last_hour";
}

function askForAutomationCondition(): ParsedRule | null {
  return null;
}

interface BlinkRequest {
  device?: DeviceName | "all_lights";
  cycles: number;
  on_ms: number;
  off_ms: number;
}

/** Detect "blink/flash X N times" and "on for 1s then off for 1s" sequences. */
function parseBlinkRequest(text: string): BlinkRequest | null {
  const blinkWord = /\b(?:blink|blinking|flash|flashing|pulse|pulsing|strobe|flicker)\b/;
  const sequencePhrase = /\bturn\b.*\bon\b.*\bthen\b.*\b(?:off|of)\b/;
  if (!blinkWord.test(text) && !sequencePhrase.test(text)) return null;

  let cycles: number | undefined;
  const times = /(\d+)\s*(?:times|x)\b/.exec(text);
  if (times) cycles = Number.parseInt(times[1] ?? "", 10);
  if (/\btwice\b/.test(text)) cycles = 2;
  if (/\bthrice\b/.test(text)) cycles = 3;
  if (/\bonce\b/.test(text)) cycles = 1;

  const parseMs = (pattern: RegExp): number | undefined => {
    const match = pattern.exec(text);
    if (!match) return undefined;
    const value = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(value)) return undefined;
    const unit = match[2] ?? "s";
    const ms = unit.startsWith("ms") ? value : value * 1000;
    return Math.min(10_000, Math.max(250, ms));
  };
  const onMs =
    parseMs(/\bon\b[^.]*?(\d+)\s*(ms|milliseconds?|seconds?|secs?|s)\b/) ??
    parseMs(/(\d+)\s*(ms|milliseconds?|seconds?|secs?|s)\s*on\b/) ??
    1000;
  const offMs =
    parseMs(/\boff\b[^.]*?(\d+)\s*(ms|milliseconds?|seconds?|secs?|s)\b/) ?? onMs;

  const total = /(?:for|next)\s+(\d+)\s*(?:seconds?|secs?|s)\b/.exec(text);
  if (cycles === undefined) {
    if (total) {
      cycles = Math.max(1, Math.round((Number.parseInt(total[1] ?? "2", 10) * 1000) / (onMs + offMs)));
    } else {
      cycles = 3;
    }
  }

  return {
    device: normalizeDevice(text) ?? "all_lights",
    cycles: Math.min(20, Math.max(1, cycles)),
    on_ms: onMs,
    off_ms: offMs,
  };
}

/** Deterministic intent parser. */
export function parseIntentFallback(rawText: string): ParsedIntent {
  const text = rawText.toLowerCase().trim();
  const device = normalizeDevice(text);
  const state = normalizeState(text);
  const sensor = detectSensor(text);

  if (/^(?:why|how come)\b|\bwhy did\b|\bwhy was\b|\bwhy is\b|\bexplain\b|\breason\b/.test(text)) {
    return {
      intent: "EXPLAIN_ACTION",
      confidence: 0.85,
      device,
      reply: "Let me check the recorded events.",
    };
  }

  if (/\b(?:what happened|activity|history|what did i do|when did)\b/.test(text) || /how many times/.test(text)) {
    return {
      intent: "QUERY_HISTORY",
      confidence: 0.8,
      device,
      period: detectPeriod(text),
      reply: "Checking the room activity.",
    };
  }

  const blink = parseBlinkRequest(text);
  if (blink) {
    return {
      intent: "TIMED_EFFECT",
      confidence: 0.85,
      device: blink.device,
      effect_mode: "blink",
      cycles: blink.cycles,
      on_ms: blink.on_ms,
      off_ms: blink.off_ms,
      restore: true,
      reply: `Blinking ${blink.device === "all_lights" ? "all the lights" : blink.device} ${blink.cycles} time${blink.cycles === 1 ? "" : "s"}.`,
    };
  }

  if (/\b(?:when|whenever|if|every time|each time)\b/.test(text) || /\b(?:automation|rule)\b/.test(text)) {
    if (state) {
      return {
        intent: "CREATE_AUTOMATION",
        confidence: 0.8,
        device,
        reply: "I'll set up that automation.",
      };
    }
  }

  if (device && state) {
    return {
      intent: "DEVICE_CONTROL",
      confidence: 0.95,
      device,
      state,
      reply: `${state === "ON" ? "Turning on" : "Turning off"} ${device === "all_lights" ? "all the lights" : device}.`,
    };
  }

  if (sensor && /\b(?:what|whats|what's|how|current|now|is|are|give|check|read)\b/.test(text)) {
    return {
      intent: "QUERY_SENSOR",
      confidence: 0.9,
      sensor,
      reply: "Let me check the sensor.",
    };
  }

  if (state) {
    return {
      intent: "DEVICE_CONTROL",
      confidence: 0.75,
      device: device ?? "all_lights",
      state,
      reply: `${state === "ON" ? "Turning on" : "Turning off"} the lights.`,
    };
  }

  if (sensor) {
    return {
      intent: "QUERY_SENSOR",
      confidence: 0.75,
      sensor,
      reply: "Let me check the sensor.",
    };
  }

  return {
    intent: "UNKNOWN",
    confidence: 0.3,
    reply: "I can switch the lights or fan, read the sensors, create automations, or explain why something happened.",
  };
}

function parseDurationSeconds(text: string, fallback: number): number {
  const match = /(\d+)\s*(seconds?|secs?|minutes?|mins?)/.exec(text);
  if (!match) return fallback;
  const amount = Number.parseInt(match[1] ?? "0", 10);
  if (!Number.isFinite(amount)) return fallback;
  const unit = match[2] ?? "seconds";
  return unit.startsWith("min") ? amount * 60 : amount;
}

/** Deterministic natural-language rule parser. */
export function parseRuleFallback(rawText: string): ParsedRule | null {
  const text = rawText.toLowerCase().trim();
  const state = normalizeState(text) ?? "ON";
  const conditions: ParsedRule["conditions"] = [];

  const target = normalizeDevice(text);

  // occupancy / motion
  const emptyRoom = /\b(?:no one|nobody|empty|no motion|no movement|no occupancy)\b/.test(text);
  const motion =
    /\b(?:someone|somebody|motion|movement|enters?|entered|present|occupancy|walks? in)\b/.test(text) && !emptyRoom;
  if (motion) {
    conditions.push({ sensor_type: "occupancy", operator: "=", value: "true", duration_seconds: 0, logic: "all" });
  } else if (emptyRoom) {
    conditions.push({
      sensor_type: "occupancy",
      operator: "=",
      value: "false",
      duration_seconds: parseDurationSeconds(text, 60),
      logic: "all",
    });
  }

  // brightness
  if (/\b(?:dark|dim|low light|dimly)\b/.test(text)) {
    const explicit = /(?:below|under|less than)\s*(\d+)/.exec(text);
    conditions.push({
      sensor_type: "brightness",
      operator: "<",
      value: explicit?.[1] ?? "100",
      duration_seconds: 0,
      logic: "all",
    });
  } else if (/\b(?:bright|sunny|daylight)\b/.test(text)) {
    conditions.push({ sensor_type: "brightness", operator: ">", value: "300", duration_seconds: 0, logic: "all" });
  }

  // temperature
  const tempAbove = /(?:above|over|hotter than|warmer than|exceeds?|more than)\s*(\d+(?:\.\d+)?)/.exec(text);
  const tempBelow = /(?:below|under|colder than|cooler than|less than)\s*(\d+(?:\.\d+)?)/.exec(text);
  if (/\btemperature|degrees?\b/.test(text) && tempAbove) {
    conditions.push({
      sensor_type: "temperature",
      operator: ">",
      value: tempAbove[1] ?? "30",
      duration_seconds: 0,
      logic: "all",
    });
  } else if (/\btemperature|degrees?\b/.test(text) && tempBelow) {
    conditions.push({
      sensor_type: "temperature",
      operator: "<",
      value: tempBelow[1] ?? "27",
      duration_seconds: 0,
      logic: "all",
    });
  }

  // humidity
  const humidity = /humidity\s*(?:above|over|below|under)\s*(\d+)/.exec(text);
  if (humidity) {
    const above = /humidity\s*(?:above|over)/.test(text);
    conditions.push({
      sensor_type: "humidity",
      operator: above ? ">" : "<",
      value: humidity[1] ?? "60",
      duration_seconds: 0,
      logic: "all",
    });
  }

  if (conditions.length === 0) {
    return askForAutomationCondition();
  }

  const actionDevice: DeviceName | undefined =
    target === "all_lights" ? undefined : (target ?? "light1");
  const actionGroup = target === "all_lights" ? "all_lights" : undefined;
  const targetLabel = actionGroup ? "all lights" : (actionDevice ?? "light1");
  const conditionLabel = conditions
    .map((condition) => {
      const sensor = condition.sensor_type;
      if (sensor === "occupancy") {
        return condition.value === "true" ? "motion is detected" : "the room is empty";
      }
      if (sensor === "brightness") {
        return condition.operator === "<"
          ? `it is dark (brightness below ${condition.value} ADC)`
          : `it is bright (brightness above ${condition.value} ADC)`;
      }
      if (sensor === "temperature") {
        return `temperature is ${condition.operator === "<" ? "below" : "above"} ${condition.value} °C`;
      }
      if (sensor === "humidity") {
        return `humidity is ${condition.operator === "<" ? "below" : "above"} ${condition.value} %`;
      }
      return `${sensor} is ${condition.operator === "<" ? "below" : "above"} ${condition.value}`;
    })
    .join(" and ");
  // Short, readable name; the full conditions are in the description.
  const shortLabel = conditions
    .map((condition) => {
      if (condition.sensor_type === "occupancy") {
        return condition.value === "true" ? "motion" : "empty room";
      }
      if (condition.sensor_type === "brightness") {
        return condition.operator === "<" ? "dark" : "bright";
      }
      if (condition.sensor_type === "temperature") {
        return condition.operator === "<" ? "cold" : "hot";
      }
      if (condition.sensor_type === "humidity") {
        return condition.operator === "<" ? "dry" : "humid";
      }
      return condition.sensor_type;
    })
    .join(" and ");
  const ruleName = `${state === "ON" ? "Turn on" : "Turn off"} ${targetLabel} when ${shortLabel}`.slice(0, 90);

  return {
    rule_name: ruleName,
    description: `${state === "ON" ? "Turn on" : "Turn off"} ${targetLabel} when ${conditionLabel}.`,
    action_device: actionDevice,
    action_group: actionGroup,
    action_state: state,
    conditions,
  };
}
