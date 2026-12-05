import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root (backend/src -> repo root). */
export const REPO_ROOT = path.resolve(here, "../..");

// Load the single shared .env at the repository root (shared with docker compose).
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.string().default("info"),
  TZ: z.string().default("Asia/Kolkata"),

  API_HOST: z.string().default("0.0.0.0"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  ROOM: z.string().default("room1"),

  MQTT_HOST: z.string().default("127.0.0.1"),
  MQTT_PORT: z.coerce.number().int().default(1883),
  MQTT_BACKEND_USER: z.string().default("backend"),
  MQTT_BACKEND_PASSWORD: z.string().min(1),

  MYSQL_HOST: z.string().default("127.0.0.1"),
  MYSQL_PORT: z.coerce.number().int().default(3307),
  MYSQL_DATABASE: z.string().default("smarthome"),
  MYSQL_USER: z.string().default("smarthome"),
  MYSQL_PASSWORD: z.string().min(1),

  INFLUX_URL: z.string().default("http://127.0.0.1:8086"),
  INFLUX_TOKEN: z.string().min(1),
  INFLUX_ORG: z.string().default("smarthome"),
  INFLUX_BUCKET: z.string().default("smarthome"),

  SENSOR_STALE_SECONDS: z.coerce.number().int().default(300),
  COMMAND_TIMEOUT_SECONDS: z.coerce.number().int().default(3),
  /** A board with no heartbeat for this long is marked offline (catches LWT misses). */
  BOARD_STALE_SECONDS: z.coerce.number().int().default(75),
  BOARD_SWEEP_INTERVAL_MS: z.coerce.number().int().default(15_000),
  RULE_RELOAD_INTERVAL_MS: z.coerce.number().int().default(5000),
  RULE_TICK_INTERVAL_MS: z.coerce.number().int().default(5000),
  ACTION_SWEEP_INTERVAL_MS: z.coerce.number().int().default(3000),
  OVERRIDE_MINUTES: z.coerce.number().int().default(10),

  /** MySQL/Influx data retention. Dev seeds are recent, so 90d keeps them all. */
  RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  RETENTION_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).default(6 * 60 * 60 * 1000),
  /** Bucket retention applied by scripts/influx-retention.sh (0 = keep forever). */
  INFLUX_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),

  OLLAMA_URL: z.string().default("http://127.0.0.1:11434"),
  /** Higher-quality model for explanations and rule parsing. */
  OLLAMA_MODEL: z.string().default("qwen2.5:3b-instruct"),
  /**
   * Small, fast model for interactive intent parsing and chat. On CPU-only
   * hardware the 3B model generates ~4-6 tokens/s, which makes short replies
   * feel broken; the 1.5B model is roughly 3x faster and is enough for the
   * constrained intent schema.
   */
  OLLAMA_FAST_MODEL: z.string().default("qwen2.5:1.5b-instruct"),
  /**
   * Model used for grounded explanations. Defaults to the fast model: Ollama
   * keeps one model loaded (OLLAMA_MAX_LOADED_MODELS=1), so sharing it avoids
   * a multi-second model swap between a chat turn and an explanation.
   */
  OLLAMA_EXPLAIN_MODEL: z.string().default("qwen2.5:1.5b-instruct"),
  /**
   * CPU threads per generation. Measured on the i3-1115G4 (2 cores / 4
   * threads): 3 threads generate ~15% faster than 4 and leave headroom for
   * the backend and whisper.cpp. Every call must use the same value - a
   * change makes Ollama reload the model.
   */
  OLLAMA_NUM_THREAD: z.coerce.number().int().min(1).max(64).default(3),
  LLM_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true" || v === "1"),
  /** auto = use the LLM with deterministic fallback; llm = LLM only; fallback = deterministic only */
  LLM_MODE: z.enum(["auto", "llm", "fallback"]).default("auto"),
  /** Instant deterministic handling for simple commands/queries (LLM for complex language) */
  LLM_FAST_PATH: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() === "true" || v === "1"),
  /**
   * Minimum LLM confidence for executing a command/scene/timer. Below this the
   * assistant asks a clarifying question instead of acting on a guess.
   * 0 (default) disables the gate: the validated parser is trusted to act.
   */
  LLM_MIN_ACTION_CONFIDENCE: z.coerce.number().min(0).max(1).default(0),
  /** Hard deadline for one interactive intent call (fail fast to the parser). */
  LLM_INTENT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(12_000),
  /** Hard deadline for one conversational reply. */
  LLM_CHAT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(12_000),
  STT_SCRIPT: z.string().default("scripts/stt.sh"),
  TTS_SCRIPT: z.string().default("scripts/tts.sh"),
  VOICE_TIMEOUT_MS: z.coerce.number().int().default(60_000),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  console.error("\nHint: run ./scripts/bootstrap.sh first (it creates .env).");
  process.exit(1);
}

export const config = {
  ...parsed.data,
  REPO_ROOT,
  ENV_FILE: path.join(REPO_ROOT, ".env"),
} as const;

export type AppConfig = typeof config;
