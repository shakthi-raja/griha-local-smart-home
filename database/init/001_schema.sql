-- =====================================================================
--  Smart Home — MySQL schema (Phase 3)
--
--  Applied by scripts/db-init.sh (or automatically on a fresh Docker
--  volume via database/init/). Re-runnable: drops and recreates everything.
--
--  Design notes
--   * boards   = physical ESP32 boards (connectivity, firmware, LWT status)
--   * devices  = logical actuators (light1..light3, fan) owned by a board
--   * sensors  = logical sensor channels on the sensor board
--   * device_groups = virtual groups such as "all_lights" (for scenes/rules)
--   * automation_rules + rule_conditions = normalised automation model
--   * device_actions = command history; previous/current state, status, why
--   * events = append-only event log (motion, touch, acks, system)
--   * rule_evaluations = decision trail (explainability)
--   * device_overrides = manual overrides that temporarily mute automation
--   * scheduled_effects = restart-safe journal of running blink/timed effects
-- =====================================================================

SET NAMES utf8mb4;
SET time_zone = '+05:30';

SET FOREIGN_KEY_CHECKS = 0;
DROP TABLE IF EXISTS scheduled_effects;
DROP TABLE IF EXISTS rule_evaluations;
DROP TABLE IF EXISTS device_overrides;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS device_actions;
DROP TABLE IF EXISTS rule_conditions;
DROP TABLE IF EXISTS automation_rules;
DROP TABLE IF EXISTS group_members;
DROP TABLE IF EXISTS device_groups;
DROP TABLE IF EXISTS sensors;
DROP TABLE IF EXISTS devices;
DROP TABLE IF EXISTS boards;
DROP TABLE IF EXISTS users;
SET FOREIGN_KEY_CHECKS = 1;

-- ---------------------------------------------------------------------
-- Users (demo-level; UI stays local-first, no cloud login)
-- ---------------------------------------------------------------------
CREATE TABLE users (
  user_id       INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username      VARCHAR(64)  NOT NULL,
  display_name  VARCHAR(128) NOT NULL,
  password_hash VARCHAR(255) NULL,
  preferences   JSON NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_users_username (username)
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Physical ESP32 boards
-- ---------------------------------------------------------------------
CREATE TABLE boards (
  board_id    VARCHAR(64)  NOT NULL,
  board_name  VARCHAR(128) NOT NULL,
  board_type  ENUM('sensor','control') NOT NULL,
  location    VARCHAR(64)  NOT NULL DEFAULT 'room1',
  is_online   BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at DATETIME(3) NULL,
  fw_version  VARCHAR(32) NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (board_id),
  CONSTRAINT chk_boards_seen CHECK (last_seen_at IS NULL OR last_seen_at > '2020-01-01 00:00:00')
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Actuator devices
-- ---------------------------------------------------------------------
CREATE TABLE devices (
  device_key          VARCHAR(16)  NOT NULL,
  device_name         VARCHAR(64)  NOT NULL,
  device_type         ENUM('light','fan') NOT NULL,
  location            VARCHAR(64)  NOT NULL DEFAULT 'room1',
  controller_board_id VARCHAR(64)  NOT NULL,
  current_state       ENUM('ON','OFF') NOT NULL DEFAULT 'OFF',
  is_online           BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at        DATETIME(3) NULL,
  created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (device_key),
  KEY idx_devices_board (controller_board_id),
  CONSTRAINT fk_devices_board FOREIGN KEY (controller_board_id)
    REFERENCES boards (board_id) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Virtual device groups (many-to-many with devices)
-- ---------------------------------------------------------------------
CREATE TABLE device_groups (
  group_key   VARCHAR(16)  NOT NULL,
  group_name  VARCHAR(64)  NOT NULL,
  description VARCHAR(255) NULL,
  PRIMARY KEY (group_key)
) ENGINE = InnoDB;

CREATE TABLE group_members (
  group_key  VARCHAR(16) NOT NULL,
  device_key VARCHAR(16) NOT NULL,
  added_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (group_key, device_key),
  CONSTRAINT fk_gm_group  FOREIGN KEY (group_key)  REFERENCES device_groups (group_key) ON DELETE CASCADE,
  CONSTRAINT fk_gm_device FOREIGN KEY (device_key) REFERENCES devices (device_key)  ON DELETE CASCADE
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Sensor channels (one row per measurement type per board)
-- ---------------------------------------------------------------------
CREATE TABLE sensors (
  sensor_id   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  board_id    VARCHAR(64) NOT NULL,
  sensor_type ENUM('temperature','humidity','brightness','occupancy','distance') NOT NULL,
  unit        VARCHAR(16) NOT NULL,
  topic       VARCHAR(255) NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (sensor_id),
  UNIQUE KEY uq_sensors_board_type (board_id, sensor_type),
  CONSTRAINT fk_sensors_board FOREIGN KEY (board_id)
    REFERENCES boards (board_id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Automation rules (normalised: conditions live in rule_conditions)
-- action_device and action_group are mutually exclusive:
--   a rule targets either one device (fan) or a group (all_lights).
-- ---------------------------------------------------------------------
CREATE TABLE automation_rules (
  rule_id       INT UNSIGNED NOT NULL AUTO_INCREMENT,
  rule_name     VARCHAR(128) NOT NULL,
  description   TEXT NULL,
  action_device VARCHAR(16) NULL,
  action_group  VARCHAR(16) NULL,
  action_state  ENUM('ON','OFF') NOT NULL,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  priority      TINYINT UNSIGNED NOT NULL DEFAULT 100,
  source        ENUM('default','user','llm') NOT NULL DEFAULT 'user',
  created_by    INT UNSIGNED NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  last_triggered_at DATETIME(3) NULL,
  trigger_count INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (rule_id),
  KEY idx_rules_active (is_active, priority),
  CONSTRAINT fk_rules_device FOREIGN KEY (action_device)
    REFERENCES devices (device_key) ON DELETE CASCADE,
  CONSTRAINT fk_rules_group FOREIGN KEY (action_group)
    REFERENCES device_groups (group_key) ON DELETE CASCADE,
  CONSTRAINT fk_rules_user FOREIGN KEY (created_by)
    REFERENCES users (user_id) ON DELETE SET NULL,
  CONSTRAINT chk_rules_target CHECK (
    (action_device IS NOT NULL AND action_group IS NULL) OR
    (action_device IS NULL AND action_group IS NOT NULL)
  ),
  CONSTRAINT chk_rules_priority CHECK (priority BETWEEN 1 AND 1000)
) ENGINE = InnoDB;

CREATE TABLE rule_conditions (
  condition_id     INT UNSIGNED NOT NULL AUTO_INCREMENT,
  rule_id          INT UNSIGNED NOT NULL,
  sensor_type      ENUM('temperature','humidity','brightness','occupancy','distance') NOT NULL,
  operator         ENUM('>','>=','<','<=','=','!=') NOT NULL,
  value            VARCHAR(32) NOT NULL,
  duration_seconds INT UNSIGNED NOT NULL DEFAULT 0,
  logic            ENUM('all','any') NOT NULL DEFAULT 'all',
  PRIMARY KEY (condition_id),
  KEY idx_conditions_rule (rule_id),
  CONSTRAINT fk_conditions_rule FOREIGN KEY (rule_id)
    REFERENCES automation_rules (rule_id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Command / action history
-- ---------------------------------------------------------------------
CREATE TABLE device_actions (
  action_id        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  command_id       CHAR(36) NOT NULL,
  device_key       VARCHAR(16) NOT NULL,
  command          ENUM('SET','TOGGLE') NOT NULL DEFAULT 'SET',
  previous_state   ENUM('ON','OFF') NULL,
  new_state        ENUM('ON','OFF') NOT NULL,
  execution_status ENUM('PENDING','OK','ERROR','TIMEOUT') NOT NULL DEFAULT 'PENDING',
  triggered_by     ENUM('manual','automation','llm','schedule','device') NOT NULL,
  rule_id          INT UNSIGNED NULL,
  reason_context   JSON NULL,
  error_code       VARCHAR(32) NULL,
  requested_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  executed_at      DATETIME(3) NULL,
  completed_at     DATETIME(3) NULL,
  PRIMARY KEY (action_id),
  UNIQUE KEY uq_actions_command (command_id),
  KEY idx_actions_time (requested_at),
  KEY idx_actions_device_time (device_key, requested_at),
  KEY idx_actions_rule (rule_id, requested_at),
  KEY idx_actions_status (execution_status),
  CONSTRAINT fk_actions_device FOREIGN KEY (device_key)
    REFERENCES devices (device_key) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_actions_rule FOREIGN KEY (rule_id)
    REFERENCES automation_rules (rule_id) ON DELETE SET NULL
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Append-only event log (what happened, observed by the backend)
-- ---------------------------------------------------------------------
CREATE TABLE events (
  event_id    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  board_id    VARCHAR(64) NULL,
  device_key  VARCHAR(16) NULL,
  event_type  ENUM('motion','touch','gesture','command','ack','automation',
                   'device_status','sensor','system','override') NOT NULL,
  description VARCHAR(255) NOT NULL,
  source      ENUM('device','backend','automation','llm','manual','schedule') NOT NULL DEFAULT 'device',
  payload     JSON NULL,
  action_id   BIGINT UNSIGNED NULL,
  PRIMARY KEY (event_id),
  KEY idx_events_time (occurred_at),
  KEY idx_events_type_time (event_type, occurred_at),
  KEY idx_events_device_time (device_key, occurred_at),
  KEY idx_events_action (action_id),
  CONSTRAINT fk_events_board FOREIGN KEY (board_id)
    REFERENCES boards (board_id) ON DELETE SET NULL,
  CONSTRAINT fk_events_device FOREIGN KEY (device_key)
    REFERENCES devices (device_key) ON DELETE SET NULL,
  CONSTRAINT fk_events_action FOREIGN KEY (action_id)
    REFERENCES device_actions (action_id) ON DELETE SET NULL
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Rule evaluation trail — the backbone of the explainability feature
-- ---------------------------------------------------------------------
CREATE TABLE rule_evaluations (
  evaluation_id  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  rule_id        INT UNSIGNED NOT NULL,
  evaluated_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  matched        BOOLEAN NOT NULL,
  outcome        ENUM('no_change','deduped','executed','timeout','error','skipped','cooldown')
                 NOT NULL DEFAULT 'no_change',
  sensor_snapshot JSON NULL,
  detail         VARCHAR(255) NULL,
  action_id      BIGINT UNSIGNED NULL,
  PRIMARY KEY (evaluation_id),
  KEY idx_evaluations_rule_time (rule_id, evaluated_at),
  KEY idx_evaluations_outcome (outcome, evaluated_at),
  CONSTRAINT fk_evaluations_rule FOREIGN KEY (rule_id)
    REFERENCES automation_rules (rule_id) ON DELETE CASCADE,
  CONSTRAINT fk_evaluations_action FOREIGN KEY (action_id)
    REFERENCES device_actions (action_id) ON DELETE SET NULL
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Manual overrides (touch/physical switch mutes automation for a while)
-- ---------------------------------------------------------------------
CREATE TABLE device_overrides (
  override_id     INT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_key      VARCHAR(16) NOT NULL,
  overridden_state ENUM('ON','OFF') NOT NULL,
  reason          VARCHAR(64) NOT NULL,
  expires_at      DATETIME(3) NOT NULL,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (override_id),
  UNIQUE KEY uq_overrides_device (device_key),
  CONSTRAINT fk_overrides_device FOREIGN KEY (device_key)
    REFERENCES devices (device_key) ON DELETE CASCADE
) ENGINE = InnoDB;

-- ---------------------------------------------------------------------
-- Restart-safe journal of running timed effects.
--
-- The timer + waiters live in the backend process; this table is the
-- durable record so a restart does not lose a blink / auto_off / delayed
-- effect. On boot the backend loads status='running' rows:
--   * delayed / auto_off with finishes_at <= NOW  -> apply final_state now
--   * delayed / auto_off with finishes_at >  NOW  -> re-arm with the rest
--   * blink                                       -> restore saved states
-- One active job at a time: the newest running row survives recovery,
-- older orphans are marked failed. effect_id is allocated by the backend
-- (no AUTO_INCREMENT) so an in-memory id maps 1:1 to its row.
-- ---------------------------------------------------------------------
CREATE TABLE scheduled_effects (
  effect_id      INT UNSIGNED NOT NULL,
  mode           ENUM('blink','auto_off','delayed') NOT NULL,
  target         VARCHAR(32) NOT NULL,
  -- The exact request that produced the effect (cycles/on_ms/off_ms or
  -- delay_ms/initial_state/final_state/restore) plus the command source.
  spec           JSON NOT NULL,
  -- Pre-effect device states for blink, so an interrupted blink can be undone.
  restore_states JSON NULL,
  status         ENUM('running','completed','failed','cancelled') NOT NULL DEFAULT 'running',
  started_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- Absolute due time for timed modes; NULL for blink (unknown up front).
  finishes_at    DATETIME(3) NULL,
  error          VARCHAR(64) NULL,
  updated_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (effect_id),
  KEY idx_scheduled_effects_status (status)
) ENGINE = InnoDB;
