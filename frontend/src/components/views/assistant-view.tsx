"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type {
  ActionDto,
  AssistantIntentDto,
  AssistantPhase,
  AutomationRuleDto,
  ExplainEvidenceDto,
  ExplainResultDto,
  IntentKind,
} from "@smarthome/shared";
import {
  ArrowRight,
  CircleAlert,
  Ear,
  Gauge,
  Lightbulb,
  Mic,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Volume2,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { api, StreamError, canFallbackFromStream, isStreamAbort, streamAssistant } from "@/lib/api";
import type { Source } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import { MAX_RECORDING_SECONDS, useVoiceRecorder } from "@/lib/use-voice-recorder";
import { Badge, ExecutionBadge, PageHeader, Panel, PanelHeader, Spinner, StatusDot, Switch } from "@/components/ui";
import { ASSISTANT_SUGGESTIONS, DEVICE_LABELS } from "@/lib/mock-data";
import { cn } from "@/lib/format";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  intent?: IntentKind;
  confidence?: number;
  source?: Source;
  actions?: ActionDto[];
  rule?: AutomationRuleDto | null;
  explanation?: ExplainResultDto | null;
}

const INTENT_LABEL: Record<IntentKind, string> = {
  DEVICE_CONTROL: "Device control",
  CREATE_AUTOMATION: "New rule",
  QUERY_SENSOR: "Sensor reading",
  QUERY_HISTORY: "History",
  EXPLAIN_ACTION: "Explanation",
  CHAT: "Chat",
  TIMED_EFFECT: "Timed effect",
  TIMED_ACTION: "Timer",
  MULTI_CONTROL: "Multi-device",
  TOGGLE: "Toggle",
  ROOM_STATUS: "Room status",
  DEVICE_STATUS: "Device status",
  SCENE: "Scene",
  CANCEL_EFFECT: "Cancel timer",
  HELP: "Help",
  LIST_RULES: "Automations",
  MANAGE_RULE: "Rule update",
  QUERY_STATS: "Sensor stats",
  UNKNOWN: "General",
};

const ASSISTANT_PHASE_LABEL: Record<AssistantPhase, string> = {
  understanding: "understanding locally…",
  executing: "executing…",
  explaining: "explaining…",
};

const INITIAL_MESSAGES: ChatMessage[] = [
  {
    id: "welcome",
    role: "assistant",
    text: "Hi! I run on the computer in this room — no cloud. I can switch the lights and the fan, create automation rules, read the sensors, and explain why the room did something. What do you need?",
  },
];

const SPEAK_PREF_KEY = "griha-speak-replies";

/** mm:ss for the recording strip. */
function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, totalSeconds);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const EXECUTION_STATUSES = new Set(["PENDING", "OK", "TIMEOUT", "ERROR"]);

/**
 * Live intents answer with `data.results` (one entry per device) instead of
 * full `ActionDto`s. Render the executed ones as command cards.
 */
function actionsFromResults(raw: unknown): ActionDto[] | undefined {
  const results = (raw as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(results)) return undefined;
  const now = new Date().toISOString();
  const actions: ActionDto[] = [];
  for (const entry of results as Array<Record<string, unknown>>) {
    if (entry?.deduped === true || typeof entry?.device !== "string") continue;
    const status = typeof entry.status === "string" && EXECUTION_STATUSES.has(entry.status) ? entry.status : "PENDING";
    actions.push({
      action_id: typeof entry.action_id === "number" ? entry.action_id : 0,
      command_id: typeof entry.command_id === "string" ? entry.command_id : `cmd_${entry.device}`,
      device: entry.device,
      command: "SET",
      previous_state: null,
      new_state: typeof entry.state === "string" ? entry.state : "ON",
      execution_status: status as ActionDto["execution_status"],
      triggered_by: "llm",
      rule_id: null,
      rule_name: null,
      requested_at: now,
      executed_at: null,
      error_code: typeof entry.error_code === "string" ? entry.error_code : null,
      reason: null,
    });
  }
  return actions.length > 0 ? actions : undefined;
}

function intentFromResult(
  result: AssistantIntentDto,
  utterance: string,
): { actions?: ActionDto[]; rule?: AutomationRuleDto | null; explanation?: ExplainResultDto | null } {
  const data = result.data as
    | {
        actions?: ActionDto[];
        results?: unknown;
        explanation?: ExplainResultDto;
        evidence?: ExplainEvidenceDto;
        explain_source?: "llm" | "fallback";
      }
    | undefined;
  // Prefer the per-device outcomes (groups like all_lights return one per
  // device); fall back to the single action record if that is all we have.
  const actions = data?.actions ?? actionsFromResults(data?.results) ?? (result.action ? [result.action] : undefined);
  let explanation = data?.explanation ?? null;
  if (!explanation && data?.evidence) {
    explanation = {
      question: utterance,
      answer: result.reply,
      evidence: data.evidence,
      source:
        data?.explain_source === "llm" || data?.explain_source === "fallback"
          ? data.explain_source
          : result.source === "llm"
            ? "llm"
            : "fallback",
      latency_ms: result.latency_ms,
    };
  }
  return { actions, rule: result.rule ?? null, explanation };
}

function ModeBadge({ source }: { source: Source | undefined }) {
  if (!source) return null;
  return (
    <span className="flex items-center gap-1.5 text-2xs text-subtle">
      <StatusDot tone={source === "live" ? "sage" : "straw"} />
      {source === "live" ? "live server" : "demo reply"}
    </span>
  );
}

const SESSION_KEY = "griha.assistant.session";

function assistantSessionId(): string {
  try {
    let id = window.sessionStorage.getItem(SESSION_KEY);
    if (!id) {
      id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `session-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
      window.sessionStorage.setItem(SESSION_KEY, id);
    }
    return id;
  } catch {
    return "default-session";
  }
}

export function AssistantView() {
  const [messages, setMessages] = useState<ChatMessage[]>(INITIAL_MESSAGES);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [thinkingSeconds, setThinkingSeconds] = useState(0);
  const [phase, setPhase] = useState<AssistantPhase | null>(null);
  /** Conversational reply text as it streams in (cleared when the final reply lands). */
  const [draftReply, setDraftReply] = useState("");
  const [requestMode, setRequestMode] = useState<"stream" | "fallback">("stream");
  const [speakReplies, setSpeakReplies] = useState(false);
  const [audioState, setAudioState] = useState<"idle" | "requesting" | "playing">("idle");
  const [audioFailed, setAudioFailed] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const speakAbortRef = useRef<AbortController | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const pendingSendRef = useRef<{ text: string; messageId: string } | null>(null);
  const latestQuery = useApiData("assistant-latest", () => api.latestSensors());
  const devicesQuery = useApiData("assistant-devices", () => api.devices());
  const context = latestQuery.data;
  const contextDevices = devicesQuery.data ?? [];

  /* ------------------------------------------------------------- playback */

  const disposeAudio = useCallback(() => {
    speakAbortRef.current?.abort();
    speakAbortRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.onplay = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    audioRef.current = null;
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, []);

  const stopAudio = useCallback(() => {
    disposeAudio();
    setAudioState("idle");
  }, [disposeAudio]);

  /** Synthesise and play one reply through the local Piper endpoint. */
  const speakReply = useCallback(
    async (text: string) => {
      if (!speakReplies) return;
      disposeAudio();
      setAudioFailed(false);
      const controller = new AbortController();
      speakAbortRef.current = controller;
      setAudioState("requesting");
      const outcome = await api.speak(text, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (speakAbortRef.current === controller) speakAbortRef.current = null;
      if (!outcome.ok) {
        setAudioState("idle");
        if (outcome.code !== "cancelled") setAudioFailed(true);
        return;
      }
      const url = URL.createObjectURL(outcome.data.blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onplay = () => setAudioState("playing");
      audio.onended = () => {
        setAudioState("idle");
        disposeAudio();
      };
      audio.onerror = () => {
        setAudioState("idle");
        setAudioFailed(true);
        disposeAudio();
      };
      try {
        await audio.play();
      } catch {
        // Autoplay blocked or unplayable WAV — the text reply is still on screen.
        setAudioState("idle");
        setAudioFailed(true);
        disposeAudio();
      }
    },
    [disposeAudio, speakReplies],
  );

  const toggleSpeakReplies = useCallback(() => {
    const next = !speakReplies;
    setSpeakReplies(next);
    try {
      window.localStorage.setItem(SPEAK_PREF_KEY, next ? "1" : "0");
    } catch {
      // Storage can be unavailable in private mode — the toggle still works.
    }
    if (!next) {
      stopAudio();
      setAudioFailed(false);
    }
  }, [speakReplies, stopAudio]);

  useEffect(() => {
    try {
      setSpeakReplies(window.localStorage.getItem(SPEAK_PREF_KEY) === "1");
    } catch {
      // Ignore unavailable storage.
    }
  }, []);

  useEffect(() => {
    return () => {
      disposeAudio();
    };
  }, [disposeAudio]);

  useEffect(() => {
    return () => {
      const inFlight = streamAbortRef.current;
      streamAbortRef.current = null;
      pendingSendRef.current = null;
      inFlight?.abort();
    };
  }, []);

  /* ----------------------------------------------------------------- chat */

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({ top: element.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, thinking, scrollToBottom]);

  /* Command cards start as PENDING (the device ack arrives shortly after the
     assistant reply) — poll until every card reaches a terminal state. */
  const pendingActionIds = useMemo(() => {
    const ids = new Set<number>();
    for (const message of messages) {
      for (const action of message.actions ?? []) {
        if (action.execution_status === "PENDING" && action.action_id > 0) ids.add(action.action_id);
      }
    }
    return [...ids].sort((a, b) => a - b);
  }, [messages]);
  const pendingKey = pendingActionIds.join(",");

  useEffect(() => {
    if (pendingActionIds.length === 0) return;
    let cancelled = false;
    let attempts = 0;
    const poll = async () => {
      attempts += 1;
      const results = await Promise.all(
        pendingActionIds.map(async (actionId) => {
          const outcome = await api.action(actionId);
          return outcome.data ?? null;
        }),
      );
      if (cancelled) return;
      const updates = new Map(
        results.filter((action): action is ActionDto => action !== null).map((action) => [action.action_id, action]),
      );
      if (updates.size > 0) {
        setMessages((previous) =>
          previous.map((message) =>
            message.actions
              ? {
                  ...message,
                  actions: message.actions.map((action) => updates.get(action.action_id) ?? action),
                }
              : message,
          ),
        );
      }
      if (attempts >= 30) window.clearInterval(timer);
    };
    const timer = window.setInterval(() => void poll(), 1_000);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // Re-run only when the set of still-pending action ids changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey]);

  useEffect(() => {
    if (!thinking) {
      setThinkingSeconds(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setThinkingSeconds(Math.floor((Date.now() - started) / 1_000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [thinking]);

  /** Undo the optimistic send: drop the user bubble and put the text back. */
  const restoreCancelledInput = useCallback((text: string, messageId: string) => {
    setMessages((previous) => previous.filter((message) => message.id !== messageId));
    setInput((previous) => (previous.trim().length > 0 ? previous : text));
  }, []);

  const cancelThinking = useCallback(() => {
    const pending = pendingSendRef.current;
    pendingSendRef.current = null;
    streamAbortRef.current?.abort();
    if (pending) restoreCancelledInput(pending.text, pending.messageId);
    setThinking(false);
    setPhase(null);
  }, [restoreCancelledInput]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || thinking) return;
      const userMessage: ChatMessage = { id: `user-${Date.now()}`, role: "user", text };
      setMessages((previous) => [...previous, userMessage]);
      setInput("");
      stopAudio();
      setAudioFailed(false);
      setThinking(true);
      setPhase(null);
      setDraftReply("");
      setRequestMode("stream");
      const sessionId = assistantSessionId();
      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;
      const pendingSend = { text, messageId: userMessage.id };
      pendingSendRef.current = pendingSend;
      /** Only a Stop press (ref still ours) should restore the composer text. */
      const restoreIfCancelledByUser = (): void => {
        if (streamAbortRef.current === controller) restoreCancelledInput(text, userMessage.id);
      };

      const appendReply = (intent: AssistantIntentDto, source: Source): void => {
        setMessages((previous) => [
          ...previous,
          {
            id: `assistant-${Date.now()}`,
            role: "assistant",
            text: intent.reply,
            intent: intent.intent,
            confidence: intent.confidence,
            source,
            ...intentFromResult(intent, text),
          },
        ]);
        void speakReply(intent.reply);
      };

      try {
        let streamedReply: AssistantIntentDto | null = null;
        let replySource: Source = "live";
        try {
          await streamAssistant(
            { text, session_id: sessionId },
            {
              signal: controller.signal,
              onEvent: (event) => {
                if (controller.signal.aborted) return;
                if (event.type === "phase") setPhase(event.phase);
                else if (event.type === "token") setDraftReply((previous) => previous + event.text);
                else if (event.type === "reply") streamedReply = event.reply;
              },
            },
          );
        } catch (error) {
          if (isStreamAbort(error) || controller.signal.aborted) {
            restoreIfCancelledByUser();
            return;
          }
          if (!canFallbackFromStream(error)) throw error;
          // Backend predates `/assistant/stream`, or the stream broke before the
          // reply: use the blocking endpoint this page has always used.
          setRequestMode("fallback");
          const fallback = await api.assistant(text, sessionId);
          if (controller.signal.aborted) {
            restoreIfCancelledByUser();
            return;
          }
          streamedReply = fallback.data;
          replySource = fallback.source;
        }
        if (controller.signal.aborted) {
          restoreIfCancelledByUser();
          return;
        }
        if (!streamedReply) throw new Error("The assistant stream ended before a reply arrived.");
        appendReply(streamedReply, replySource);
      } catch (error) {
        if (controller.signal.aborted || isStreamAbort(error)) {
          // Cancelled by the user: no error toast, the composer text is restored.
          restoreIfCancelledByUser();
          return;
        }
        setMessages((previous) => [
          ...previous,
          {
            id: `assistant-${Date.now()}`,
            role: "assistant",
            text:
              error instanceof StreamError
                ? error.message
                : "I couldn't reach the local assistant. Check that the backend is running, then try again — the rest of the console keeps working with demo data.",
          },
        ]);
      } finally {
        if (pendingSendRef.current === pendingSend) pendingSendRef.current = null;
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
          setThinking(false);
          setPhase(null);
          setDraftReply("");
        }
      }
    },
    [restoreCancelledInput, speakReply, stopAudio, thinking],
  );

  /* ---------------------------------------------------------------- voice */

  const onTranscript = useCallback(
    (text: string) => {
      setInput(text);
      void send(text);
    },
    [send],
  );
  const voice = useVoiceRecorder(onTranscript);

  const reset = useCallback(() => {
    const inFlight = streamAbortRef.current;
    streamAbortRef.current = null;
    pendingSendRef.current = null;
    inFlight?.abort();
    voice.cancel();
    voice.dismissError();
    setMessages(INITIAL_MESSAGES);
    setThinking(false);
    setPhase(null);
    setRequestMode("stream");
    setInput("");
    stopAudio();
    inputRef.current?.focus();
  }, [stopAudio, voice]);

  const handleMic = useCallback(() => {
    if (thinking) return;
    if (voice.phase === "recording") {
      voice.stop();
      return;
    }
    if (voice.phase === "requesting" || voice.phase === "transcribing") {
      voice.cancel();
      return;
    }
    stopAudio();
    void voice.start();
  }, [stopAudio, thinking, voice]);

  const micLabel =
    voice.phase === "recording"
      ? "Stop recording and transcribe"
      : voice.phase === "requesting"
        ? "Cancel microphone request"
        : voice.phase === "transcribing"
          ? "Cancel transcription"
          : thinking
            ? "Wait for the current reply before recording"
            : "Record a voice message";

  const voiceBusy = voice.phase === "requesting" || voice.phase === "recording" || voice.phase === "transcribing";

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Assistant"
        lead="Ask in plain language — type it or speak it. The assistant turns your sentence into a validated intent, then the server executes it; the language model never touches the MQTT broker directly."
      >
        <button type="button" className="btn-quiet" onClick={reset}>
          <RefreshCw className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          New chat
        </button>
      </PageHeader>

      <div className="grid gap-4 lg:grid-cols-12">
        <Panel className="flex h-[calc(100dvh-17rem)] max-h-[46rem] min-h-[26rem] flex-col overflow-hidden lg:col-span-8">
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg" style={{ backgroundColor: "var(--lamp)", color: "var(--lamp-ink)" }}>
                <Sparkles className="h-4 w-4" strokeWidth={2} aria-hidden />
              </span>
              <div>
                <p className="text-sm font-semibold text-fg">Griha assistant</p>
                <p className="text-2xs text-subtle">intent → validate → execute · on this machine</p>
              </div>
            </div>
            <Badge tone="sage">
              <ShieldCheck className="h-3 w-3" strokeWidth={2} aria-hidden />
              on-device
            </Badge>
          </div>

          <div
            ref={scrollRef}
            role="log"
            aria-live="polite"
            aria-label="Conversation with the assistant"
            className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 py-4"
          >
            {messages.map((message) =>
              message.role === "user" ? (
                <div key={message.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-md border border-line bg-raised px-3.5 py-2.5 text-sm leading-6 text-fg">
                    {message.text}
                  </div>
                </div>
              ) : (
                <div key={message.id} className="flex gap-2.5">
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: "var(--lamp)", color: "var(--lamp-ink)" }}>
                    <Sparkles className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                  </span>
                  <div className="min-w-0 max-w-[88%]">
                    <div className="rounded-2xl rounded-tl-md border border-line bg-bg-soft px-3.5 py-2.5 text-sm leading-6 text-fg">
                      <p className="whitespace-pre-line">{message.text}</p>

                      {message.actions && message.actions.length > 0 ? (
                        <div className="mt-3 rounded-lg border border-line bg-panel px-3 py-2">
                          <p className="text-2xs font-semibold text-subtle">
                            {message.actions.length === 1 ? "Command" : "Commands"}
                          </p>
                          <ul className="mt-1.5 space-y-1.5">
                            {message.actions.map((action) => (
                              <li key={`${action.action_id}-${action.device}`} className="flex items-center gap-2 text-xs">
                                <Zap className="h-3.5 w-3.5 text-[color:var(--lamp)]" strokeWidth={2} aria-hidden />
                                <span className="text-fg">
                                  {DEVICE_LABELS[action.device as keyof typeof DEVICE_LABELS] ?? action.device}{" "}
                                  <span className="text-muted">→ {action.new_state.toLowerCase()}</span>
                                </span>
                                <span className="ml-auto">
                                  <ExecutionBadge status={action.execution_status} errorCode={action.error_code} />
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {message.rule ? (
                        <div className="mt-3 rounded-lg border border-line bg-panel px-3 py-2">
                          <p className="text-2xs font-semibold text-subtle">Rule created</p>
                          <p className="mt-1 flex items-center gap-1.5 text-xs text-fg">
                            <Workflow className="h-3.5 w-3.5 text-[color:var(--sage)]" strokeWidth={2} aria-hidden />
                            {message.rule.rule_name}
                          </p>
                          <Link href="/automations" className="mt-1.5 inline-flex items-center gap-1 text-2xs font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline">
                            Review it in Automations
                            <ArrowRight className="h-3 w-3" strokeWidth={2.2} aria-hidden />
                          </Link>
                        </div>
                      ) : null}

                      {message.explanation ? (
                        <Link
                          href="/explainability"
                          className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-2xs font-semibold text-[color:var(--lamp)] hover:border-[color:var(--line-strong)]"
                        >
                          <Lightbulb className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                          Open the evidence trail
                          <ArrowRight className="h-3 w-3" strokeWidth={2.2} aria-hidden />
                        </Link>
                      ) : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 pl-1 text-2xs text-subtle">
                      {message.intent ? <span>{INTENT_LABEL[message.intent]}</span> : null}
                      {typeof message.confidence === "number" ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="num">{Math.round(message.confidence * 100)}% confidence</span>
                        </>
                      ) : null}
                      {message.source ? (
                        <>
                          <span aria-hidden>·</span>
                          <ModeBadge source={message.source} />
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>
              ),
            )}

            {messages.length === 1 ? (
              <div className="flex flex-1 items-center justify-center py-4">
                <div className="w-full max-w-md rounded-xl border border-dashed border-line-strong bg-bg-soft px-4 py-3.5">
                  <p className="text-2xs font-semibold text-subtle">Context it can read right now</p>
                  <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                    <span className="text-subtle">
                      Temperature <span className="num ml-1 text-fg">{context?.temperature != null ? `${context.temperature.toFixed(1)} °C` : "—"}</span>
                    </span>
                    <span className="text-subtle">
                      Humidity <span className="num ml-1 text-fg">{context?.humidity != null ? `${Math.round(context.humidity)} %` : "—"}</span>
                    </span>
                    <span className="text-subtle">
                      Raw brightness <span className="num ml-1 text-fg">{context?.brightness != null ? `${Math.round(context.brightness)} ADC` : "—"}</span>
                    </span>
                    <span className="text-subtle">
                      Room <span className="ml-1 text-fg">{context?.occupancy ? "occupied" : "empty"}</span>
                    </span>
                    <span className="col-span-2 text-subtle">
                      Devices on{" "}
                      <span className="num ml-1 text-fg">
                        {contextDevices.filter((device) => device.state === "ON").length} of {contextDevices.length || 4}
                      </span>
                    </span>
                  </div>
                  <p className="mt-2.5 text-2xs leading-4 text-subtle">
                    The same local snapshot the dashboard reads — nothing is sent to a cloud service.
                  </p>
                </div>
              </div>
            ) : null}

            {thinking && draftReply.trim().length > 0 ? (
              <div className="flex items-start gap-2.5" aria-label="The assistant is replying">
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: "var(--lamp)", color: "var(--lamp-ink)" }}>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <div className="max-w-[85%] rounded-2xl rounded-tl-md border border-line bg-bg-soft px-3.5 py-2.5 text-sm leading-relaxed text-fg" aria-live="polite">
                    {draftReply.trimStart()}
                    <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm align-middle" style={{ backgroundColor: "var(--subtle)" }} aria-hidden />
                  </div>
                  <button
                    type="button"
                    onClick={cancelThinking}
                    className="flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-2xs font-semibold text-muted transition-colors hover:border-[color:var(--line-strong)] hover:bg-raised hover:text-fg"
                    aria-label="Stop the reply"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" strokeWidth={2} aria-hidden />
                    Stop
                  </button>
                </div>
              </div>
            ) : thinking ? (
              <div className="flex items-start gap-2.5" aria-label="The assistant is thinking">
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: "var(--lamp)", color: "var(--lamp-ink)" }}>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="rounded-2xl rounded-tl-md border border-line bg-bg-soft px-3.5 py-2.5">
                    <span className="flex items-center gap-1.5">
                      {[0, 1, 2].map((dot) => (
                        <span
                          key={dot}
                          className="h-1.5 w-1.5 animate-bounce rounded-full"
                          style={{ backgroundColor: "var(--subtle)", animationDelay: `${dot * 120}ms` }}
                        />
                      ))}
                      <span className="ml-1.5 text-2xs text-subtle">
                        thinking locally…{thinkingSeconds >= 2 ? ` ${thinkingSeconds}s` : ""}
                      </span>
                    </span>
                    <span className="mt-1 block text-2xs text-muted" aria-live="polite">
                      {phase
                        ? ASSISTANT_PHASE_LABEL[phase]
                        : requestMode === "fallback"
                          ? "asking the backend directly…"
                          : "connecting to the local assistant…"}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={cancelThinking}
                    className="flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-2xs font-semibold text-muted transition-colors hover:border-[color:var(--line-strong)] hover:bg-raised hover:text-fg"
                    aria-label="Stop waiting for the assistant"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" strokeWidth={2} aria-hidden />
                    Stop
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="border-t border-line px-4 py-3">
            <div className="mb-2.5 flex flex-wrap gap-2" aria-label="Suggested prompts">
              {ASSISTANT_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  disabled={thinking}
                  className="shrink-0 rounded-full border border-line px-3 py-1.5 text-2xs text-muted transition-colors hover:border-[color:var(--line-strong)] hover:bg-raised hover:text-fg disabled:opacity-40"
                  onClick={() => void send(suggestion)}
                >
                  {suggestion}
                </button>
              ))}
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void send(input);
              }}
            >
              <button
                type="button"
                className={cn(
                  "icon-btn h-10 w-10 shrink-0",
                  voice.phase === "recording" && "border-transparent text-[color:var(--lamp-ink)] hover:text-[color:var(--lamp-ink)]",
                )}
                style={voice.phase === "recording" ? { backgroundColor: "var(--clay)", borderColor: "transparent" } : undefined}
                aria-label={micLabel}
                aria-pressed={voice.phase === "recording"}
                title={
                  voice.phase === "idle"
                    ? `Record a voice message (up to ${MAX_RECORDING_SECONDS} s) — transcribed on this machine`
                    : micLabel
                }
                disabled={thinking && voice.phase === "idle"}
                onClick={handleMic}
              >
                {voice.phase === "recording" ? (
                  <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} aria-hidden />
                ) : voice.phase === "requesting" || voice.phase === "transcribing" ? (
                  <Spinner className="h-4 w-4" />
                ) : (
                  <Mic className="h-4 w-4" strokeWidth={1.9} aria-hidden />
                )}
              </button>

              {voice.phase === "idle" ? (
                <>
                  <label htmlFor="assistant-input" className="sr-only">
                    Message the assistant
                  </label>
                  <input
                    id="assistant-input"
                    ref={inputRef}
                    className="field h-10"
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    placeholder="Ask about the room, say “turn off the lights”, or tap the mic"
                    autoComplete="off"
                  />
                </>
              ) : (
                <div className="flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-line bg-bg-soft px-3">
                  <span className="sr-only" aria-live="polite">
                    {voice.phase === "requesting"
                      ? "Waiting for microphone permission"
                      : voice.phase === "recording"
                        ? "Recording started. Use the mic button to stop and transcribe."
                        : "Recording stopped. Transcribing on this machine."}
                  </span>
                  {voice.phase === "recording" ? (
                    <>
                      <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden>
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" style={{ backgroundColor: "var(--clay)" }} />
                        <span className="relative inline-flex h-2.5 w-2.5 rounded-full" style={{ backgroundColor: "var(--clay)" }} />
                      </span>
                      <span className="shrink-0 text-2xs font-semibold text-fg">Listening</span>
                      <span className="num shrink-0 text-2xs text-muted" aria-label={`${voice.seconds} seconds recorded`}>
                        {formatDuration(voice.seconds)}
                      </span>
                      <span className="hidden truncate text-2xs text-subtle sm:inline">tap the square to transcribe</span>
                      <button
                        type="button"
                        onClick={voice.cancel}
                        className="ml-auto shrink-0 text-2xs font-semibold text-subtle underline-offset-4 hover:text-fg hover:underline"
                      >
                        Cancel
                      </button>
                    </>
                  ) : voice.phase === "requesting" ? (
                    <>
                      <Spinner className="h-3.5 w-3.5 shrink-0 text-subtle" />
                      <span className="truncate text-2xs text-muted">Waiting for microphone permission…</span>
                      <button
                        type="button"
                        onClick={voice.cancel}
                        className="ml-auto shrink-0 text-2xs font-semibold text-subtle underline-offset-4 hover:text-fg hover:underline"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <Spinner className="h-3.5 w-3.5 shrink-0 text-subtle" />
                      <span className="truncate text-2xs text-muted">Transcribing on this machine…</span>
                      <button
                        type="button"
                        onClick={voice.cancel}
                        className="ml-auto shrink-0 text-2xs font-semibold text-subtle underline-offset-4 hover:text-fg hover:underline"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              )}

              <button
                type="submit"
                className="btn-primary h-10 w-10 shrink-0 !rounded-full !px-0"
                disabled={!input.trim() || thinking || voiceBusy}
                aria-label="Send message"
              >
                {thinking ? <Spinner className="h-4 w-4" /> : <Send className="h-4 w-4" strokeWidth={2} aria-hidden />}
              </button>
            </form>

            {voice.error ? (
              <div
                role="alert"
                className="mt-2 flex items-start gap-2 rounded-lg border border-line bg-bg-soft px-3 py-2 text-2xs leading-4 text-muted"
              >
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--clay)]" strokeWidth={2} aria-hidden />
                <p className="min-w-0">{voice.error.message}</p>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      voice.dismissError();
                      void voice.start();
                    }}
                    className="font-semibold text-[color:var(--lamp)] underline-offset-4 hover:underline"
                  >
                    Try again
                  </button>
                  <button type="button" onClick={voice.dismissError} aria-label="Dismiss voice error" className="text-subtle hover:text-fg">
                    <X className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                  </button>
                </div>
              </div>
            ) : null}

            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex items-center gap-2">
                <Switch checked={speakReplies} onChange={toggleSpeakReplies} label="Speak assistant replies aloud" />
                <span className="flex items-center gap-1.5 text-2xs text-muted">
                  <Volume2 className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                  Speak replies
                </span>
              </div>
              {audioState === "requesting" ? (
                <span className="flex items-center gap-1.5 text-2xs text-subtle">
                  <Spinner className="h-3 w-3" />
                  voicing reply locally…
                </span>
              ) : null}
              {audioState === "playing" ? (
                <span className="flex items-center gap-2 text-2xs text-subtle">
                  <span className="flex items-end gap-0.5" aria-hidden>
                    {[0, 1, 2].map((bar) => (
                      <span
                        key={bar}
                        className="w-0.5 animate-bounce rounded-full bg-[color:var(--sage)]"
                        style={{ height: `${6 + bar * 3}px`, animationDelay: `${bar * 120}ms` }}
                      />
                    ))}
                  </span>
                  playing
                  <button type="button" onClick={stopAudio} className="font-semibold text-subtle underline-offset-4 hover:text-fg hover:underline">
                    Stop
                  </button>
                </span>
              ) : null}
              {audioFailed && audioState === "idle" ? <span className="text-2xs text-subtle">speaker unavailable — replies stay on screen</span> : null}
              <p className="ml-auto flex items-center gap-1.5 text-2xs text-subtle">
                <Ear className="h-3 w-3" strokeWidth={2} aria-hidden />
                Audio stays on this laptop · whisper.cpp + Piper
              </p>
            </div>
          </div>
        </Panel>

        <aside className="space-y-4 lg:col-span-4">
          <Panel>
            <PanelHeader title="What it can do" subtitle="Validated intents — the model only proposes, the server decides" />
            <ul className="space-y-3 px-5 pb-4 pt-2">
              {[
                { icon: Zap, title: "Switch a device", detail: "“Turn off all the lights”" },
                { icon: Workflow, title: "Create a rule", detail: "“When it's above 29 °C, turn the fan on”" },
                { icon: Gauge, title: "Read the room", detail: "“How warm is it right now?”" },
                { icon: Lightbulb, title: "Explain a decision", detail: "“Why did the desk lamp turn on?”" },
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.title} className="flex items-start gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-[color:var(--lamp)]">
                      <Icon className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                    </span>
                    <div>
                      <p className="text-xs font-semibold text-fg">{item.title}</p>
                      <p className="mt-0.5 text-2xs leading-4 text-subtle">{item.detail}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Panel>

          <Panel>
            <PanelHeader title="Private by construction" />
            <dl className="space-y-2.5 px-5 pb-4 pt-2 text-xs">
              {[
                ["Model", "qwen2.5:1.5b (fast) + 3b (deep) · Ollama"],
                ["Network", "localhost only"],
                ["Audio", "whisper.cpp · Piper"],
                ["Cloud calls", "none"],
              ].map(([label, value]) => (
                <div key={label} className="flex items-center justify-between gap-3">
                  <dt className="text-subtle">{label}</dt>
                  <dd className="num text-right text-fg">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="mx-5 mb-4 flex items-center gap-1.5 rounded-lg border border-line bg-bg-soft px-3 py-2 text-2xs leading-4 text-muted">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[color:var(--sage)]" strokeWidth={1.9} aria-hidden />
              The assistant has no internet access and can only emit the intents listed on this page.
            </p>
          </Panel>

          <p className="px-1 text-2xs leading-5 text-subtle">
            Replies are generated on the local server. When the LLM endpoint is offline the interface keeps working
            with demo replies, marked as such above; the mic then reports the voice service as unavailable instead of
            inventing a transcript.
          </p>
        </aside>
      </div>
    </div>
  );
}
