-- =====================================================================
--  DBMS syllabus demonstration queries
--
--  Run with:  make db-demo
--  Every section maps to a concept required by the project spec.
-- =====================================================================

-- =====================================================================
-- 1. JOINS (INNER / LEFT / multi-table)
-- =====================================================================
SELECT '1. Multi-table join: active rules with their human-readable target' AS demo;

SELECT r.rule_id,
       r.rule_name,
       COALESCE(d.device_name, g.group_name) AS target_name,
       r.action_state,
       COUNT(c.condition_id) AS condition_count
FROM automation_rules r
LEFT JOIN devices d       ON d.device_key = r.action_device
LEFT JOIN device_groups g ON g.group_key  = r.action_group
JOIN rule_conditions c    ON c.rule_id     = r.rule_id
WHERE r.is_active = TRUE
GROUP BY r.rule_id, r.rule_name, d.device_name, g.group_name, r.action_state
ORDER BY r.priority;

SELECT '--- Group membership join (many-to-many) ---' AS demo;

SELECT g.group_name, d.device_name, gm.added_at
FROM device_groups g
JOIN group_members gm ON gm.group_key = g.group_key
JOIN devices d        ON d.device_key = gm.device_key
ORDER BY g.group_key, d.device_key;

-- =====================================================================
-- 2. NESTED QUERIES (subqueries: IN, EXISTS, scalar, correlated)
-- =====================================================================
SELECT '2a. Devices that were automated at least once (EXISTS)' AS demo;

SELECT d.device_key, d.device_name
FROM devices d
WHERE EXISTS (
  SELECT 1 FROM device_actions a
  WHERE a.device_key = d.device_key AND a.triggered_by = 'automation'
);

SELECT '2b. Rules that never failed (NOT IN nested query)' AS demo;

SELECT rule_id, rule_name
FROM automation_rules
WHERE rule_id NOT IN (
  SELECT DISTINCT rule_id FROM device_actions
  WHERE rule_id IS NOT NULL AND execution_status IN ('ERROR', 'TIMEOUT')
);

SELECT '2c. Devices above the average command count (scalar subquery)' AS demo;

SELECT device_key, COUNT(*) AS commands
FROM device_actions
GROUP BY device_key
HAVING COUNT(*) > (
  SELECT AVG(cnt) FROM (
    SELECT COUNT(*) AS cnt FROM device_actions GROUP BY device_key
  ) AS per_device
);

SELECT '2d. Latest action per device (correlated subquery)' AS demo;

SELECT a.device_key, a.action_id, a.new_state, a.requested_at
FROM device_actions a
WHERE a.requested_at = (
  SELECT MAX(a2.requested_at)
  FROM device_actions a2
  WHERE a2.device_key = a.device_key
);

-- =====================================================================
-- 3. AGGREGATES (GROUP BY, HAVING, conditional aggregation)
-- =====================================================================
SELECT '3a. Per-device command statistics' AS demo;

SELECT device_key,
       COUNT(*) AS total,
       SUM(new_state = 'ON')  AS on_commands,
       SUM(new_state = 'OFF') AS off_commands,
       SUM(execution_status = 'OK') AS ok_commands,
       SUM(triggered_by = 'automation') AS automated,
       SUM(triggered_by = 'manual')     AS manual,
       ROUND(AVG(TIMESTAMPDIFF(MICROSECOND, requested_at, executed_at)) / 1000, 0) AS avg_ack_ms
FROM device_actions
GROUP BY device_key
HAVING COUNT(*) >= 2
ORDER BY total DESC;

SELECT '3b. Rule trigger counts' AS demo;

SELECT source, COUNT(*) AS rules, SUM(trigger_count) AS total_triggers,
       ROUND(AVG(trigger_count), 1) AS avg_triggers_per_rule
FROM automation_rules
GROUP BY source
WITH ROLLUP;

-- =====================================================================
-- 4. WINDOW FUNCTIONS (RANK, LAG, running totals, NTILE)
-- =====================================================================
SELECT '4a. Rank devices by commands per day (RANK + PARTITION BY)' AS demo;

SELECT day,
       device_key,
       total_commands,
       RANK() OVER (PARTITION BY day ORDER BY total_commands DESC) AS rank_in_day
FROM v_daily_device_usage
ORDER BY day DESC, rank_in_day;

SELECT '4b. Time between actions on the same device (LAG)' AS demo;

SELECT device_key,
       action_id,
       requested_at,
       LAG(requested_at) OVER (PARTITION BY device_key ORDER BY requested_at) AS previous_action_at,
       TIMESTAMPDIFF(MINUTE,
         LAG(requested_at) OVER (PARTITION BY device_key ORDER BY requested_at),
         requested_at) AS minutes_since_previous
FROM device_actions
ORDER BY device_key, requested_at;

SELECT '4c. Running total of actions per day (SUM OVER)' AS demo;

SELECT DATE(requested_at) AS day,
       COUNT(*) AS actions_that_day,
       SUM(COUNT(*)) OVER (ORDER BY DATE(requested_at)) AS running_total
FROM device_actions
GROUP BY DATE(requested_at)
ORDER BY day;

SELECT '4d. Quartile of rules by use (NTILE)' AS demo;

SELECT rule_name, trigger_count,
       NTILE(4) OVER (ORDER BY trigger_count DESC) AS usage_quartile
FROM automation_rules;

-- =====================================================================
-- 5. VIEWS
-- =====================================================================
SELECT '5a. v_active_rules' AS demo;
SELECT * FROM v_active_rules;

SELECT '5b. v_device_status' AS demo;
SELECT * FROM v_device_status;

SELECT '5c. v_rule_effectiveness' AS demo;
SELECT * FROM v_rule_effectiveness;

SELECT '5d. v_action_trail (explainability join)' AS demo;
SELECT * FROM v_action_trail ORDER BY requested_at DESC LIMIT 8;

-- =====================================================================
-- 6. STORED PROCEDURES
-- =====================================================================
SELECT '6a. sp_device_daily_report (yesterday)' AS demo;
CALL sp_device_daily_report(CURDATE() - INTERVAL 1 DAY);

SELECT '6b. sp_room_hourly_activity (yesterday)' AS demo;
CALL sp_room_hourly_activity(CURDATE() - INTERVAL 1 DAY);

SELECT '6c. sp_latest_rule_evaluations (5)' AS demo;
CALL sp_latest_rule_evaluations(5);

SELECT '6d. sp_create_rule_with_conditions (transaction + JSON_TABLE)' AS demo;
CALL sp_create_rule_with_conditions(
  'Demo: desk lamp off when bright',
  'light2', NULL, 'OFF',
  JSON_ARRAY(JSON_OBJECT('sensor_type', 'brightness', 'operator', '>', 'value', '500')),
  1
);
SELECT r.rule_id, r.rule_name, c.sensor_type, c.operator, c.value
FROM automation_rules r JOIN rule_conditions c ON c.rule_id = r.rule_id
WHERE r.rule_name = 'Demo: desk lamp off when bright';
DELETE FROM automation_rules WHERE rule_name = 'Demo: desk lamp off when bright';

-- =====================================================================
-- 7. TRANSACTIONS (commit + rollback)
-- =====================================================================
SELECT '7a. Transaction rollback leaves no trace' AS demo;

START TRANSACTION;
INSERT INTO events (occurred_at, received_at, event_type, description, source)
VALUES (NOW(3), NOW(3), 'system', 'This event must disappear after ROLLBACK', 'backend');
SELECT COUNT(*) AS events_inside_transaction FROM events WHERE description LIKE 'This event must disappear%';
ROLLBACK;
SELECT COUNT(*) AS events_after_rollback FROM events WHERE description LIKE 'This event must disappear%';

-- =====================================================================
-- 8. TRIGGERS
--    Insert a PENDING action, flip it to OK, watch the trigger update
--    devices.current_state and insert the ack event; then roll back.
-- =====================================================================
SELECT '8. Trigger demo: pending action -> OK' AS demo;

START TRANSACTION;
SELECT current_state AS device_state_before FROM devices WHERE device_key = 'light2';

INSERT INTO device_actions (command_id, device_key, command, new_state, triggered_by)
VALUES (UUID(), 'light2', 'SET', 'ON', 'manual');

UPDATE device_actions
SET execution_status = 'OK', executed_at = NOW(3), completed_at = NOW(3)
WHERE command_id = (SELECT command_id FROM (SELECT command_id FROM device_actions
                     WHERE device_key = 'light2' ORDER BY action_id DESC LIMIT 1) AS t);

SELECT current_state AS device_state_after FROM devices WHERE device_key = 'light2';
SELECT event_type, description, source FROM events ORDER BY event_id DESC LIMIT 1;

ROLLBACK;
SELECT current_state AS device_state_after_rollback FROM devices WHERE device_key = 'light2';
