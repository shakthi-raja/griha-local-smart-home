import type { DeviceName, IntentKind } from "@smarthome/shared";

/**
 * Tiny in-memory conversation memory so follow-ups like "turn it off", "do that
 * again" or "and the fan too" can refer to the previous exchange. Keyed by a
 * session id supplied by the dashboard (or omitted for one-shot API calls).
 */
interface ConversationState {
  lastDevices: DeviceName[];
  lastIntent: IntentKind | null;
  lastText: string;
  updatedAt: number;
}

const TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 200;
const sessions = new Map<string, ConversationState>();

function prune(): void {
  const now = Date.now();
  for (const [key, state] of sessions) {
    if (now - state.updatedAt > TTL_MS) sessions.delete(key);
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

export function getConversation(sessionId: string | undefined): ConversationState | null {
  if (!sessionId) return null;
  const state = sessions.get(sessionId);
  if (!state) return null;
  if (Date.now() - state.updatedAt > TTL_MS) {
    sessions.delete(sessionId);
    return null;
  }
  return state;
}

export function rememberConversation(
  sessionId: string | undefined,
  update: Partial<Pick<ConversationState, "lastDevices" | "lastIntent" | "lastText">>,
): void {
  if (!sessionId) return;
  const existing = getConversation(sessionId);
  sessions.set(sessionId, {
    lastDevices: update.lastDevices ?? existing?.lastDevices ?? [],
    lastIntent: update.lastIntent ?? existing?.lastIntent ?? null,
    lastText: update.lastText ?? existing?.lastText ?? "",
    updatedAt: Date.now(),
  });
  prune();
}

export function clearConversation(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(sessionId);
}
