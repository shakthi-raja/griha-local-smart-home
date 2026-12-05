import type { AssistantIntentDto, ExplainEvidenceDto } from "./domain";

/**
 * Streaming contract for progressive AI responses.
 *
 * The dashboard consumes these events over Server-Sent Events (SSE) so the
 * user sees grounded content immediately and the local model's refinement as it
 * is generated, instead of staring at a spinner for 5-20 s.
 *
 * Wire format:
 *
 *   event: <type>
 *   data: <json payload>
 *   <blank line>
 *
 * The non-streaming endpoints (`POST /api/explain`, `POST /api/assistant/intent`)
 * remain the source of truth and must keep working exactly as before.
 */

/** Phases reported while an explanation is being produced. */
export type ExplainPhase = "collecting-evidence" | "generating" | "refining";

export type ExplainStreamEvent =
  | { type: "phase"; phase: ExplainPhase }
  | {
      type: "deterministic";
      answer: string;
      source: "fallback";
      evidence: ExplainEvidenceDto;
      latency_ms: number;
    }
  | { type: "token"; text: string }
  | {
      type: "final";
      answer: string;
      source: "llm" | "fallback";
      latency_ms: number;
      /** True when the final answer came from the server-side explanation cache. */
      cached: boolean;
    }
  | { type: "error"; message: string };

/** Phases reported while the assistant understands and executes an utterance. */
export type AssistantPhase = "understanding" | "executing" | "explaining";

export type AssistantStreamEvent =
  | { type: "accepted"; text: string }
  | { type: "phase"; phase: AssistantPhase }
  /** Conversational replies stream token by token before the final `reply`. */
  | { type: "token"; text: string }
  | { type: "reply"; reply: AssistantIntentDto; latency_ms: number }
  | { type: "error"; message: string };

/** Headers every SSE response must set (disables proxy buffering). */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};
