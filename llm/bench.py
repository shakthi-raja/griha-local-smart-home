#!/usr/bin/env python3
"""Benchmark locally hosted Ollama models for the offline smart-home assistant.

Three tasks, matching the backend's LLM endpoints:
  (a) intent extraction          POST /api/assistant/intent
  (b) NL rule parsing            POST /api/assistant/rule
  (c) grounded explanation       POST /api/explain

Prompts live in llm/prompts/*.json so the benchmark exercises the exact prompts
that ship with the project. All requests are sent to /api/chat (non-streaming)
with temperature 0 and format=json, using 4 CPU threads.

Usage:
    python3 llm/bench.py                    # both models, 2 runs per case
    python3 llm/bench.py --runs 1           # quicker
    python3 llm/bench.py --models qwen2.5:3b-instruct

Results are printed as a markdown table and saved to llm/bench_results.json.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PROMPTS_DIR = REPO_ROOT / "llm" / "prompts"
RESULTS_PATH = REPO_ROOT / "llm" / "bench_results.json"
API = os.environ.get("OLLAMA_HOST", "http://localhost:11434").rstrip("/")

DEFAULT_MODELS = ["qwen2.5:1.5b-instruct", "qwen2.5:3b-instruct"]
NUM_THREAD = int(os.environ.get("BENCH_THREADS", "4"))

INTENTS = {"DEVICE_CONTROL", "QUERY_SENSOR", "QUERY_HISTORY", "EXPLAIN_ACTION", "CREATE_AUTOMATION", "UNKNOWN"}
DEVICES = {"light1", "light2", "light3", "fan", "all_lights"}
STATES = {"ON", "OFF"}
SENSORS = {"temperature", "humidity", "brightness", "occupancy", "distance"}
OPERATORS = {">", ">=", "<", "<=", "=", "!="}


# --------------------------------------------------------------------------
# Ollama API
# --------------------------------------------------------------------------
def chat(model: str, messages: list[dict], *, fmt: str | None = "json", num_predict: int = 200,
         seed: int = 42, timeout: float = 600.0) -> tuple[dict, float]:
    """POST /api/chat and return (response body, wall-clock seconds)."""
    payload = {
        "model": model,
        "messages": messages,
        "stream": False,
        "keep_alive": "10m",
        "options": {
            "temperature": 0.0,
            "top_k": 1,
            "top_p": 1.0,
            "seed": seed,
            "num_thread": NUM_THREAD,
            "num_predict": num_predict,
        },
    }
    if fmt:
        payload["format"] = fmt
    req = urllib.request.Request(
        f"{API}/api/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    started = time.perf_counter()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    return body, time.perf_counter() - started


def metrics_of(body: dict) -> dict:
    eval_count = body.get("eval_count") or 0
    eval_ns = body.get("eval_duration") or 0
    return {
        "eval_count": eval_count,
        "tokens_per_s": round(eval_count / (eval_ns / 1e9), 2) if eval_ns else None,
        "load_ms": round((body.get("load_duration") or 0) / 1e6),
        "prompt_eval_ms": round((body.get("prompt_eval_duration") or 0) / 1e6),
        "total_ms": round((body.get("total_duration") or 0) / 1e6),
    }


def load_prompt(name: str) -> dict:
    with open(PROMPTS_DIR / f"{name}.json", encoding="utf-8") as fh:
        return json.load(fh)


def build_messages(prompt: dict, user_content: str) -> list[dict]:
    return [
        {"role": "system", "content": prompt["system"]},
        {"role": "user", "content": user_content},
    ]


# --------------------------------------------------------------------------
# JSON parsing + schema validation (stdlib only, mirrors shared DTOs)
# --------------------------------------------------------------------------
def parse_json(text: str) -> tuple[dict | None, str | None]:
    text = text.strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, f"invalid JSON: {exc}"
    if not isinstance(parsed, dict):
        return None, "top-level JSON is not an object"
    return parsed, None


def validate_intent(obj: dict) -> list[str]:
    errs = []
    if obj.get("intent") not in INTENTS:
        errs.append(f"intent not allowed: {obj.get('intent')!r}")
    conf = obj.get("confidence")
    if not isinstance(conf, (int, float)) or not 0 <= conf <= 1:
        errs.append(f"confidence invalid: {conf!r}")
    if not isinstance(obj.get("reply"), str) or len(obj["reply"].strip()) < 3:
        errs.append("reply missing/too short")
    if "device" in obj and obj["device"] not in DEVICES:
        errs.append(f"device not allowed: {obj['device']!r}")
    if "state" in obj and obj["state"] not in STATES:
        errs.append(f"state not allowed: {obj['state']!r}")
    if "condition" in obj:
        cond = obj["condition"]
        if not isinstance(cond, dict):
            errs.append("condition is not an object")
        else:
            if cond.get("sensor") not in SENSORS:
                errs.append(f"condition.sensor invalid: {cond.get('sensor')!r}")
            if cond.get("operator") not in OPERATORS:
                errs.append(f"condition.operator invalid: {cond.get('operator')!r}")
            if not isinstance(cond.get("value"), (int, float)):
                errs.append(f"condition.value invalid: {cond.get('value')!r}")
    return errs


def grade_intent(obj: dict, expect: dict) -> dict:
    checks = {"intent": obj.get("intent") == expect["intent"]}
    for key in ("device", "state"):
        if key in expect:
            checks[key] = obj.get(key) == expect[key]
    if expect.get("no_digits_in_reply"):
        # The LLM has no sensor access at parse time, so any number is invented.
        checks["reply_no_invented_numbers"] = not re.search(r"\d", str(obj.get("reply", "")))
    return {"checks": checks, "passed": all(checks.values()), "score": sum(checks.values()) / len(checks)}


def validate_rule(obj: dict) -> list[str]:
    errs = []
    if not isinstance(obj.get("rule_name"), str) or not 3 <= len(obj["rule_name"]) <= 80:
        errs.append("rule_name missing/out of range")
    if not isinstance(obj.get("description"), str):
        errs.append("description missing")
    if obj.get("action_device") not in {"light1", "light2", "light3", "fan"}:
        errs.append(f"action_device invalid: {obj.get('action_device')!r}")
    if obj.get("action_state") not in STATES:
        errs.append(f"action_state invalid: {obj.get('action_state')!r}")
    conditions = obj.get("conditions")
    if not isinstance(conditions, list) or not conditions:
        errs.append("conditions must be a non-empty list")
        return errs
    for idx, cond in enumerate(conditions):
        if not isinstance(cond, dict):
            errs.append(f"condition[{idx}] is not an object")
            continue
        if cond.get("sensor_type") not in SENSORS:
            errs.append(f"condition[{idx}].sensor_type invalid: {cond.get('sensor_type')!r}")
        if cond.get("operator") not in OPERATORS:
            errs.append(f"condition[{idx}].operator invalid: {cond.get('operator')!r}")
        value = cond.get("value")
        if isinstance(value, bool) or not isinstance(value, str | int | float):
            errs.append(f"condition[{idx}].value invalid: {value!r}")
        if not isinstance(cond.get("duration_seconds"), int) or cond["duration_seconds"] < 0:
            errs.append(f"condition[{idx}].duration_seconds invalid: {cond.get('duration_seconds')!r}")
        if cond.get("logic") not in {"all", "any"}:
            errs.append(f"condition[{idx}].logic invalid: {cond.get('logic')!r}")
    return errs


def _occupancy_cond(conditions: list[dict]) -> dict | None:
    for cond in conditions:
        if cond.get("sensor_type") == "occupancy":
            return cond
    return None


def _brightness_cond(conditions: list[dict]) -> dict | None:
    for cond in conditions:
        if cond.get("sensor_type") == "brightness":
            return cond
    return None


def grade_rule(obj: dict, expect: dict) -> dict:
    conditions = obj.get("conditions") or []
    occ = _occupancy_cond(conditions)
    bright = _brightness_cond(conditions)
    true_values = {"true", "1", "detected", "yes", "on"}

    occ_ok = bool(
        occ
        and occ.get("operator") == expect["occupancy_condition"]["operator"]
        and str(occ.get("value", "")).strip().lower() in true_values
    )
    bright_ok = False
    if bright:
        try:
            value = float(bright.get("value"))
        except (TypeError, ValueError):
            value = None
        if value is not None:
            bright_ok = (
                bright.get("operator") in expect["brightness_condition"]["operators"]
                and expect["brightness_condition"]["value_min"] <= value <= expect["brightness_condition"]["value_max"]
            )
    checks = {
        "action": obj.get("action_device") == expect["action_device"] and obj.get("action_state") == expect["action_state"],
        "occupancy_condition": occ_ok,
        "brightness_condition": bright_ok,
        "no_extra_conditions": len(conditions) <= 3,
    }
    return {"checks": checks, "passed": all(checks.values()), "score": sum(checks.values()) / len(checks)}


def grade_explanation(obj: dict, case: dict) -> dict:
    answer = str(obj.get("answer", ""))
    evidence = obj.get("evidence") or []
    evidence_text = " ".join(str(item) for item in evidence)
    combined = f"{answer} {evidence_text}".lower()
    facts_text = " ".join(case["facts"])
    facts_lower = facts_text.lower()

    mention_checks = {}
    for idx, alternatives in enumerate(case["expect"]["must_mention_any"]):
        mention_checks[f"mention_{idx}"] = any(alt.lower() in combined for alt in alternatives)
    no_forbidden_device = not any(re.search(rf"\b{dev}\b", combined) for dev in case["expect"]["forbidden_devices"])
    no_forbidden_topic = not any(topic in combined for topic in case["expect"]["forbidden_topics"])

    # Hallucination check: every number in the answer must appear in the facts.
    numbers = re.findall(r"\d+(?:[:.]\d+)*", combined)
    invented_numbers = sorted({n for n in numbers if n not in facts_lower and n.lstrip("0") not in facts_lower})

    evidence_grounded = bool(evidence) and any(
        str(item).strip().lower() in facts_lower for item in evidence
    )
    checks = {
        "mentions": all(mention_checks.values()),
        "no_forbidden_device": no_forbidden_device,
        "no_speculation": no_forbidden_topic,
        "no_invented_numbers": not invented_numbers,
    }
    return {
        "checks": checks,
        "detail": {
            "mentions": mention_checks,
            "invented_numbers": invented_numbers,
            "evidence_grounded": evidence_grounded,
        },
        "passed": all(checks.values()),
        "score": sum(checks.values()) / len(checks),
    }


# --------------------------------------------------------------------------
# Benchmark runner
# --------------------------------------------------------------------------
def tts_seconds(text: str) -> float:
    """Wall time for scripts/tts.sh on the reply text (fresh process: includes voice load)."""
    out = Path(tempfile.mkdtemp(prefix="bench-tts-")) / "reply.wav"
    started = time.perf_counter()
    proc = subprocess.run(
        [str(REPO_ROOT / "scripts" / "tts.sh"), text, str(out)],
        capture_output=True, text=True, timeout=120,
    )
    elapsed = time.perf_counter() - started
    return round(elapsed if proc.returncode == 0 else -1.0, 3)


def run_model(model: str, args: argparse.Namespace) -> dict:
    print(f"\n=== {model} ===", flush=True)
    intent_prompt = load_prompt("intent_extraction")
    rule_prompt = load_prompt("rule_parsing")
    explain_prompt = load_prompt("explanation")

    cases = []
    for case in intent_prompt["cases"]:
        cases.append(("intent", intent_prompt, case["text"], case, 120))
    for case in rule_prompt["cases"]:
        cases.append(("rule", rule_prompt, case["text"], case, 240))
    for case in explain_prompt["cases"]:
        facts = "\n".join(f"- {fact}" for fact in case["facts"])
        user = f"FACTS:\n{facts}\n\nQUESTION: {case['question']}"
        cases.append(("explain", explain_prompt, user, case, 200))

    # Warm-up request so model load time does not pollute the measured runs.
    warm_body, warm_wall = chat(
        model,
        [{"role": "user", "content": 'Reply with the JSON {"ok":true}.'}],
        fmt="json", num_predict=16,
    )
    warm = {"load_ms": round((warm_body.get("load_duration") or 0) / 1e6),
            "wall_s": round(warm_wall, 2)}

    results = []
    for kind, prompt, user, case, num_predict in cases:
        messages = build_messages(prompt, user)
        runs = []
        for run_idx in range(args.runs):
            try:
                body, wall = chat(model, messages, fmt="json", num_predict=num_predict, seed=42 + run_idx)
            except (urllib.error.URLError, TimeoutError) as exc:
                runs.append({"error": str(exc)})
                continue
            content = body.get("message", {}).get("content", "")
            parsed, parse_error = parse_json(content)
            if kind == "intent":
                schema_errors = validate_intent(parsed) if parsed else []
                grade = grade_intent(parsed, case["expect"]) if parsed else None
            elif kind == "rule":
                schema_errors = validate_rule(parsed) if parsed else []
                grade = grade_rule(parsed, case["expect"]) if parsed else None
            else:
                schema_errors = []
                if parsed:
                    if not isinstance(parsed.get("answer"), str) or len(parsed["answer"].strip()) < 10:
                        schema_errors.append("answer missing/too short")
                    if not isinstance(parsed.get("evidence"), list) or not parsed["evidence"]:
                        schema_errors.append("evidence missing")
                grade = grade_explanation(parsed, case) if parsed else None
            runs.append({
                "wall_s": round(wall, 2),
                "metrics": metrics_of(body),
                "raw": content,
                "parse_error": parse_error,
                "schema_ok": parsed is not None and not schema_errors,
                "schema_errors": schema_errors,
                "grade": grade,
            })
            status = "ok" if (runs[-1]["schema_ok"] and grade and grade["passed"]) else "FAIL"
            print(f"  [{case['id']}] run {run_idx + 1}/{args.runs}: {status} "
                  f"wall={wall:.2f}s tps={runs[-1]['metrics']['tokens_per_s']}", flush=True)

        valid = [r for r in runs if "error" not in r]
        walls = [r["wall_s"] for r in valid]
        tps = [r["metrics"]["tokens_per_s"] for r in valid if r["metrics"]["tokens_per_s"]]
        results.append({
            "kind": kind,
            "case_id": case["id"],
            "runs": runs,
            "wall_s_median": round(statistics.median(walls), 2) if walls else None,
            "tps_median": round(statistics.median(tps), 2) if tps else None,
        })

    # Spoken-reply latency estimate: TTS over the actual intent replies (one per case).
    tts_times = []
    for res in results:
        if res["kind"] != "intent":
            continue
        for run in res["runs"]:
            if "error" in run:
                continue
            try:
                reply = json.loads(run["raw"]).get("reply", "")
            except json.JSONDecodeError:
                continue
            if isinstance(reply, str) and reply.strip():
                seconds = tts_seconds(reply.strip())
                if seconds > 0:
                    tts_times.append(seconds)

    all_valid = [r for res in results for r in res["runs"] if "error" not in r]
    json_valid = sum(1 for r in all_valid if r["parse_error"] is None)
    schema_valid = sum(1 for r in all_valid if r["schema_ok"])
    graded = [r for r in all_valid if r["grade"]]
    passed = sum(1 for r in graded if r["grade"]["passed"])
    keyword = {
        "intent": [r for r in graded if r["grade"] and "intent" in r["grade"]["checks"]],
        "rule": [r for r in graded if "action" in (r["grade"] or {}).get("checks", {})],
        "explain": [r for r in graded if "mentions" in (r["grade"] or {}).get("checks", {})],
    }
    kind_accuracy = {
        kind: {
            "passed": sum(1 for r in rows if r["grade"]["passed"]),
            "total": len(rows),
        }
        for kind, rows in keyword.items()
    }

    return {
        "model": model,
        "loadavg_start": [round(x, 2) for x in os.getloadavg()],
        "warmup": warm,
        "cases": results,
        "summary": {
            "requests": len(all_valid),
            "json_valid_rate": round(json_valid / len(all_valid), 3) if all_valid else None,
            "schema_valid_rate": round(schema_valid / len(all_valid), 3) if all_valid else None,
            "task_pass_rate": round(passed / len(graded), 3) if graded else None,
            "kind_accuracy": kind_accuracy,
            "median_wall_s": round(statistics.median([r["wall_s"] for r in all_valid]), 2) if all_valid else None,
            "median_tps": round(statistics.median([r["metrics"]["tokens_per_s"] for r in all_valid
                                                   if r["metrics"]["tokens_per_s"]]), 2) or None,
            "median_tts_s": round(statistics.median(tts_times), 2) if tts_times else None,
            "spoken_reply_latency_s": round(
                statistics.median([r["wall_s"] for r in all_valid]) + statistics.median(tts_times), 2
            ) if all_valid and tts_times else None,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--models", nargs="+", default=DEFAULT_MODELS)
    parser.add_argument("--runs", type=int, default=2, help="repetitions per case (default 2)")
    args = parser.parse_args()

    try:
        with urllib.request.urlopen(f"{API}/api/tags", timeout=10) as resp:
            available = {model["name"] for model in json.loads(resp.read())["models"]}
    except (urllib.error.URLError, TimeoutError) as exc:
        print(f"error: Ollama API not reachable at {API}: {exc}", file=sys.stderr)
        return 1
    models = [model for model in args.models if model in available]
    missing = [model for model in args.models if model not in available]
    if missing:
        print(f"warning: models not installed, skipping: {', '.join(missing)}", file=sys.stderr)
    if not models:
        print(f"error: none of the requested models are installed ({', '.join(sorted(available))})", file=sys.stderr)
        return 1

    started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    report = {
        "started_at": started,
        "host": {
            "cpu_threads": NUM_THREAD,
            "nproc": os.cpu_count(),
            "loadavg_start": [round(x, 2) for x in os.getloadavg()],
        },
        "api": API,
        "runs_per_case": args.runs,
        "models": [],
    }

    def save() -> None:
        report["host"]["loadavg_end"] = [round(x, 2) for x in os.getloadavg()]
        RESULTS_PATH.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    for model in models:
        report["models"].append(run_model(model, args))
        save()  # incremental: survive an interrupt between models


    # Markdown summary for the console / docs.
    print("\n## Benchmark summary\n")
    print("| model | JSON valid | schema valid | task pass | median wall | tok/s | TTS | spoken reply |")
    print("|---|---|---|---|---|---|---|---|")
    for entry in report["models"]:
        summary = entry["summary"]
        print(f"| {entry['model']} | {summary['json_valid_rate']:.0%} | {summary['schema_valid_rate']:.0%} "
              f"| {summary['task_pass_rate']:.0%} | {summary['median_wall_s']} s "
              f"| {summary['median_tps']} | {summary['median_tts_s']} s | {summary['spoken_reply_latency_s']} s |")
    print(f"\nresults -> {RESULTS_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
