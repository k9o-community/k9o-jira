-- Reverse of 20260521000001_add_jira_sprints.up.sql

DROP TABLE IF EXISTS jira_sprints;

CREATE TABLE jira_users (
  cloud_id              TEXT NOT NULL,
  account_id            TEXT NOT NULL,
  display_name          TEXT NOT NULL DEFAULT '',
  email                 TEXT NOT NULL DEFAULT '',
  active                BOOLEAN NOT NULL DEFAULT true,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, account_id)
);
