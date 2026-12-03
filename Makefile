# =====================================================================
#  Smart Home — developer shortcuts
#  Run `make` (or `make help`) to list every target.
# =====================================================================

SHELL   := /usr/bin/env bash
COMPOSE := docker compose

.DEFAULT_GOAL := help

.PHONY: help bootstrap up down restart reset ps logs smoke mqtt-watch db \
        db-init db-demo api api-smoke ai-smoke resilience-smoke touch-smoke blink \
        assistant-scan assistant-eval explanation-eval sim sim-idle sim-control sim-sensor seed web web-prod \
        stt tts voice-test offline-check llm-speed llm-warm llm-reset cpu-performance cpu-powersave \
        verify verify-fast db-retention influx-retention

help: ## Show available commands
	@echo "Smart Home — local server stack"
	@echo
	@grep -hE '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

bootstrap: ## Generate .env secrets + MQTT accounts (run once)
	./scripts/bootstrap.sh

up: ## Start the stack in the background
	$(COMPOSE) up -d

down: ## Stop the stack (data kept in docker volumes)
	$(COMPOSE) down

restart: ## Restart all services
	$(COMPOSE) restart

reset: ## Stop the stack AND delete all data volumes
	$(COMPOSE) down -v

ps: ## Show service status + health
	$(COMPOSE) ps

logs: ## Follow logs of all services
	$(COMPOSE) logs -f --tail=100

smoke: ## Run the end-to-end smoke test
	./scripts/smoke-test.sh

verify: ## Full engineering gate: typecheck, unit tests, evals + every smoke/voice/offline suite
	./scripts/verify.sh

verify-fast: ## Fast engineering gate: typecheck, unit tests, assistant-eval, explanation-eval
	./scripts/verify.sh --fast

db-retention: ## Prune MySQL history older than RETENTION_DAYS (dry-run; APPLY=1 to delete)
	cd backend && pnpm exec tsx src/tools/retention.ts $(if $(APPLY),--apply,)

influx-retention: ## Set the InfluxDB bucket retention to INFLUX_RETENTION_DAYS (DRY_RUN=1 to preview)
	DRY_RUN="$(or $(DRY_RUN),0)" ./scripts/influx-retention.sh

mqtt-watch: ## Live-view every MQTT message on the broker
	@set -a; source .env; set +a; \
	mosquitto_sub -h 127.0.0.1 -p "$${MQTT_PORT:-1883}" \
	  -u "$$MQTT_BACKEND_USER" -P "$$MQTT_BACKEND_PASSWORD" -v -t 'smarthome/#'

db: ## Open a MySQL shell on the smarthome database
	@set -a; source .env; set +a; \
	docker exec -it sh-mysql mysql \
	  -u"$$MYSQL_USER" -p"$$MYSQL_PASSWORD" "$$MYSQL_DATABASE"

db-init: ## Apply the MySQL schema, views/triggers/procedures and demo seed
	./scripts/db-init.sh

db-demo: ## Run the DBMS syllabus demonstration queries
	./scripts/db-demo.sh

api: ## Run the backend API in the foreground (port 8000)
	cd backend && pnpm exec tsx src/index.ts

api-smoke: ## End-to-end API + MQTT + automation test (needs 'make api')
	cd backend && pnpm exec tsx src/tools/api-smoke.ts

ai-smoke: ## AI end-to-end test: LLM intents, explainability, offline voice (needs 'make api')
	cd backend && pnpm exec tsx src/tools/ai-smoke.ts

resilience-smoke: ## Phase 8 failure-mode test (broker restart, LWT, timeouts, concurrency, LLM outage)
	cd backend && pnpm exec tsx src/tools/resilience-smoke.ts

touch-smoke: ## Real-hardware touch panel test (needs both real ESP32s + backend)
	cd backend && pnpm exec tsx src/tools/touch-smoke.ts

blink: ## Demo effect: blink all lights (make blink CYCLES=3 ON_MS=1000 OFF_MS=1000)
	./scripts/blink-lights.sh "$(or $(CYCLES),3)" "$(or $(ON_MS),1000)" "$(or $(OFF_MS),1000)"

llm-speed: ## Check load / CPU governor / assistant latency (add WITH_LLM=1 for explanations)
	./scripts/llm-speed.sh $(if $(WITH_LLM),--with-llm,)

llm-warm: ## Load the local model + explanation prompt into RAM
	curl -s -X POST http://127.0.0.1:$${API_PORT:-8000}/api/assistant/warm | jq .

llm-reset: ## Restart Ollama (clears stalled/aborted generations) and re-warm the model
	docker restart sh-ollama
	sleep 4
	curl -s -X POST http://127.0.0.1:$${API_PORT:-8000}/api/assistant/warm | jq .

cpu-performance: ## Switch CPU governor to performance (needs sudo; type your password)
	@echo performance | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor >/dev/null
	@echo "governor: $$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor)"

cpu-powersave: ## Switch CPU governor back to powersave (needs sudo)
	@echo powersave | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor >/dev/null
	@echo "governor: $$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor)"

sim: ## Run the ESP32 simulator (realistic demo mode)
	cd backend && pnpm exec tsx src/tools/simulator.ts

sim-idle: ## Run the ESP32 simulator in deterministic mode
	cd backend && SIM_MODE=idle pnpm exec tsx src/tools/simulator.ts

sim-control: ## Simulate ONLY the lights/fan board (use with the real sensor board)
	cd backend && SIM_ROLE=control pnpm exec tsx src/tools/simulator.ts

sim-sensor: ## Simulate ONLY the sensor board (use with the real control board)
	cd backend && SIM_ROLE=sensor pnpm exec tsx src/tools/simulator.ts

seed: ## Fill InfluxDB with 48h of realistic sensor history
	cd backend && pnpm exec tsx src/tools/seed-influx.ts

web: ## Run the Next.js dashboard in dev mode (port 3000)
	cd frontend && pnpm dev

web-prod: ## Build + run the dashboard in production mode (faster, no HMR; stop 'make web' first)
	pnpm --filter @smarthome/web build
	pnpm --filter @smarthome/web start

voice-test: ## Test the offline voice pipeline (TTS -> STT, direct + via the dashboard)

offline-check: ## Audit offline readiness (add WITH_TESTS=1 for smoke suites)
	./scripts/offline-check.sh $(if $(WITH_TESTS),--with-tests,)

voice-test:
	./scripts/voice-test.sh

assistant-scan: ## Natural-language assistant regression scan (timers, status, scenes, follow-ups)
	cd backend && pnpm exec tsx src/tools/assistant-scan.ts

assistant-eval: ## Golden-set intent evaluation (accuracy, fast-path ratio, latency)
	cd backend && pnpm exec tsx src/tools/assistant-eval.ts

explanation-eval: ## Explanation grounding evaluation (evidence, attribution, refusals)
	cd backend && pnpm exec tsx src/tools/explanation-eval.ts

stt: ## Transcribe an audio file: make stt FILE=recording.wav
	./scripts/stt.sh "$(FILE)"

tts: ## Synthesise speech: make tts TEXT="turn on the lights" OUT=/tmp/reply.wav
	./scripts/tts.sh "$(TEXT)" "$(OUT)"
