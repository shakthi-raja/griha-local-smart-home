"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { ActionDto, AssistantIntentDto, AutomationRuleDto, ExplainResultDto, IntentKind } from "@smarthome/shared";
import {
  ArrowRight,
  Ear,
  Gauge,
  Lightbulb,
  Mic,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Workflow,
  Zap,
} from "lucide-react";
import { api } from "@/lib/api";
import { useApiData } from "@/lib/use-api";
import type { Source } from "@/lib/api";
import { useToast } from "@/components/ui/toast";
import { Badge, ExecutionBadge, PageHeader, Panel, PanelHeader, Spinner, StatusDot } from "@/components/ui";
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
  UNKNOWN: "General",
};

const INITIAL_MESSAGES: ChatMessage[] = [
  {
    id: "welcome",
    role: "assistant",
    text: "Good evening. I run on the computer in this room — no cloud. I can switch the lights and the fan, create automation rules, read the sensors, and explain why the room did something. What do you need?",
  },
];

function intentFromResult(result: AssistantIntentDto): {
  actions?: ActionDto[];
  rule?: AutomationRuleDto | null;
  explanation?: ExplainResultDto | null;
} {
  const data = result.data as { actions?: ActionDto[]; explanation?: ExplainResultDto } | undefined;
  return {
    actions: result.action ? (data?.actions ?? [result.action]) : data?.actions,
    rule: result.rule ?? null,
    explanation: data?.explanation ?? null,
  };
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

export function AssistantView() {
  const { show: showToast } = useToast();
  const [messages, setMessages] = useState<ChatMessage[]>(INITIAL_MESSAGES);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const latestQuery = useApiData("assistant-latest", () => api.latestSensors());
  const devicesQuery = useApiData("assistant-devices", () => api.devices());
  const context = latestQuery.data;
  const contextDevices = devicesQuery.data ?? [];

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({ top: element.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, thinking, scrollToBottom]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || thinking) return;
      const userMessage: ChatMessage = { id: `user-${Date.now()}`, role: "user", text };
      setMessages((previous) => [...previous, userMessage]);
      setInput("");
      setThinking(true);
      try {
        const result = await api.assistant(text);
        const intent = result.data;
        const extracted = intentFromResult(intent);
        setMessages((previous) => [
          ...previous,
          {
            id: `assistant-${Date.now()}`,
            role: "assistant",
            text: intent.reply,
            intent: intent.intent,
            confidence: intent.confidence,
            source: result.source,
            actions: extracted.actions,
            rule: extracted.rule,
            explanation: extracted.explanation,
          },
        ]);
      } finally {
        setThinking(false);
      }
    },
    [thinking],
  );

  const reset = useCallback(() => {
    setMessages(INITIAL_MESSAGES);
    setThinking(false);
    setInput("");
    inputRef.current?.focus();
  }, []);

  const lastAssistant = useMemo(() => [...messages].reverse().find((message) => message.role === "assistant"), [messages]);

  return (
    <div className="animate-fade-up">
      <PageHeader
        title="Assistant"
        lead="Ask in plain language. The assistant turns your sentence into a validated intent, then the server executes it — the language model never touches the MQTT broker directly."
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
                            Executed {message.actions.length === 1 ? "command" : `${message.actions.length} commands`}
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
                                  <ExecutionBadge status={action.execution_status} />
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
                      Brightness <span className="num ml-1 text-fg">{context?.brightness != null ? `${Math.round(context.brightness)} lx` : "—"}</span>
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

            {thinking ? (
              <div className="flex items-center gap-2.5" aria-label="The assistant is thinking">
                <span className="flex h-7 w-7 items-center justify-center rounded-lg" style={{ backgroundColor: "var(--lamp)", color: "var(--lamp-ink)" }}>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                </span>
                <span className="flex items-center gap-1.5 rounded-2xl rounded-tl-md border border-line bg-bg-soft px-3.5 py-3">
                  {[0, 1, 2].map((dot) => (
                    <span
                      key={dot}
                      className="h-1.5 w-1.5 animate-bounce rounded-full"
                      style={{ backgroundColor: "var(--subtle)", animationDelay: `${dot * 120}ms` }}
                    />
                  ))}
                  <span className="ml-1.5 text-2xs text-subtle">thinking locally…</span>
                </span>
              </div>
            ) : null}
          </div>

          <div className="border-t border-line px-4 py-3">
            <div className="mb-2.5 flex flex-wrap gap-2" aria-label="Suggested prompts">
              {ASSISTANT_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  className="shrink-0 rounded-full border border-line px-3 py-1.5 text-2xs text-muted transition-colors hover:border-[color:var(--line-strong)] hover:bg-raised hover:text-fg"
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
                className="icon-btn h-10 w-10 shrink-0"
                aria-label="Voice input (not available yet)"
                title="Voice input arrives with the offline voice module"
                onClick={() =>
                  showToast("Voice input is part of the offline voice module — the mic will call the local STT endpoint. For now, type instead.", "info")
                }
              >
                <Mic className="h-4 w-4" strokeWidth={1.9} aria-hidden />
              </button>
              <label htmlFor="assistant-input" className="sr-only">
                Message the assistant
              </label>
              <input
                id="assistant-input"
                ref={inputRef}
                className="field h-10"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="Ask about the room, or say “turn off the lights”"
                autoComplete="off"
              />
              <button
                type="submit"
                className="btn-primary h-10 w-10 shrink-0 !rounded-full !px-0"
                disabled={!input.trim() || thinking}
                aria-label="Send message"
              >
                {thinking ? <Spinner className="h-4 w-4" /> : <Send className="h-4 w-4" strokeWidth={2} aria-hidden />}
              </button>
            </form>
            <p className="mt-2 flex items-center gap-1.5 text-2xs text-subtle">
              <Ear className="h-3 w-3" strokeWidth={2} aria-hidden />
              Mic and speaker are wired to the offline voice module in a later phase.
              {lastAssistant?.source === "mock" ? " Replies are mocked in the browser until the local LLM endpoint runs." : null}
            </p>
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
                ["Model", "qwen2.5:3b · Ollama"],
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
            with demo replies, marked as such above.
          </p>
        </aside>
      </div>
    </div>
  );
}
