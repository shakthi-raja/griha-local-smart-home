# Griha: Local Smart Home

![TypeScript](https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white)
![NodeJS](https://img.shields.io/badge/node.js-%2343853D.svg?style=for-the-badge&logo=node.js&logoColor=white)
![Fastify](https://img.shields.io/badge/fastify-%23000000.svg?style=for-the-badge&logo=fastify&logoColor=white)
![Next JS](https://img.shields.io/badge/Next-black?style=for-the-badge&logo=next.js&logoColor=white)
![React](https://img.shields.io/badge/react-%2320232a.svg?style=for-the-badge&logo=react&logoColor=%2361DAFB)
![TailwindCSS](https://img.shields.io/badge/tailwindcss-%2338B2AC.svg?style=for-the-badge&logo=tailwind-css&logoColor=white)
![MySQL](https://img.shields.io/badge/mysql-4479A1.svg?style=for-the-badge&logo=mysql&logoColor=white)
![InfluxDB](https://img.shields.io/badge/InfluxDB-22ADF6?style=for-the-badge&logo=InfluxDB&logoColor=white)
![Grafana](https://img.shields.io/badge/grafana-%23F46800.svg?style=for-the-badge&logo=grafana&logoColor=white)
![MQTT](https://img.shields.io/badge/MQTT-660066?style=for-the-badge&logo=mqtt&logoColor=white)
![Mosquitto](https://img.shields.io/badge/mosquitto-%233C5280.svg?style=for-the-badge&logo=eclipsemosquitto&logoColor=white)
![Docker](https://img.shields.io/badge/docker-%230db7ed.svg?style=for-the-badge&logo=docker&logoColor=white)
![Ollama](https://img.shields.io/badge/ollama-%23000000.svg?style=for-the-badge&logo=ollama&logoColor=white)
![Espressif](https://img.shields.io/badge/espressif-E7352C.svg?style=for-the-badge&logo=espressif&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-%234a4a4a.svg?style=for-the-badge&logo=pnpm&logoColor=f69220)

Griha is a smart room that runs completely on one computer. Two ESP32 boards handle the sensors and the relays, and everything else lives on a local server: the MQTT broker, the databases, the automation engine, a dashboard, a language model you can talk to, and speech recognition. It doesn't need a cloud account or an internet connection, and the data never leaves that machine.

You can control the room from the dashboard, from a 4-pad touch panel on the wall, by typing or speaking to the assistant ("I'm feeling hot", "turn on the lights at 7 pm"), or let automation rules handle it. Every action is recorded with the reason behind it, so you can ask "why did the desk lamp turn on?" and get an answer built from what actually happened.

![Overview](assets/screenshots/overview.png)

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [How it works](#how-it-works)
- [Hardware](#hardware)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Talking to the assistant](#talking-to-the-assistant)
- [MQTT topics](#mqtt-topics)
- [API](#api)
- [Testing](#testing)
- [Configuration](#configuration)
- [Known limitations](#known-limitations)

## Screenshots

| Assistant | Why it happened |
| :---: | :---: |
| ![Assistant](assets/screenshots/assistant.png) | ![Explainability](assets/screenshots/explainability.png) |
| **Automations** | **Analytics** |
| ![Automations](assets/screenshots/automations.png) | ![Analytics](assets/screenshots/analytics.png) |
| **Devices** | **Grafana** |
| ![Devices](assets/screenshots/devices.png) | ![Grafana](assets/screenshots/grafana.png) |

<p align="center">
  <img src="assets/screenshots/overview-mobile.png" alt="Overview on a phone" width="300">
  <br>
  <em>The dashboard on a phone</em>
</p>

## Features

### Dashboard

- Top-down room map where lamps glow and the fan spins when they are on. Tap any of them to switch it.
- Live sensor cards (temperature, humidity, light level, occupancy) with 24 hour sparklines.
- The activity feed and device pages update live over Server-Sent Events, so you never have to refresh.
- Each command shows a status based on the board's acknowledgement: `sent`, `confirmed`, `board offline`, `not confirmed` or `failed`.
- It works on phones, and with an HTTPS tunnel to port 3000 the microphone works there too.

### Assistant

- Understands plain English for switching devices, timers, schedules, blinking, scenes, sensor readings, history, statistics and automation rules.
- Most commands never touch the language model. A deterministic parser answers them in under 100 ms. The model only steps in for chat and phrasing it can't parse, and those replies stream word by word.
- The model only proposes an intent. The server validates it and runs it through the same command pipeline as a dashboard click, so it can't do anything the API wouldn't allow.
- If you ask it to dim a light or set the AC, it tells you the relays are on/off only and there is no AC, and suggests something it can do instead.
- Offline voice input (whisper.cpp) and spoken replies (Piper).

### Automations

- Rules like "turn on all lights when someone is in the room and it's dark" or "fan off when it drops below 27 °C", evaluated on every sensor update.
- You can also type a rule in plain English and the assistant converts it into a validated one.
- If you switch something by hand, automations leave that device alone for 10 minutes instead of undoing your change.
- Pause, resume or delete rules from the dashboard or by asking the assistant.

### Explainability

- Every action stores who triggered it, the rule that matched and a snapshot of the sensor readings at that moment.
- "Why did it happen?" shows the plain-language answer, the evidence trail (snapshot, rule match, command, acknowledgement) and a condition-by-condition table for the rule.
- Answers come only from recorded facts. If the model names the wrong trigger or invents a cause, the backend discards its wording and uses a deterministic answer.

### Reliability

- Board heartbeats and MQTT last-will messages mark boards offline quickly. Commands to an offline board are reported as not confirmed instead of hanging.
- Timers and blink effects survive a server restart. Up to 8 run at once, one per device.
- Old history is pruned automatically. InfluxDB uses bucket retention.
- A board simulator lets you develop and test everything without the hardware.

## How it works

```mermaid
flowchart LR
    S["ESP32 #1<br/>DHT22, LDR, PIR,<br/>TTP224 touch"] -- "sensor snapshots,<br/>motion, touch" --> B
    B[("Mosquitto<br/>MQTT broker")] -- "commands" --> C["ESP32 #2<br/>3 lights + fan relay"]
    C -- "state, acks" --> B
    B <--> API["Backend<br/>Fastify + TypeScript"]
    API --> M[("MySQL<br/>devices, rules,<br/>actions, events")]
    API --> I[("InfluxDB<br/>sensor history")]
    API <--> O["Ollama<br/>Qwen 2.5"]
    API <--> V["whisper.cpp + Piper<br/>offline voice"]
    API <-- "REST + SSE" --> W["Next.js dashboard"]
    I --> G["Grafana"]
    M --> G
```

1. The sensor board publishes a snapshot every 2 seconds, plus motion and touch events as they happen.
2. The backend validates each message, writes the readings to InfluxDB and updates the device state.
3. The automation engine checks every active rule against the new snapshot. When a rule matches, it sends a command and stores the reason.
4. The control board switches the relay and replies with the new state and an acknowledgement for that command id. If nothing comes back within 3 seconds, the action is marked as timed out.
5. The dashboard gets the change over SSE straight away, and the explanation can be rebuilt later from MySQL and InfluxDB.

Commands from the dashboard, the touch panel and the assistant all go through the same pipeline, so they are validated, acknowledged and logged the same way.

## Hardware

| Board | Parts | Role |
| :--- | :--- | :--- |
| ESP32 #1 (`esp32_sensor_01`) | DHT22, LDR, PIR, TTP224 4-channel touch | Sensor readings, motion and touch events |
| ESP32 #2 (`esp32_control_01`) | 4-channel relay module | Ceiling light, desk lamp, ambient light, fan (an LED on relay 4 for safety) |

Sensor board wiring:

| Part | GPIO |
| :--- | :--- |
| DHT22 data | 4 |
| PIR output | 27 |
| LDR (analog) | 34 |
| TTP224 pads 1 to 4 | 13, 14, 25, 26 |
| Status LED | 2 |

Touch pads 1 to 4 toggle the ceiling light, desk lamp, ambient light and fan. The firmware lives in a separate repository. It only needs the broker address and the board's MQTT username and password from `.env`.

The server ran on a laptop (i3-1115G4, 16 GB RAM) acting as a Wi-Fi hotspot that both boards joined. Every image in the Compose file also has an arm64 build, so it should move to a Raspberry Pi 5 without changes.

## Tech stack

| Layer | Tech | What it does here |
| :--- | :--- | :--- |
| Hardware | ESP32, DHT22, LDR, PIR, TTP224, relays | Reads the room and switches the loads |
| Messaging | MQTT on Mosquitto | Per-device accounts and topic ACLs, retained state, last-will messages |
| Backend | Node.js, TypeScript, Fastify, Zod | REST API, MQTT ingest, automation engine, SSE streams |
| Storage | MySQL 8 | Devices, rules, actions, events, rule evaluations, with views, triggers and stored procedures |
| Time series | InfluxDB 2 | Sensor history for charts and statistics |
| AI | Ollama, Qwen 2.5 1.5B and 3B | Chat, intent parsing, rule drafting, wording explanations |
| Voice | whisper.cpp, Piper | Speech-to-text and text-to-speech, fully offline |
| Frontend | Next.js 16, React 19, Tailwind CSS | Dashboard, assistant, analytics, explainability |
| Monitoring | Grafana | Provisioned dashboard over InfluxDB and MySQL |
| Tooling | Docker Compose, pnpm workspaces, Make, GitHub Actions | One-command stack, shared types, test gate |

## Project structure

```
backend/            Fastify API
  src/mqtt/         MQTT client and message ingest
  src/services/     devices, commands, automation engine, rules, timers, retention
  src/llm/          intent parser, fast path, assistant, explanations, Ollama client
  src/voice/        whisper.cpp and Piper wrappers
  src/routes/       REST and SSE endpoints
  src/tools/        simulator, seeders, smoke tests and evaluations
  src/tests/        unit tests
frontend/           Next.js dashboard (app router)
packages/shared/    types shared by backend and frontend (REST, MQTT, streaming)
database/           MySQL schema, views, triggers, procedures, seed data
mosquitto/          broker config and ACL
grafana/            provisioned datasources and dashboard
llm/                prompt templates and the model benchmark script
scripts/            setup, voice, smoke tests, verify gate
assets/             screenshots for this README
```

## Getting started

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with Docker Compose
- [Node.js](https://nodejs.org/) 22 or newer and [pnpm](https://pnpm.io/)
- openssl (the bootstrap script uses it)
- ffmpeg, only if you want voice input
- Around 6 GB of free RAM if you run the language model

### 1. Set up and start the stack

```bash
git clone https://github.com/shakthi-raja/griha-local-smart-home.git
cd griha-local-smart-home

make bootstrap                        # creates .env with random passwords and the MQTT accounts
pnpm install
make up                               # Mosquitto, MySQL, InfluxDB, Grafana
make ps                               # wait until everything is healthy
```

The database schema and seed data load automatically the first time MySQL starts. `make db-init` reapplies them later if you need to.

### 2. Add the language model (optional but recommended)

```bash
docker compose --profile llm up -d    # starts Ollama
docker exec sh-ollama ollama pull qwen2.5:1.5b-instruct
docker exec sh-ollama ollama pull qwen2.5:3b-instruct
```

Without Ollama the assistant still works for commands, status, timers and rules through the deterministic parser. Only free-form chat needs the model.

### 3. Run the backend and the dashboard

```bash
make api          # backend on http://localhost:8000
make web          # dashboard on http://localhost:3000 (use make web-prod for a faster build)
make sim          # no hardware yet? this simulates both boards
```

Open http://localhost:3000. Grafana is on http://localhost:3001.

### 4. Voice (optional)

The voice scripts expect these files under `llm/` (all gitignored):

| File | Source |
| :--- | :--- |
| `llm/whisper.cpp/build/bin/whisper-cli` | build [whisper.cpp](https://github.com/ggml-org/whisper.cpp) with CMake |
| `llm/models/ggml-tiny.en.bin` | whisper.cpp English model (falls back to `ggml-base.en.bin`) |
| `llm/piper/piper` | a [Piper](https://github.com/rhasspy/piper) release |
| `llm/voices/en_US-lessac-medium.onnx` (+ `.onnx.json`) | a Piper voice |

Check it with `make voice-test`.

### 5. Connect the real boards

Flash the firmware with the server's IP address, port `1883` and each board's MQTT username and password from `.env`. When the real boards are online, stop the simulator. If only one board is ready, `make sim-sensor` or `make sim-control` simulates just the other one.

To use the dashboard and microphone from a phone, point a Cloudflare tunnel (or any HTTPS tunnel) at port 3000. The dashboard proxies `/api` to the backend, so one tunnel covers everything.

Run `make help` to see every command.

## Talking to the assistant

| You say | What happens |
| :--- | :--- |
| "turn off all the lights" | Switches the three lights off |
| "turn on the fan and the desk lamp" | Two devices in one go |
| "turn on the ambient light and turn it off after 10 seconds" | On now, off later |
| "turn on the lights at 7 pm" | Scheduled for 7 pm |
| "blink the ceiling light 3 times" | Blinks, then restores the previous state |
| "I'm feeling hot" / "it's too dark in here" | Fan on / ceiling light on |
| "cozy mode", "focus mode", "good night" | Scenes |
| "what's the status of the room?" | Sensors, devices and running timers |
| "what was the average temperature today?" | Statistics from InfluxDB |
| "when it gets dark turn on the ambient light" | Creates an automation rule |
| "list my automations" / "pause the fan rule" | Manages rules |
| "why did the desk lamp turn on?" | Grounded explanation |
| "turn it off", "do that again" | Follow-ups remember the last device |
| "cancel the fan timer" | Cancels only that device's timer |

## MQTT topics

All topics are under `smarthome/room1/`.

| Topic | Direction | Payload |
| :--- | :--- | :--- |
| `sensors/state` | sensor board → server | temperature, humidity, raw brightness (ADC), occupancy (every 2 s, retained) |
| `events/motion` | sensor board → server | motion started or ended |
| `events/touch` | sensor board → server | touch pad press (`device` or `channel`, optional `action`) |
| `devices/<device>/set` | server → control board | `command_id`, `state` and who asked (`source`) |
| `devices/<device>/state` | control board → server | current relay state (retained) |
| `devices/<device>/ack` | control board → server | result for a `command_id` |
| `system/heartbeat` | boards → server | uptime, Wi-Fi signal, free heap (every 30 s) |
| `system/status/<board_id>` | boards → server | online status, with last will `online: false` |

Devices are `light1` (ceiling), `light2` (desk lamp), `light3` (ambient) and `fan`. Each board has its own MQTT account and the ACL only allows the topics it needs.

## API

The backend serves everything under `/api`. The main endpoints:

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| GET | `/health` | Status of MySQL, InfluxDB, MQTT, voice and the LLM |
| GET | `/devices`, `/sensors/latest`, `/sensors/history` | Current state and sensor history |
| POST | `/devices/:device/commands` | Switch a device |
| GET | `/actions`, `/events` | Action and event history |
| GET/POST/PATCH/DELETE | `/automations` | Manage automation rules |
| POST | `/assistant/intent`, `/assistant/stream` | Talk to the assistant (blocking or streamed) |
| POST | `/explain`, `/explain/stream` | Explain an action |
| POST | `/voice/transcribe`, `/voice/speak` | Speech-to-text and text-to-speech |
| POST | `/effects/blink`, `/effects/timed` | Blink effects and timers |
| GET | `/stream` | Live dashboard updates over SSE |
| GET | `/stats/activity`, `/stats/device-usage`, `/stats/rules` | Analytics |
| GET | `/metrics` | Counters for requests, intents and latencies |

## Testing

```bash
make verify-fast     # typecheck, unit tests, assistant eval, explanation eval (~30 s)
make verify          # everything above plus the smoke, resilience, voice and offline suites (~2 min)
```

The full gate runs:

- unit tests for the deterministic intent and rule parsers
- the assistant golden set: 95 utterances with budgets for accuracy (at least 95%) and fast-path latency
- the explanation grounding eval, which checks that answers cite the right trigger, rule and readings, and refuse when nothing was recorded
- smoke tests for the containers, the API with MQTT and automations, and the AI and voice round trip
- the resilience suite: broker restart, last-will detection, missing acks, concurrent commands and an Ollama outage
- an offline audit that fails if anything depends on the internet

`make touch-smoke` tests the touch panel on the real boards. GitHub Actions runs the typecheck and unit tests on every push.

## Configuration

`make bootstrap` generates `.env` with fresh random passwords (`.env.example` shows every setting). The settings you are most likely to change:

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `OLLAMA_FAST_MODEL` | `qwen2.5:1.5b-instruct` | Model for chat, intents and explanations |
| `OLLAMA_MODEL` | `qwen2.5:3b-instruct` | Model for drafting rules from plain English |
| `OLLAMA_NUM_THREAD` | `3` | CPU threads per generation |
| `LLM_MODE` | `auto` | `auto` (model with fallback), `llm` or `fallback` (no model) |
| `LLM_FAST_PATH` | `true` | Answer simple commands without the model |
| `RETENTION_DAYS` | `90` | How long MySQL history is kept |
| `NEXT_PUBLIC_API_URL` | empty | Leave empty to use the built-in `/api` proxy |

## Known limitations

- The lights are switched by relays, so there is no dimming. The "fan" is an LED on a relay for safety.
- On a laptop CPU, free-form chat takes 2 to 5 seconds. Commands, status, timers and statistics are instant.
- Timers run one per device, so a light scheduled for 7 pm can't be blinked until it fires or you cancel it.
- One room is supported. Topics, devices and the dashboard are built around `room1`.
