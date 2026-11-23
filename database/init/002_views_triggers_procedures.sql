-- =====================================================================
--  Smart Home — views, triggers and stored procedures (Phase 3)
--
--  These demonstrate the DBMS concepts required by the syllabus and are
--  also used by the running system:
--    * triggers keep device state / event log / rule statistics in sync
--    * sp_expire_pending_actions is called by the backend sweeper
--    * views power analytics endpoints and the demo queries
-- =====================================================================

SET NAMES utf8mb4;
SET time_zone = '+05:30';

SET FOREIGN_KEY_CHECKS = 0;
DROP TRIGGER IF EXISTS trg_actions_before_insert;
DROP TRIGGER IF EXISTS trg_actions_after_update;
DROP TRIGGER IF EXISTS trg_boards_after_update;
SET FOREIGN_KEY_CHECKS = 1;

DROP PROCEDURE IF EXISTS sp_expire_pending_actions;
DROP PROCEDURE IF EXISTS sp_create_rule_with_conditions;
DROP PROCEDURE IF EXISTS sp_device_daily_report;
DROP PROCEDURE IF EXISTS sp_room_hourly_activity;
DROP PROCEDURE IF EXISTS sp_latest_rule_evaluations;

DROP VIEW IF EXISTS v_active_rules;
DROP VIEW IF EXISTS v_device_status;
DROP VIEW IF EXISTS v_daily_device_usage;
DROP VIEW IF EXISTS v_rule_effectiveness;
DROP VIEW IF EXISTS v_action_trail;

-- =====================================================================
-- TRIGGERS
-- =====================================================================

-- Fill in the previous state automatically when the backend did not read it
-- (keeps history correct even for actions created outside the app code).
DELIMITER $$
CREATE TRIGGER trg_actions_before_insert
BEFORE INSERT ON device_actions
FOR EACH ROW
BEGIN
  IF NEW.previous_state IS NULL THEN
    SET NEW.previous_state = (SELECT current_state FROM devices WHERE device_key = NEW.device_key);
  END IF;
END$$
DELIMITER ;

-- When a command finishes (OK / ERROR / TIMEOUT):
--   * OK  -> update the authoritative device state, log an ack event and
--            bump the rule statistics when an automation caused it
--   * any -> write an event so the timeline and explainability have evidence
DELIMITER $$
CREATE TRIGGER trg_actions_after_update
AFTER UPDATE ON device_actions
FOR EACH ROW
BEGIN
  IF OLD.execution_status = 'PENDING' AND NEW.execution_status <> 'PENDING' THEN
    IF NEW.execution_status = 'OK' THEN
      UPDATE devices
         SET current_state = NEW.new_state,
             last_seen_at  = NOW(3)
       WHERE device_key = NEW.device_key;

      INSERT INTO events (occurred_at, received_at, board_id, device_key, event_type, description, source, payload, action_id)
      VALUES (NOW(3), NOW(3), NULL, NEW.device_key, 'ack',
              CONCAT('Command acknowledged: ', NEW.device_key, ' -> ', NEW.new_state),
              'backend',
              JSON_OBJECT('command_id', NEW.command_id,
                          'status', NEW.execution_status,
                          'triggered_by', NEW.triggered_by,
                          'rule_id', NEW.rule_id),
              NEW.action_id);

      IF NEW.triggered_by = 'automation' AND NEW.rule_id IS NOT NULL THEN
        UPDATE automation_rules
           SET last_triggered_at = NOW(3),
               trigger_count = trigger_count + 1
         WHERE rule_id = NEW.rule_id;
      END IF;
    ELSE
      INSERT INTO events (occurred_at, received_at, board_id, device_key, event_type, description, source, payload, action_id)
      VALUES (NOW(3), NOW(3), NULL, NEW.device_key, 'ack',
              CONCAT('Command failed: ', NEW.device_key, ' (', NEW.execution_status, ')'),
              'backend',
              JSON_OBJECT('command_id', NEW.command_id,
                          'status', NEW.execution_status,
                          'error_code', NEW.error_code,
                          'triggered_by', NEW.triggered_by),
              NEW.action_id);
    END IF;
  END IF;
END$$
DELIMITER ;

-- Board online/offline transitions (LWT / birth / heartbeat) are events and
-- immediately mark the board's devices offline in the relational model.
DELIMITER $$
CREATE TRIGGER trg_boards_after_update
AFTER UPDATE ON boards
FOR EACH ROW
BEGIN
  IF OLD.is_online <> NEW.is_online THEN
    INSERT INTO events (occurred_at, received_at, board_id, device_key, event_type, description, source, payload)
    VALUES (NOW(3), NOW(3), NEW.board_id, NULL, 'device_status',
            CONCAT('Board ', NEW.board_id, IF(NEW.is_online, ' is online', ' went offline')),
            'device',
            JSON_OBJECT('online', NEW.is_online, 'fw_version', NEW.fw_version));

    UPDATE devices SET is_online = NEW.is_online WHERE controller_board_id = NEW.board_id;
  END IF;
END$$
DELIMITER ;

-- =====================================================================
-- VIEWS
-- =====================================================================

-- Active rules with a human-readable condition summary (used by the engine
-- dashboard and the demo queries).
CREATE OR REPLACE VIEW v_active_rules AS
SELECT
  r.rule_id,
  r.rule_name,
  r.priority,
  r.source,
  COALESCE(r.action_device, r.action_group) AS target,
  r.action_state,
  GROUP_CONCAT(
    CONCAT(c.sensor_type, ' ', c.operator, ' ', c.value,
           IF(c.duration_seconds > 0, CONCAT(' for ', c.duration_seconds, 's'), ''))
    ORDER BY c.condition_id SEPARATOR ' AND '
  ) AS conditions_text,
  r.trigger_count,
  r.last_triggered_at
FROM automation_rules r
JOIN rule_conditions c ON c.rule_id = r.rule_id
WHERE r.is_active = TRUE
GROUP BY r.rule_id, r.rule_name, r.priority, r.source, r.action_device, r.action_group,
         r.action_state, r.trigger_count, r.last_triggered_at;

-- Device status joined with its controller board (join + computed column).
CREATE OR REPLACE VIEW v_device_status AS
SELECT
  d.device_key,
  d.device_name,
  d.device_type,
  d.current_state,
  d.location,
  b.board_id AS controller,
  b.is_online AS controller_online,
  b.last_seen_at,
  TIMESTAMPDIFF(SECOND, b.last_seen_at, NOW(3)) AS seconds_since_seen
FROM devices d
JOIN boards b ON b.board_id = d.controller_board_id;

-- Aggregated device usage per day (aggregate functions + conditional SUM).
CREATE OR REPLACE VIEW v_daily_device_usage AS
SELECT
  DATE(a.requested_at) AS day,
  a.device_key,
  COUNT(*) AS total_commands,
  SUM(a.new_state = 'ON')  AS on_commands,
  SUM(a.new_state = 'OFF') AS off_commands,
  SUM(a.execution_status = 'OK') AS successful_commands,
  SUM(a.execution_status IN ('ERROR', 'TIMEOUT')) AS failed_commands
FROM device_actions a
GROUP BY DATE(a.requested_at), a.device_key;

-- Rule effectiveness (LEFT JOIN + aggregate + percentage).
CREATE OR REPLACE VIEW v_rule_effectiveness AS
SELECT
  r.rule_id,
  r.rule_name,
  r.source,
  r.is_active,
  COUNT(e.evaluation_id) AS evaluation_count,
  COALESCE(SUM(e.matched), 0) AS matched_count,
  COALESCE(SUM(e.outcome = 'executed'), 0) AS executed_count,
  COALESCE(SUM(e.outcome = 'deduped'), 0) AS deduped_count,
  ROUND(100 * COALESCE(SUM(e.outcome = 'executed'), 0) / NULLIF(COALESCE(SUM(e.matched), 0), 0), 1)
    AS execution_rate_pct,
  MAX(e.evaluated_at) AS last_evaluated_at
FROM automation_rules r
LEFT JOIN rule_evaluations e ON e.rule_id = r.rule_id
GROUP BY r.rule_id, r.rule_name, r.source, r.is_active;

-- Action-centric explainability view (join + correlated subquery + latency).
CREATE OR REPLACE VIEW v_action_trail AS
SELECT
  a.action_id,
  a.command_id,
  a.device_key,
  d.device_name,
  a.previous_state,
  a.new_state,
  a.execution_status,
  a.triggered_by,
  r.rule_name,
  a.requested_at,
  a.executed_at,
  ROUND(TIMESTAMPDIFF(MICROSECOND, a.requested_at, a.executed_at) / 1000, 1) AS ack_latency_ms,
  (SELECT COUNT(*) FROM events e WHERE e.action_id = a.action_id) AS evidence_events
FROM device_actions a
JOIN devices d ON d.device_key = a.device_key
LEFT JOIN automation_rules r ON r.rule_id = a.rule_id;

-- =====================================================================
-- STORED PROCEDURES
-- =====================================================================

-- Called by the backend every few seconds: pending commands that never got
-- an ack become TIMEOUT (the update trigger logs the failure event).
DELIMITER $$
CREATE PROCEDURE sp_expire_pending_actions(IN p_timeout_seconds INT)
BEGIN
  UPDATE device_actions
     SET execution_status = 'TIMEOUT',
         completed_at     = NOW(3),
         error_code       = 'ACK_TIMEOUT'
   WHERE execution_status = 'PENDING'
     AND requested_at < NOW(3) - INTERVAL p_timeout_seconds SECOND;

  SELECT ROW_COUNT() AS timed_out_actions;
END$$
DELIMITER ;

-- Transactional rule creation with JSON conditions (JSON_TABLE + rollback
-- on invalid device / invalid condition values).
DELIMITER $$
CREATE PROCEDURE sp_create_rule_with_conditions(
  IN p_rule_name     VARCHAR(128),
  IN p_action_device VARCHAR(16),
  IN p_action_group  VARCHAR(16),
  IN p_action_state  VARCHAR(2),
  IN p_conditions    JSON,
  IN p_created_by    INT UNSIGNED
)
BEGIN
  DECLARE v_rule_id INT UNSIGNED;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    RESIGNAL;
  END;

  IF p_action_device IS NULL AND p_action_group IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Rule must target a device or a group';
  END IF;

  IF p_action_device IS NOT NULL AND NOT EXISTS (SELECT 1 FROM devices WHERE device_key = p_action_device) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unknown action device';
  END IF;

  IF p_action_group IS NOT NULL AND NOT EXISTS (SELECT 1 FROM device_groups WHERE group_key = p_action_group) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unknown action group';
  END IF;

  IF p_conditions IS NULL OR JSON_LENGTH(p_conditions) = 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'At least one condition is required';
  END IF;

  START TRANSACTION;

  INSERT INTO automation_rules (rule_name, action_device, action_group, action_state, source, created_by)
  VALUES (p_rule_name, p_action_device, p_action_group, p_action_state, 'user', p_created_by);

  SET v_rule_id = LAST_INSERT_ID();

  INSERT INTO rule_conditions (rule_id, sensor_type, operator, value, duration_seconds, logic)
  SELECT v_rule_id, jt.sensor_type, jt.op, jt.val, jt.duration_s, jt.logic
  FROM JSON_TABLE(p_conditions, '$[*]' COLUMNS (
    sensor_type     VARCHAR(16) PATH '$.sensor_type',
    op              VARCHAR(4)  PATH '$.operator',
    val             VARCHAR(32) PATH '$.value',
    duration_s      INT         PATH '$.duration_seconds' DEFAULT '0' ON EMPTY,
    logic           VARCHAR(8)  PATH '$.logic' DEFAULT 'all' ON EMPTY
  )) AS jt;

  COMMIT;
  SELECT v_rule_id AS rule_id;
END$$
DELIMITER ;

-- Daily per-device report with a window-function rank (for the analytics
-- screen / DBMS demonstration).
DELIMITER $$
CREATE PROCEDURE sp_device_daily_report(IN p_day DATE)
BEGIN
  SELECT
    d.device_key,
    d.device_name,
    COUNT(a.action_id) AS total_commands,
    COALESCE(SUM(a.execution_status = 'OK'), 0) AS successful,
    COALESCE(SUM(a.execution_status IN ('ERROR', 'TIMEOUT')), 0) AS failed,
    COALESCE(SUM(a.new_state = 'ON'), 0) AS on_commands,
    ROUND(AVG(TIMESTAMPDIFF(MICROSECOND, a.requested_at, a.executed_at)) / 1000, 0) AS avg_ack_ms,
    RANK() OVER (ORDER BY COUNT(a.action_id) DESC) AS usage_rank
  FROM devices d
  LEFT JOIN device_actions a
         ON a.device_key = d.device_key
        AND DATE(a.requested_at) = p_day
  GROUP BY d.device_key, d.device_name
  ORDER BY usage_rank;
END$$
DELIMITER ;

-- Hourly room activity for a day (aggregates + conditional SUM).
DELIMITER $$
CREATE PROCEDURE sp_room_hourly_activity(IN p_day DATE)
BEGIN
  SELECT
    HOUR(occurred_at) AS hour_of_day,
    COUNT(*) AS total_events,
    SUM(event_type = 'motion') AS motion_events,
    SUM(event_type = 'touch')  AS touch_events,
    SUM(event_type = 'ack')    AS command_events,
    SUM(event_type = 'automation') AS automation_events
  FROM events
  WHERE DATE(occurred_at) = p_day
  GROUP BY HOUR(occurred_at)
  ORDER BY hour_of_day;
END$$
DELIMITER ;

-- Latest N rule evaluations with LAG (previous evaluation time) — window
-- functions inside a procedure.
DELIMITER $$
CREATE PROCEDURE sp_latest_rule_evaluations(IN p_limit INT)
BEGIN
  SELECT
    e.evaluation_id,
    e.rule_id,
    r.rule_name,
    e.evaluated_at,
    e.matched,
    e.outcome,
    LAG(e.evaluated_at) OVER (PARTITION BY e.rule_id ORDER BY e.evaluated_at) AS previous_eval_at,
    TIMESTAMPDIFF(SECOND,
      LAG(e.evaluated_at) OVER (PARTITION BY e.rule_id ORDER BY e.evaluated_at),
      e.evaluated_at) AS seconds_since_previous
  FROM rule_evaluations e
  JOIN automation_rules r ON r.rule_id = e.rule_id
  ORDER BY e.evaluated_at DESC
  LIMIT p_limit;
END$$
DELIMITER ;
