"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, FORCE_MOCK } from "./api";
import type { VoiceFailureCode } from "./api";

/**
 * Browser microphone for the assistant: click to record, click again to stop,
 * then the clip is POSTed to the local whisper.cpp endpoint and the transcript
 * is handed to the caller. Everything is inline and recoverable — permission
 * denial, missing microphone, an empty clip or a dead backend never throws and
 * never blocks the text chat.
 */

export type VoicePhase = "idle" | "requesting" | "recording" | "transcribing";

export interface VoiceError {
  code: VoiceFailureCode;
  message: string;
}

export interface VoiceRecorder {
  phase: VoicePhase;
  /** Whole seconds elapsed while recording. */
  seconds: number;
  error: VoiceError | null;
  start: () => Promise<void>;
  stop: () => void;
  cancel: () => void;
  dismissError: () => void;
}

export const MAX_RECORDING_SECONDS = 60;
const MIN_RECORDING_MS = 600;
const MIN_RECORDING_BYTES = 1_000;
const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];

function supportedMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // Keep probing the remaining candidates.
    }
  }
  return undefined;
}

function phaseIs(ref: { current: VoicePhase }, expected: VoicePhase): boolean {
  return ref.current === expected;
}

function microphoneError(error: unknown): VoiceError {
  const name = error instanceof DOMException ? error.name : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return {
        code: "permission-denied",
        message:
          "Microphone permission was denied. Type your message instead, or allow the mic in your browser settings and try again.",
      };
    case "NotFoundError":
    case "DevicesNotFoundError":
      return { code: "no-microphone", message: "No microphone was found on this device. Type your message instead." };
    case "NotReadableError":
    case "TrackStartError":
      return { code: "no-microphone", message: "The microphone is busy in another app. Close it and try again." };
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return {
        code: "no-microphone",
        message: "This microphone does not support the requested settings. Try another input device.",
      };
    default:
      return { code: "failed", message: "The microphone could not be started. Type your message instead." };
  }
}

export function useVoiceRecorder(onTranscript: (text: string) => void): VoiceRecorder {
  const [phase, setPhaseState] = useState<VoicePhase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<VoiceError | null>(null);

  const phaseRef = useRef<VoicePhase>("idle");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | undefined>(undefined);
  const startedAtRef = useRef(0);
  const discardRef = useRef(false);
  const cancelRequestRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const stopRef = useRef<() => void>(() => {});
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const setPhase = useCallback((next: VoicePhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  const releaseStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const finish = useCallback(async (): Promise<void> => {
    clearTimer();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    const chunks = chunksRef.current;
    chunksRef.current = [];
    const durationMs = Date.now() - startedAtRef.current;
    startedAtRef.current = 0;
    releaseStream();

    if (discardRef.current) {
      discardRef.current = false;
      setPhase("idle");
      setSeconds(0);
      return;
    }

    const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
    if (durationMs < MIN_RECORDING_MS || blob.size < MIN_RECORDING_BYTES) {
      setPhase("idle");
      setSeconds(0);
      setError({
        code: "no-input",
        message: "That clip was too short — hold the mic for a moment and try again.",
      });
      return;
    }

    setPhase("transcribing");
    setSeconds(0);
    const controller = new AbortController();
    abortRef.current = controller;
    const outcome = await api.transcribeAudio(blob, { signal: controller.signal });
    if (abortRef.current === controller) abortRef.current = null;
    if (controller.signal.aborted) {
      setPhase("idle");
      return;
    }
    setPhase("idle");
    if (outcome.ok) {
      const text = outcome.data.text.trim();
      if (text.length === 0) {
        setError({
          code: "no-speech",
          message: "Whisper didn't catch any words — try again, a little closer to the mic.",
        });
        return;
      }
      onTranscriptRef.current(text);
    } else if (outcome.code !== "cancelled") {
      setError({ code: outcome.code, message: outcome.message });
    }
  }, [clearTimer, releaseStream, setPhase]);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (phaseRef.current !== "recording" || !recorder) return;
    try {
      if (recorder.state !== "inactive") recorder.stop();
    } catch {
      // The stop handler will still run and settle the phase.
    }
  }, []);
  stopRef.current = stop;

  const cancel = useCallback(() => {
    const current = phaseRef.current;
    if (current === "recording") {
      discardRef.current = true;
      const recorder = recorderRef.current;
      try {
        if (recorder && recorder.state !== "inactive") recorder.stop();
      } catch {
        // Ignore — finish() below resets the UI either way.
      }
      clearTimer();
      setPhase("idle");
      setSeconds(0);
      return;
    }
    if (current === "requesting") {
      cancelRequestRef.current = true;
      setPhase("idle");
      return;
    }
    if (current === "transcribing") {
      abortRef.current?.abort();
      abortRef.current = null;
      setPhase("idle");
      setSeconds(0);
    }
  }, [clearTimer, setPhase]);

  const start = useCallback(async (): Promise<void> => {
    if (phaseRef.current !== "idle") return;
    setError(null);
    setSeconds(0);
    discardRef.current = false;
    cancelRequestRef.current = false;

    if (FORCE_MOCK) {
      setError({
        code: "unavailable",
        message: "Voice input needs the live backend; demo mode (NEXT_PUBLIC_FORCE_MOCK) is on.",
      });
      return;
    }
    if (typeof window === "undefined") return;
    if (typeof MediaRecorder === "undefined" || typeof navigator.mediaDevices?.getUserMedia !== "function") {
      setError({ code: "unsupported", message: "This browser cannot record audio here. Type your message instead." });
      return;
    }

    setPhase("requesting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      if (!cancelRequestRef.current) {
        setPhase("idle");
        setError(microphoneError(err));
      }
      return;
    }
    if (cancelRequestRef.current || !phaseIs(phaseRef, "requesting")) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;

    const mimeType = supportedMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch {
      releaseStream();
      setPhase("idle");
      setError({ code: "unsupported", message: "This browser cannot encode the recording. Type your message instead." });
      return;
    }
    recorderRef.current = recorder;
    chunksRef.current = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      void finish();
    };
    recorder.onerror = () => {
      discardRef.current = true;
      setError({ code: "failed", message: "The microphone stopped unexpectedly. Try again." });
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // finish() will settle the phase.
      }
    };

    try {
      recorder.start();
    } catch {
      recorderRef.current = null;
      releaseStream();
      setPhase("idle");
      setError({ code: "failed", message: "The microphone could not start recording. Try again." });
      return;
    }

    startedAtRef.current = Date.now();
    setPhase("recording");
    clearTimer();
    timerRef.current = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAtRef.current) / 1000);
      setSeconds(elapsed);
      if (elapsed >= MAX_RECORDING_SECONDS) stopRef.current();
    }, 200);
  }, [clearTimer, finish, releaseStream, setPhase]);

  const dismissError = useCallback(() => setError(null), []);

  useEffect(() => {
    return () => {
      cancelRequestRef.current = true;
      discardRef.current = true;
      abortRef.current?.abort();
      abortRef.current = null;
      if (timerRef.current !== undefined) window.clearInterval(timerRef.current);
      timerRef.current = undefined;
      const recorder = recorderRef.current;
      recorderRef.current = null;
      try {
        if (recorder && recorder.state !== "inactive") recorder.stop();
      } catch {
        // Ignore teardown races.
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, []);

  return { phase, seconds, error, start, stop, cancel, dismissError };
}
