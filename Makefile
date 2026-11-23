# =====================================================================
#  Smart Home — developer shortcuts
#  Run `make` (or `make help`) to list every target.
# =====================================================================

SHELL   := /usr/bin/env bash
COMPOSE := docker compose

.DEFAULT_GOAL := help

.PHONY: help bootstrap up down restart reset ps logs smoke mqtt-watch db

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

mqtt-watch: ## Live-view every MQTT message on the broker
	@set -a; source .env; set +a; \
	mosquitto_sub -h 127.0.0.1 -p "$${MQTT_PORT:-1883}" \
	  -u "$$MQTT_BACKEND_USER" -P "$$MQTT_BACKEND_PASSWORD" -v -t 'smarthome/#'

db: ## Open a MySQL shell on the smarthome database
	@set -a; source .env; set +a; \
	docker exec -it sh-mysql mysql \
	  -u"$$MYSQL_USER" -p"$$MYSQL_PASSWORD" "$$MYSQL_DATABASE"
