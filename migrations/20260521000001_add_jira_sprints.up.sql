-- k9o-jira v1.1.0 — add jira_sprints table; drop jira_users.
--
-- jira_sprints materialises Sprint entities from sprint_started / sprint_closed
-- webhook events. jira_users is removed: User identity is managed by Gate IAK
-- (the platform-native identity substrate); a separate extension-owned user
-- materialisation table duplicates that concern without spec grounding.

CREATE TABLE jira_sprints (
  cloud_id              TEXT NOT NULL,
  sprint_id             TEXT NOT NULL,
  board_id              TEXT NOT NULL DEFAULT '',
  name                  TEXT NOT NULL DEFAULT '',
  state                 TEXT NOT NULL DEFAULT '',
  goal                  TEXT NOT NULL DEFAULT '',
  start_date_seconds    BIGINT NOT NULL DEFAULT 0,
  end_date_seconds      BIGINT NOT NULL DEFAULT 0,
  complete_date         BIGINT NOT NULL DEFAULT 0,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, sprint_id)
);

CREATE INDEX jira_sprints_by_board
  ON jira_sprints (cloud_id, board_id, state);

DROP TABLE IF EXISTS jira_users;
