-- =====================================================================
--  Smart Home — demo seed data (Phase 3)
--
--  Gives the dashboard, analytics and explainability screens realistic
--  history before any real ESP32 is connected. Timestamps are relative to
--  CURDATE() so the data always looks recent.
-- =====================================================================

SET NAMES utf8mb4;
SET time_zone = '+05:30';

-- ------------------------------------------------------------------ users
INSERT INTO users (user_id, username, display_name, preferences) VALUES
  (1, 'shakthi', 'Shakthi Raja',
   JSON_OBJECT('theme', 'dark', 'default_room', 'room1', 'voice_enabled', TRUE)),
  (2, 'guest', 'Guest User',
   JSON_OBJECT('theme', 'light'));

-- ----------------------------------------------------------------- boards
INSERT INTO boards (board_id, board_name, board_type, location, is_online, last_seen_at, fw_version) VALUES
  ('esp32_sensor_01',  'Sensor Node (ESP32-S3)', 'sensor',  'room1', TRUE,  NOW(3) - INTERVAL 5 SECOND,  '1.0.0'),
  ('esp32_control_01', 'Control Node (ESP32)',    'control', 'room1', TRUE,  NOW(3) - INTERVAL 3 SECOND,  '1.0.0');

-- ---------------------------------------------------------------- devices
INSERT INTO devices (device_key, device_name, device_type, location, controller_board_id,
                     current_state, is_online, last_seen_at) VALUES
  ('light1', 'Ceiling Light', 'light', 'room1', 'esp32_control_01', 'ON',  TRUE, NOW(3) - INTERVAL 5 SECOND),
  ('light2', 'Desk Lamp',     'light', 'room1', 'esp32_control_01', 'OFF', TRUE, NOW(3) - INTERVAL 5 SECOND),
  ('light3', 'Ambient Light', 'light', 'room1', 'esp32_control_01', 'OFF', TRUE, NOW(3) - INTERVAL 5 SECOND),
  ('fan',    'Ceiling Fan',   'fan',   'room1', 'esp32_control_01', 'OFF', TRUE, NOW(3) - INTERVAL 5 SECOND);

-- ----------------------------------------------------------- device groups
INSERT INTO device_groups (group_key, group_name, description) VALUES
  ('all_lights', 'All Lights', 'All three lights in the room (used by lighting automations)');

INSERT INTO group_members (group_key, device_key) VALUES
  ('all_lights', 'light1'),
  ('all_lights', 'light2'),
  ('all_lights', 'light3');

-- ------------------------------------------------------------- sensors
INSERT INTO sensors (board_id, sensor_type, unit, topic) VALUES
  ('esp32_sensor_01', 'temperature', '°C',   'smarthome/room1/sensors/state'),
  ('esp32_sensor_01', 'humidity',    '%RH',  'smarthome/room1/sensors/state'),
  ('esp32_sensor_01', 'brightness',  'lux',  'smarthome/room1/sensors/state'),
  ('esp32_sensor_01', 'occupancy',   'bool', 'smarthome/room1/sensors/state'),
  ('esp32_sensor_01', 'distance',    'cm',   'smarthome/room1/sensors/state');

-- --------------------------------------------------- automation rules
INSERT INTO automation_rules
  (rule_id, rule_name, description, action_device, action_group, action_state,
   is_active, priority, source, created_by, last_triggered_at, trigger_count)
VALUES
  (1, 'Auto lighting on motion',
   'Turn on all lights when motion is detected and the room is dim (brightness below 200 lux).',
   NULL, 'all_lights', 'ON', TRUE, 10, 'default', NULL,
   NOW(3) - INTERVAL 1 DAY, 14),
  (2, 'Lights off when room empty',
   'Turn off all lights after the room has been empty for a minute.',
   NULL, 'all_lights', 'OFF', TRUE, 20, 'default', NULL,
   NOW(3) - INTERVAL 2 HOUR, 9),
  (3, 'Fan on when hot',
   'Turn on the fan when the temperature exceeds 30 °C.',
   'fan', NULL, 'ON', TRUE, 30, 'default', NULL,
   NOW(3) - INTERVAL 3 HOUR, 3),
  (4, 'Fan off when cool',
   'Turn off the fan when the temperature drops below 27 °C.',
   'fan', NULL, 'OFF', TRUE, 40, 'default', NULL,
   NOW(3) - INTERVAL 5 HOUR, 2),
  (5, 'Evening desk lamp',
   'Turn on the desk lamp in the evening when someone is in the room and it is dim.',
   'light2', NULL, 'ON', TRUE, 50, 'user', 1,
   NOW(3) - INTERVAL 3 DAY, 5);

INSERT INTO rule_conditions (rule_id, sensor_type, operator, value, duration_seconds, logic) VALUES
  (1, 'occupancy',   '=', 'true',  0, 'all'),
  (1, 'brightness',  '<', '200',   0, 'all'),
  (2, 'occupancy',   '=', 'false', 60, 'all'),
  (3, 'temperature', '>', '30',    0, 'all'),
  (4, 'temperature', '<', '27',    0, 'all'),
  (5, 'occupancy',   '=', 'true',  0, 'all'),
  (5, 'brightness',  '<', '80',    0, 'all');

-- ------------------------------------------------------ device actions
-- Explicit ids let the seeded events / evaluations reference them.
-- Times are anchored to the last few days.
INSERT INTO device_actions
  (action_id, command_id, device_key, command, previous_state, new_state,
   execution_status, triggered_by, rule_id, reason_context, error_code,
   requested_at, executed_at, completed_at)
VALUES
  -- The star explainability example: yesterday 20:30, motion + dim room
  (1, '00000000-0000-4000-8000-000000000001', 'light1', 'SET', 'OFF', 'ON',
   'OK', 'automation', 1,
   JSON_OBJECT('rule_id', 1, 'rule_name', 'Auto lighting on motion',
               'conditions', JSON_OBJECT('occupancy', TRUE, 'brightness', 42),
               'sensor_snapshot', JSON_OBJECT('temperature', 27.8, 'humidity', 61.0,
                                              'brightness', 42, 'occupancy', TRUE,
                                              'distance_cm', 185.0),
               'explanation', 'PIR detected motion and brightness was 42 lux, below the 200 lux threshold'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07')),

  (2, '00000000-0000-4000-8000-000000000002', 'light2', 'SET', 'OFF', 'ON',
   'OK', 'automation', 1,
   JSON_OBJECT('rule_id', 1, 'rule_name', 'Auto lighting on motion',
               'group', 'all_lights',
               'sensor_snapshot', JSON_OBJECT('brightness', 42, 'occupancy', TRUE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:06'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07')),

  (3, '00000000-0000-4000-8000-000000000003', 'light3', 'SET', 'OFF', 'ON',
   'OK', 'automation', 1,
   JSON_OBJECT('rule_id', 1, 'rule_name', 'Auto lighting on motion',
               'group', 'all_lights',
               'sensor_snapshot', JSON_OBJECT('brightness', 42, 'occupancy', TRUE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:06'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07')),

  -- Manual controls later that evening
  (4, '00000000-0000-4000-8000-000000000004', 'light1', 'SET', 'ON', 'OFF',
   'OK', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:00'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:01'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:01')),

  (5, '00000000-0000-4000-8000-000000000005', 'light2', 'SET', 'ON', 'OFF',
   'OK', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:02'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:03'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:03')),

  (6, '00000000-0000-4000-8000-000000000006', 'fan', 'SET', 'ON', 'OFF',
   'OK', 'automation', 4,
   JSON_OBJECT('rule_id', 4, 'rule_name', 'Fan off when cool',
               'sensor_snapshot', JSON_OBJECT('temperature', 26.4)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:00'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:01'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:01')),

  -- Two days ago
  (7, '00000000-0000-4000-8000-000000000007', 'light1', 'SET', 'OFF', 'ON',
   'OK', 'automation', 1,
   JSON_OBJECT('rule_id', 1, 'rule_name', 'Auto lighting on motion',
               'sensor_snapshot', JSON_OBJECT('brightness', 15, 'occupancy', TRUE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:02'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:02')),

  (8, '00000000-0000-4000-8000-000000000008', 'light1', 'SET', 'ON', 'OFF',
   'OK', 'automation', 2,
   JSON_OBJECT('rule_id', 2, 'rule_name', 'Lights off when room empty',
               'sensor_snapshot', JSON_OBJECT('occupancy', FALSE, 'brightness', 12)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '20:45:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '20:45:02'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '20:45:02')),

  (9, '00000000-0000-4000-8000-000000000009', 'fan', 'SET', 'OFF', 'ON',
   'OK', 'automation', 3,
   JSON_OBJECT('rule_id', 3, 'rule_name', 'Fan on when hot',
               'sensor_snapshot', JSON_OBJECT('temperature', 31.2)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:05:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:05:01'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:05:01')),

  (10, '00000000-0000-4000-8000-000000000010', 'fan', 'SET', 'ON', 'OFF',
   'OK', 'automation', 4,
   JSON_OBJECT('rule_id', 4, 'rule_name', 'Fan off when cool',
               'sensor_snapshot', JSON_OBJECT('temperature', 26.8)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:40:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:40:01'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:40:01')),

  (11, '00000000-0000-4000-8000-000000000011', 'light2', 'SET', 'OFF', 'ON',
   'OK', 'device', NULL,
   JSON_OBJECT('changed_via', 'touch panel'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:01'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:01')),

  (12, '00000000-0000-4000-8000-000000000012', 'light2', 'SET', 'ON', 'OFF',
   'OK', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:30:00'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:30:01'),
   TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:30:01')),

  -- Three days ago (includes failure cases for the UI)
  (13, '00000000-0000-4000-8000-000000000013', 'light3', 'SET', 'OFF', 'ON',
   'TIMEOUT', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   'ACK_TIMEOUT',
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:00:00'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:00:08')),

  (14, '00000000-0000-4000-8000-000000000014', 'light3', 'SET', 'OFF', 'ON',
   'ERROR', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   'HARDWARE_FAIL',
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:01:00'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:01:02'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:01:02')),

  (15, '00000000-0000-4000-8000-000000000015', 'light1', 'SET', 'OFF', 'ON',
   'OK', 'automation', 1,
   JSON_OBJECT('rule_id', 1, 'rule_name', 'Auto lighting on motion',
               'sensor_snapshot', JSON_OBJECT('brightness', 30, 'occupancy', TRUE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '21:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '21:00:02'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '21:00:02')),

  (16, '00000000-0000-4000-8000-000000000016', 'light1', 'SET', 'ON', 'OFF',
   'OK', 'automation', 2,
   JSON_OBJECT('rule_id', 2, 'rule_name', 'Lights off when room empty',
               'sensor_snapshot', JSON_OBJECT('occupancy', FALSE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '22:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '22:00:02'),
   TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '22:00:02')),

  (17, '00000000-0000-4000-8000-000000000017', 'fan', 'SET', 'OFF', 'ON',
   'OK', 'automation', 3,
   JSON_OBJECT('rule_id', 3, 'rule_name', 'Fan on when hot',
               'sensor_snapshot', JSON_OBJECT('temperature', 30.6)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '15:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '15:00:01'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '15:00:01')),

  (18, '00000000-0000-4000-8000-000000000018', 'fan', 'SET', 'ON', 'OFF',
   'OK', 'automation', 4,
   JSON_OBJECT('rule_id', 4, 'rule_name', 'Fan off when cool',
               'sensor_snapshot', JSON_OBJECT('temperature', 26.1)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '16:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '16:00:01'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '16:00:01')),

  (19, '00000000-0000-4000-8000-000000000019', 'light1', 'SET', 'OFF', 'ON',
   'OK', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:00:00'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:00:01'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:00:01')),

  (20, '00000000-0000-4000-8000-000000000020', 'light1', 'SET', 'ON', 'OFF',
   'OK', 'manual', NULL,
   JSON_OBJECT('requested_via', 'web dashboard'),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:30:00'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:30:01'),
   TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '20:30:01')),

  (21, '00000000-0000-4000-8000-000000000021', 'light2', 'SET', 'OFF', 'ON',
   'OK', 'automation', 5,
   JSON_OBJECT('rule_id', 5, 'rule_name', 'Evening desk lamp',
               'sensor_snapshot', JSON_OBJECT('brightness', 55, 'occupancy', TRUE)),
   NULL,
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:00'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:02'),
   TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:02'));

-- --------------------------------------------------------------- events
-- A realistic timeline: yesterday evening around the explainability example.
INSERT INTO events (event_id, occurred_at, received_at, board_id, device_key, event_type, description, source, payload, action_id) VALUES
  (1, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:29:58'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:29:58'),
   'esp32_sensor_01', NULL, 'sensor', 'Sensor snapshot: 27.6 °C, 60 %RH, 38 lux, no occupancy',
   'device', JSON_OBJECT('temperature', 27.6, 'humidity', 60, 'brightness', 38, 'occupancy', FALSE), NULL),

  (2, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:03'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:03'),
   'esp32_sensor_01', NULL, 'motion', 'PIR motion detected', 'device',
   JSON_OBJECT('value', TRUE, 'distance_cm', 182), NULL),

  (3, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'),
   'esp32_sensor_01', NULL, 'sensor', 'Brightness reading: 42 lux (below 200 lux threshold)',
   'device', JSON_OBJECT('brightness', 42, 'occupancy', TRUE), NULL),

  (4, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'),
   NULL, NULL, 'automation', 'Rule "Auto lighting on motion" matched (motion + dim room)',
   'automation', JSON_OBJECT('rule_id', 1, 'priority', 10), 1),

  (5, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:06'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:06'),
   NULL, 'light1', 'command', 'Command sent: light1 ON (automation rule #1)', 'automation',
   JSON_OBJECT('rule_id', 1, 'new_state', 'ON'), 1),

  (6, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   NULL, 'light1', 'ack', 'Light 1 acknowledged ON', 'backend',
   JSON_OBJECT('status', 'OK', 'previous_state', 'OFF'), 1),

  (7, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   NULL, 'light2', 'command', 'Command sent: light2 ON (automation rule #1)', 'automation',
   JSON_OBJECT('rule_id', 1, 'new_state', 'ON'), 2),

  (8, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   NULL, 'light2', 'ack', 'Light 2 acknowledged ON', 'backend', JSON_OBJECT('status', 'OK'), 2),

  (9, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   NULL, 'light3', 'command', 'Command sent: light3 ON (automation rule #1)', 'automation',
   JSON_OBJECT('rule_id', 1, 'new_state', 'ON'), 3),

  (10, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:07'),
   NULL, 'light3', 'ack', 'Light 3 acknowledged ON', 'backend', JSON_OBJECT('status', 'OK'), 3),

  (11, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:35:00'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:35:00'),
   'esp32_sensor_01', NULL, 'sensor', 'Sensor snapshot: 27.9 °C, 61 %RH, 45 lux, occupancy',
   'device', JSON_OBJECT('temperature', 27.9, 'humidity', 61, 'brightness', 45, 'occupancy', TRUE), NULL),

  (12, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:00'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:00'),
   NULL, 'light1', 'command', 'Manual command: light1 OFF from web dashboard', 'manual',
   JSON_OBJECT('new_state', 'OFF'), 4),

  (13, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:01'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:10:01'),
   NULL, 'light1', 'ack', 'Light 1 acknowledged OFF', 'backend', JSON_OBJECT('status', 'OK'), 4),

  (14, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:00'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:00'),
   NULL, 'fan', 'automation', 'Rule "Fan off when cool" matched (26.4 °C)', 'automation',
   JSON_OBJECT('rule_id', 4), 6),

  (15, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:01'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:01'),
   NULL, 'fan', 'ack', 'Fan acknowledged OFF', 'backend', JSON_OBJECT('status', 'OK'), 6),

  (16, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'), TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'),
   'esp32_sensor_01', NULL, 'motion', 'PIR motion detected', 'device',
   JSON_OBJECT('value', TRUE), NULL),

  (17, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'), TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'),
   NULL, 'light1', 'automation', 'Rule "Auto lighting on motion" matched (motion + 15 lux)',
   'automation', JSON_OBJECT('rule_id', 1), 7),

  (18, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:00'), TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:00'),
   'esp32_control_01', 'light2', 'touch', 'Touch: desk lamp toggled ON', 'device',
   JSON_OBJECT('control', 'light2', 'value', TRUE), 11),

  (19, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:01'), TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '21:00:01'),
   'esp32_control_01', 'light2', 'device_status', 'Desk Lamp reported ON (local touch)',
   'device', JSON_OBJECT('state', 'ON'), 11),

  (20, TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:00:08'), TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:00:08'),
   NULL, 'light3', 'ack', 'Command failed: light3 (TIMEOUT)', 'backend',
   JSON_OBJECT('status', 'TIMEOUT', 'error_code', 'ACK_TIMEOUT'), 13),

  (21, TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:01:02'), TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '18:01:02'),
   NULL, 'light3', 'ack', 'Command failed: light3 (ERROR: HARDWARE_FAIL)', 'backend',
   JSON_OBJECT('status', 'ERROR', 'error_code', 'HARDWARE_FAIL'), 14),

  (22, TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '09:00:00'), TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '09:00:00'),
   'esp32_control_01', NULL, 'device_status', 'Board esp32_control_01 is online', 'device',
   JSON_OBJECT('online', TRUE, 'fw_version', '1.0.0'), NULL),

  (23, TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '09:00:02'), TIMESTAMP(CURDATE() - INTERVAL 4 DAY, '09:00:02'),
   'esp32_sensor_01', NULL, 'device_status', 'Board esp32_sensor_01 is online', 'device',
   JSON_OBJECT('online', TRUE, 'fw_version', '1.0.0'), NULL),

  (24, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:00'), TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:00'),
   NULL, 'light2', 'automation', 'Rule "Evening desk lamp" matched (motion + 55 lux)',
   'automation', JSON_OBJECT('rule_id', 5), 21);

-- ---------------------------------------------------- rule evaluations
INSERT INTO rule_evaluations
  (evaluation_id, rule_id, evaluated_at, matched, outcome, sensor_snapshot, detail, action_id) VALUES
  (1, 1, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:30:05'), TRUE, 'executed',
   JSON_OBJECT('temperature', 27.8, 'humidity', 61, 'brightness', 42, 'occupancy', TRUE, 'distance_cm', 185),
   'Motion + brightness 42 < 200 -> all lights ON', 1),
  (2, 5, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '20:32:00'), TRUE, 'executed',
   JSON_OBJECT('brightness', 55, 'occupancy', TRUE),
   'Evening lamp rule matched', 21),
  (3, 4, TIMESTAMP(CURDATE() - INTERVAL 1 DAY, '23:20:00'), TRUE, 'executed',
   JSON_OBJECT('temperature', 26.4), 'Temperature below 27 -> fan OFF', 6),
  (4, 1, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '19:12:00'), TRUE, 'executed',
   JSON_OBJECT('brightness', 15, 'occupancy', TRUE), 'Motion + dim -> lights ON', 7),
  (5, 2, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '20:45:00'), TRUE, 'executed',
   JSON_OBJECT('occupancy', FALSE), 'Room empty for 60s -> lights OFF', 8),
  (6, 3, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:05:00'), TRUE, 'executed',
   JSON_OBJECT('temperature', 31.2), 'Temperature above 30 -> fan ON', 9),
  (7, 3, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:06:00'), TRUE, 'deduped',
   JSON_OBJECT('temperature', 31.5), 'Fan already ON - command skipped', 9),
  (8, 1, TIMESTAMP(CURDATE() - INTERVAL 2 DAY, '14:06:00'), FALSE, 'no_change',
   JSON_OBJECT('brightness', 640, 'occupancy', TRUE), 'Brightness above threshold - no action', NULL),
  (9, 1, TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '21:00:00'), TRUE, 'executed',
   JSON_OBJECT('brightness', 30, 'occupancy', TRUE), 'Motion + dim -> lights ON', 15),
  (10, 2, TIMESTAMP(CURDATE() - INTERVAL 3 DAY, '22:00:00'), TRUE, 'executed',
   JSON_OBJECT('occupancy', FALSE), 'Room empty -> lights OFF', 16);
