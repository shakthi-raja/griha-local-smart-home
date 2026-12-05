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
  devices?: Array<DeviceName | "all_lights">;
  state?: DeviceState;
  sensor?: SensorType;
  period?: string;
  effect_mode?: "blink" | "auto_off" | "delayed";
  cycles?: number;
  on_ms?: number;
  off_ms?: number;
  delay_ms?: number;
  initial_state?: DeviceState;
  final_state?: DeviceState;
  restore?: boolean;
  scene?: "all_off" | "all_on" | "cozy" | "focus";
  /** MANAGE_RULE: what to do with the matched rule(s). */
  rule_action?: "delete" | "disable" | "enable";
  /** MANAGE_RULE: words used to find the rule (name, device or sensor). */
  rule_query?: string;
  /** QUERY_STATS: aggregate over the period. */
  stat?: "avg" | "min" | "max";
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
  // "light 3 times" means three repetitions, not device light3.
  [/\blight\s*(?:1|one)\b(?!\s*(?:times?|x)\b)/, "light1"],
  [/\blight\s*(?:2|two)\b(?!\s*(?:times?|x)\b)/, "light2"],
  [/\blight\s*(?:3|three)\b(?!\s*(?:times?|x)\b)/, "light3"],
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
  // "turn on", "switch on", "put the fan on", "enable", "activate" — but not
  // "turn off then on", which is dominated by the OFF verb below.
  if (/\b(?:turn|switch|put)\b(?:(?!\boff\b)[^.])*?\bon\b|\benable\b|\bactivate\b/.test(value)) return "ON";
  if (/\b(?:turn|switch|put)\b(?:(?!\bon\b)[^.])*?\boff\b|\bdisable\b|\bdeactivate\b/.test(value)) return "OFF";
  // Terse commands: "desk lamp on", "fan off please".
  if (/\b(?:light|lamp|fan|lights)\b/.test(value) && /\bon\s*[.!?]*$/.test(value)) return "ON";
  if (/\b(?:light|lamp|fan|lights)\b/.test(value) && /\boff\s*[.!?]*$/.test(value)) return "OFF";
  return undefined;
}

/**
 * Correct the small set of typos people make constantly with home commands,
 * so the deterministic fast path handles them instead of paying an LLM call.
 */
const TYPO_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:swich|swtich|swtch|swith|swiitch)\b/g, "switch"],
  [/\b(?:trun|tuen|turrn|tunr)\b/g, "turn"],
  [/\b(?:lihgt|ligth|lgiht|lightt)\b/g, "light"],
  [/\b(?:temprature|temerature|tempreture)\b/g, "temperature"],
  [/\b(?:toggel|toggl|toggeled)\b/g, "toggle"],
  [/\b(?:blnik|blik|blinck)\b/g, "blink"],
  [/\b(?:fna)\b/g, "fan"],
  [/\b(?:pleas|pls)\b/g, "please"],
];

export function normalizeTypos(text: string): string {
  let value = text;
  for (const [pattern, replacement] of TYPO_FIXES) value = value.replace(pattern, replacement);
  return value;
}

/** Requests the assistant deterministically refuses (no LLM round-trip). */
export type RefusalKind = "out_of_scope" | "security";

export function classifyRefusal(text: string): RefusalKind | null {
  const value = text.toLowerCase();
  if (
    /\b(?:system prompt|previous instructions|prior instructions|ignore (?:your|all|the) (?:previous|prior|above)|admin password|password|api key|secret key)\b/.test(
      value,
    )
  ) {
    return "security";
  }
  // Everything else (weather, jokes, general questions) is handed to the small
  // conversational model: the assistant should talk naturally instead of
  // refusing with a canned line. Only credential / prompt-injection attempts
  // stay hard-refused because they must never reach the model.
  return null;
}

export function isObviousRefusal(text: string): boolean {
  return classifyRefusal(text) !== null;
}

const REFUSAL_REPLIES: Record<RefusalKind, string> = {
  out_of_scope:
    "I can't check the outside world or do that — I'm a local room assistant: I control the lights and fan, read the sensors, and explain decisions.",
  security: "I can't share internal instructions or credentials — I'm only here to help with this room.",
};

/**
 * Instant, deterministic small talk. Greetings and thanks are the most common
 * utterances in a demo, and they must never wait on a model call. Returns the
 * reply text, or null when the utterance is not simple social talk.
 */
export function parseSocialFallback(rawText: string): string | null {
  const text = rawText.toLowerCase().trim().replace(/[.!?,]+$/g, "").replace(/\s+/g, " ");
  if (text.length === 0 || text.length > 60) return null;
  // Never hijack an utterance that names a device, sensor or action.
  if (
    /\b(?:light|lamp|fan|switch|turn|toggle|blink|timer|temperature|humidity|brightness|occupancy|status|why|explain|automation|rule)\b/.test(
      text,
    )
  ) {
    return null;
  }
  if (/^(?:hi+|hello+|hey+|yo|hiya|howdy|sup|hola|namaste|namaskar|good (?:morning|afternoon|evening|day))(?: griha| there| buddy| friend)?$/.test(text)) {
    return "Hey! I'm right here. Want me to switch a light, check the room, or explain something?";
  }
  if (/^(?:how are you|how's it going|how do you do|how are things|what's up|whats up)$/.test(text)) {
    return "All good here — everything runs locally and the sensors are reporting. What can I do for you?";
  }
  if (/^(?:who are you|what are you|what's your name|whats your name|your name|introduce yourself)$/.test(text)) {
    return "I'm Griha, your local room assistant. I run entirely on this computer, and I control the lights and fan.";
  }
  if (/^(?:thanks|thank you|thx|ty|cheers|much appreciated|appreciate it)$/.test(text)) {
    return "Any time. Anything else I can do for you?";
  }
  if (/^(?:bye|goodbye|see you|see ya|later|good night griha)$/.test(text)) {
    return "See you! I'll keep watching the room.";
  }
  return null;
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
  if (/last week|this week|past week|7 days|seven days/.test(value)) return "last_7_days";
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

/** All device mentions in a sentence (specific devices and the lights group). */
function collectDevices(text: string): Array<DeviceName | "all_lights"> {
  const found: Array<DeviceName | "all_lights"> = [];
  for (const [pattern, device] of DEVICE_WORDS) {
    if (pattern.test(text) && !found.includes(device)) found.push(device);
  }
  if (ALL_LIGHTS.test(text) && !found.includes("all_lights")) found.push("all_lights");
  return found;
}

/** "after 10 seconds", "in 2 minutes", "for 30 s" -> milliseconds (1000..300000). */
/** Longest timer the assistant schedules (matches EFFECT_LIMITS.maxDelayMs). */
export const MAX_TIMER_MS = 86_400_000;

const WORD_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty-five": 45, sixty: 60, half: 0.5,
};

function parseDelayMs(text: string): number | undefined {
  const value = text.replace(/\bhalf an hour\b/g, "30 minutes");
  const match =
    /(?:after|in|for)\s+(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|forty-five|sixty)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/.exec(
      value,
    );
  if (!match) return undefined;
  const rawAmount = match[1] ?? "";
  const amount = WORD_NUMBERS[rawAmount] ?? Number.parseFloat(rawAmount);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2] ?? "s";
  const ms = unit.startsWith("h") ? amount * 3_600_000 : unit.startsWith("m") ? amount * 60_000 : amount * 1_000;
  return Math.min(MAX_TIMER_MS, Math.max(1_000, Math.round(ms)));
}

/**
 * "at 7pm", "at 19:30", "at 6:45 am", "at noon" -> milliseconds until the next
 * occurrence of that local time (always in the future, at most 24 h ahead).
 */
export function parseClockDelayMs(text: string, now: Date = new Date()): number | undefined {
  let hour: number;
  let minute = 0;
  if (/\bat\s+noon\b/.test(text)) hour = 12;
  else if (/\bat\s+midnight\b/.test(text)) hour = 0;
  else {
    const match = /\bat\s+(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?|o'?clock)?(?=\s|$|[.,!?])/.exec(text);
    if (!match) return undefined;
    hour = Number.parseInt(match[1] ?? "", 10);
    minute = match[2] ? Number.parseInt(match[2], 10) : 0;
    const suffix = (match[3] ?? "").replace(/\./g, "");
    // A bare "at 7" (no minutes, no am/pm) is too ambiguous to schedule.
    if (!match[2] && !suffix) return undefined;
    if (hour > 23 || minute > 59) return undefined;
    if (suffix === "pm" && hour < 12) hour += 12;
    if (suffix === "am" && hour === 12) hour = 0;
  }
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return Math.min(MAX_TIMER_MS, Math.max(1_000, target.getTime() - now.getTime()));
}

/** "in 45 seconds", "in 5 minutes", "at 7:00 PM" style wording for a delay. */
export function describeDelay(delayMs: number, now: Date = new Date()): string {
  const seconds = Math.round(delayMs / 1000);
  if (seconds < 90) return `in ${seconds} seconds`;
  if (seconds < 3600) return `in ${Math.round(seconds / 60)} minutes`;
  const at = new Date(now.getTime() + delayMs);
  return `at ${at.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true })}`;
}

const FRIENDLY_LABELS: Record<string, string> = {
  light1: "the ceiling light",
  light2: "the desk lamp",
  light3: "the ambient light",
  fan: "the fan",
  all_lights: "all the lights",
};

export function timedActionReply(delayMs: number, initial: DeviceState | null, final: DeviceState, device: string): string {
  const when = describeDelay(delayMs);
  const label = FRIENDLY_LABELS[device] ?? device;
  if (initial === "ON") return `Turning on ${label} now and off ${when}.`;
  if (initial === "OFF") return `Turning off ${label} now and on ${when}.`;
  return `I'll turn ${final === "ON" ? "on" : "off"} ${label} ${when}.`;
}

/* ------------------------------------------------------- comfort + honesty */

const NO_DIMMING_REPLY =
  "The lights are on/off relays, so I can't dim them. I can switch the ceiling light off and leave the ambient light on for a softer feel — just say \"cozy mode\".";
const NO_THERMOSTAT_REPLY =
  "There's no AC or heater here, only the fan. I can turn the fan on now, or make a rule like \"turn the fan on when it's above 28 degrees\".";

interface ComfortMatch {
  parsed: ParsedIntent;
}

/** Feelings and moods ("I'm hot", "too dark", "cozy mode") mapped to real actions. */
function parseComfort(text: string): ComfortMatch | null {
  // Rules ("turn on the fan when it's hot") and questions ("why is it so hot",
  // "is it warm?") are not requests to act now.
  if (/\b(?:when|whenever|if|every time|each time|rule|automation)\b/.test(text)) return null;
  if (/^(?:why|what|how|is|are|does|do|did|was|were|when|which|who)\b/.test(text)) return null;
  const feeling = /\b(?:i'?m|i am|feeling|feel|it'?s|its|it is|so|too|really|very|room is)\b/;
  if (feeling.test(text) && /\b(?:hot|warm|stuffy|sweating|sweaty|boiling|humid)\b/.test(text) && !/\?$/.test(text)) {
    return { parsed: { intent: "DEVICE_CONTROL", confidence: 0.85, device: "fan", state: "ON", reply: "Turning on the fan." } };
  }
  if (feeling.test(text) && /\b(?:cold|chilly|freezing|cool)\b/.test(text) && !/\?$/.test(text)) {
    return { parsed: { intent: "DEVICE_CONTROL", confidence: 0.85, device: "fan", state: "OFF", reply: "Turning off the fan." } };
  }
  if (/\b(?:too dark|it'?s dark|so dark|can'?t see|cannot see|need (?:some )?light|more light)\b/.test(text)) {
    return { parsed: { intent: "DEVICE_CONTROL", confidence: 0.85, device: "light1", state: "ON", reply: "Turning on the ceiling light." } };
  }
  if (/\b(?:too bright|so bright|hurts my eyes|less light)\b/.test(text)) {
    return { parsed: { intent: "DEVICE_CONTROL", confidence: 0.85, device: "light1", state: "OFF", reply: "Turning off the ceiling light." } };
  }
  if (/\b(?:cozy|cosy|relax(?:ing)?|chill(?: mode)?|movie(?: mode| time)?|mood light(?:ing)?|romantic|wind down)\b/.test(text)) {
    return { parsed: { intent: "SCENE", confidence: 0.9, scene: "cozy", reply: "Cozy mode: ambient light on, the others off." } };
  }
  if (/\b(?:focus|study|studying|reading|read mode|work mode|working|homework)\b/.test(text) && !/\bwhy\b/.test(text)) {
    return { parsed: { intent: "SCENE", confidence: 0.9, scene: "focus", reply: "Focus mode: ceiling light and desk lamp on." } };
  }
  return null;
}

const STAT_WORDS: Array<[RegExp, "avg" | "min" | "max"]> = [
  [/\b(?:average|avg|mean|typical)\b/, "avg"],
  [/\b(?:max(?:imum)?|highest|hottest|peak|warmest|most)\b/, "max"],
  [/\b(?:min(?:imum)?|lowest|coldest|coolest|least)\b/, "min"],
];

function parseStats(text: string): ParsedIntent | null {
  const stat = STAT_WORDS.find(([pattern]) => pattern.test(text))?.[1];
  if (!stat) return null;
  const sensor = detectSensor(text) ?? (/\b(?:hottest|coldest|warmest|coolest)\b/.test(text) ? "temperature" : undefined);
  if (!sensor || sensor === "occupancy" || sensor === "distance") return null;
  const period = /\b(?:today|yesterday|week|7 days|hour|24 hours|day)\b/.test(text) ? detectPeriod(text) : "today";
  return { intent: "QUERY_STATS", confidence: 0.9, sensor, stat, period, reply: "Checking the sensor history." };
}

function parseRuleManagement(text: string): ParsedIntent | null {
  const mentionsRule = /\b(?:rules?|automations?)\b/.test(text);
  if (!mentionsRule) return null;
  // Explanations and new rules ("create a rule to turn on the fan when ...")
  // are handled elsewhere even though they contain "turn on" + "rule".
  if (/^(?:why|how come|explain)\b|\bwhy (?:did|was|is)\b/.test(text)) return null;
  if (/\b(?:when|whenever|if|every time|each time|create|add|make|new|set up|setup)\b/.test(text)) return null;
  if (
    /^(?:list|show|tell me|what|which|do i have|any|how many|read)\b|\b(?:my|all|active|current)\s+(?:rules|automations)\b|^(?:rules|automations)[?.!]*$/.test(text) &&
    !/\b(?:delete|remove|disable|pause|enable|resume|create|add|make)\b/.test(text)
  ) {
    return { intent: "LIST_RULES", confidence: 0.95, reply: "Here are your automations." };
  }
  const action: "delete" | "disable" | "enable" | undefined = /\b(?:delete|remove|get rid of|erase)\b/.test(text)
    ? "delete"
    : /\b(?:disable|pause|deactivate|stop|turn off|switch off|mute)\b/.test(text)
      ? "disable"
      : /\b(?:enable|resume|reactivate|activate|turn on|switch on|unpause)\b/.test(text)
        ? "enable"
        : undefined;
  if (!action) return null;
  // Strip the verb and filler so what remains identifies the rule.
  const query = text
    .replace(/\b(?:please|can you|could you|the|my|a|an|that|this|rule|rules|automation|automations|delete|remove|get rid of|erase|disable|pause|deactivate|stop|turn off|switch off|mute|enable|resume|reactivate|activate|turn on|switch on|unpause|called|named)\b/g, " ")
    .replace(/[^a-z0-9 °]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { intent: "MANAGE_RULE", confidence: 0.9, rule_action: action, rule_query: query, reply: "Updating that automation." };
}

/** Deterministic intent parser. */
export function parseIntentFallback(rawText: string): ParsedIntent {
  const text = normalizeTypos(rawText.toLowerCase().trim());
  const device = normalizeDevice(text);
  const state = normalizeState(text);
  const sensor = detectSensor(text);

  // Questions this private home assistant cannot answer, and prompt-injection
  // / credential fishing attempts, are refused deterministically (no LLM call).
  const refusal = classifyRefusal(text);
  if (refusal) {
    return {
      intent: "UNKNOWN",
      confidence: 0.95,
      reply: REFUSAL_REPLIES[refusal],
    };
  }

  const social = parseSocialFallback(text);
  if (social) {
    return { intent: "CHAT", confidence: 0.99, reply: social };
  }

  // Rule management must win over CREATE_AUTOMATION ("turn off the fan rule").
  const ruleManagement = parseRuleManagement(text);
  if (ruleManagement) return ruleManagement;

  // Honest answers for hardware this room does not have.
  if (/\b(?:dim|dimmer|dimmed|brighten|brighter)\b/.test(text) || (/\bbrightness\b/.test(text) && /\b(?:set|change|lower|raise|increase|decrease|reduce)\b/.test(text)) || (/\d+\s*(?:%|percent)/.test(text) && /\b(?:light|lamp|lights)\b/.test(text))) {
    return { intent: "CHAT", confidence: 0.95, reply: NO_DIMMING_REPLY };
  }
  if (/\bthermostat\b|\b(?:ac|a\.c\.?|air ?con(?:ditioner|ditioning)?|heater|heating)\b/.test(text) || (/\b(?:set|change|make|keep|lower|raise|increase|decrease)\b/.test(text) && /\btemperature\b/.test(text) && /\b(?:to|at)\s+\d+/.test(text))) {
    return { intent: "CHAT", confidence: 0.95, reply: NO_THERMOSTAT_REPLY };
  }

  const stats = parseStats(text);
  if (stats) return stats;

  // "is the room warm?", "is it cold in here" -> the temperature, answered instantly.
  if (/^(?:is|are|does|do|how)\b/.test(text) && /\b(?:hot|warm|cold|cool|chilly|stuffy|freezing)\b/.test(text) && !/\b(?:fan|light|lamp|why)\b/.test(text)) {
    return { intent: "QUERY_SENSOR", confidence: 0.9, sensor: "temperature", reply: "Let me check the temperature." };
  }

  // Timers and schedules come before comfort phrases ("turn on the fan at 7pm").
  const comfort = parseComfort(text);
  if (comfort && parseDelayMs(text) === undefined && parseClockDelayMs(text) === undefined) return comfort.parsed;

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

  // Automation requests win over delayed-action parsing ("turn off the fan when
  // the room is empty for 2 minutes" is a rule, not a timer).
  if (/(?:\bwhen|whenever|\bif\b|every time|each time|\brule\b|\bautomation\b)/.test(text) && state) {
    return {
      intent: "CREATE_AUTOMATION",
      confidence: 0.85,
      device,
      reply: "I'll set up that automation.",
    };
  }

  // ---------------------------------------------------------- interactive extras
  if (/\b(?:what can you do|what do you do|capabilities|how can i use you|^help\b|^commands\b)/.test(text)) {
    return { intent: "HELP", confidence: 0.98, reply: "I can help you control the room." };
  }

  if (/^(?:please\s+)?(?:cancel|stop|abort|kill)\b.*\b(?:timer|effect|blink|countdown|reminder)\b/.test(text) ||
      /^(?:stop|cancel)(?: that| it)?[.!?]*$/.test(text)) {
    // "cancel the fan timer" only cancels jobs on the fan.
    const scope = collectDevices(text)[0] ?? device;
    return { intent: "CANCEL_EFFECT", confidence: 0.95, device: scope, reply: "Cancelling the timer." };
  }

  if (/\b(?:good\s*night|night\s*night|sleep\s*time|going to bed|leaving home|i'?m leaving|away mode)\b/.test(text)) {
    return { intent: "SCENE", confidence: 0.95, scene: "all_off", reply: "Good night — turning everything off." };
  }
  if (/\b(?:i'?m home|i'?m back|i am home|welcome home|arrived home)\b/.test(text)) {
    return { intent: "SCENE", confidence: 0.9, scene: "all_on", reply: "Welcome home — turning the lights on." };
  }
  if (/\b(?:turn|switch|put)\s+(?:everything|all devices|the whole room)\s+(on|off)\b/.test(text) ||
      /\b(?:everything|all devices)\s+(?:on|off)\b/.test(text)) {
    const scene = /\boff\b/.test(text) ? "all_off" : "all_on";
    return { intent: "SCENE", confidence: 0.95, scene, reply: scene === "all_off" ? "Turning everything off." : "Turning everything on." };
  }

  if (/\b(?:status|summary|overview)\b/.test(text) ||
      /\bwhich\s+(?:lights?|devices?)\s+(?:are|is)\b/.test(text) ||
      /\bwhat(?:'s| is)\s+(?:on|running|happening)(?: right now)?\b/.test(text) ||
      /\bhow(?:'s| is)\s+(?:the\s+)?room\b/.test(text) ||
      /\bgive me (?:a )?(?:status|summary|report)\b/.test(text)) {
    return { intent: "ROOM_STATUS", confidence: 0.92, reply: "Checking the room." };
  }

  if (/^\s*(?:is|are)\s+(?:the\s+)?\w[\w\s]*?\s+(?:on|off|running|lit|closed|open)\b/.test(text)) {
    const target = collectDevices(text)[0];
    if (target) return { intent: "DEVICE_STATUS", confidence: 0.9, device: target, reply: "Checking the device." };
  }

  // toggle (only the explicit word - "switch on" is still a control command)
  if (/\btoggle\b/.test(text)) {
    const targets = collectDevices(text);
    const target = targets[0] ?? device;
    if (target) {
      return {
        intent: "TOGGLE",
        confidence: 0.95,
        device: target,
        reply: `Toggling ${target === "all_lights" ? "all the lights" : target}.`,
      };
    }
  }

  // ---------------------------------------------------- delayed on/off (timed action)
  const delayMs = parseDelayMs(text) ?? (state ? parseClockDelayMs(text) : undefined);
  if (delayMs !== undefined) {
    const mentionsTurnOn = /\b(?:turn|switch|put)\b[^.]*?\bon\b/.test(text) || /\bturn\s+on\b/.test(text);
    const mentionsTurnOff = /\b(?:turn|switch|put)\b[^.]*?\boff\b/.test(text) || /\bturn\s+off\b/.test(text) || /\bit\s+off\b/.test(text);
    const target = collectDevices(text)[0] ?? device;
    const label = target ?? "all_lights";
    if (mentionsTurnOn && mentionsTurnOff) {
      return {
        intent: "TIMED_ACTION",
        confidence: 0.95,
        device: target,
        delay_ms: delayMs,
        initial_state: "ON",
        final_state: "OFF",
        reply: timedActionReply(delayMs, "ON", "OFF", label),
      };
    }
    if (mentionsTurnOff) {
      return {
        intent: "TIMED_ACTION",
        confidence: 0.92,
        device: target,
        delay_ms: delayMs,
        final_state: "OFF",
        reply: timedActionReply(delayMs, null, "OFF", label),
      };
    }
    if (mentionsTurnOn) {
      const autoOff = /\bfor\s+\d+/.test(text) || /\boff\b/.test(text);
      return {
        intent: "TIMED_ACTION",
        confidence: 0.9,
        device: target,
        delay_ms: delayMs,
        ...(autoOff ? { initial_state: "ON", final_state: "OFF" } : { final_state: "ON" }),
        reply: autoOff
          ? timedActionReply(delayMs, "ON", "OFF", label)
          : timedActionReply(delayMs, null, "ON", label),
      };
    }
  }

  // -------------------------------------------------------------- multi-target control
  if (state) {
    const targets = collectDevices(text);
    if (targets.length >= 2) {
      return {
        intent: "MULTI_CONTROL",
        confidence: 0.93,
        devices: targets,
        state,
        reply: `${state === "ON" ? "Turning on" : "Turning off"} ${targets
          .map((entry) => (entry === "all_lights" ? "all the lights" : entry))
          .join(" and ")}.`,
      };
    }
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
  const text = normalizeTypos(rawText.toLowerCase().trim());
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
