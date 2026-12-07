-- k9o-jira — initial schema (6 tables).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_jira
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Raw event ledger + 4 materialised entity tables + per-cloud-id sync state.

CREATE TABLE jira_events (
  event_id              TEXT PRIMARY KEY,           -- X-Atlassian-Webhook-Identifier UUID
  event_type            TEXT NOT NULL,              -- "jira:issue_created" etc.
  issue_key             TEXT NOT NULL DEFAULT '',
  issue_id              TEXT NOT NULL DEFAULT '',
  project_key           TEXT NOT NULL DEFAULT '',
  account_id            TEXT NOT NULL DEFAULT '',
  cloud_id              TEXT NOT NULL DEFAULT '',
  payload               JSONB NOT NULL,
  received_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX jira_events_by_project_received
  ON jira_events (project_key, received_at DESC);
CREATE INDEX jira_events_by_type
  ON jira_events (event_type, received_at DESC);

CREATE TABLE jira_projects (
  cloud_id              TEXT NOT NULL,
  project_id            TEXT NOT NULL,
  project_key           TEXT NOT NULL,
  name                  TEXT NOT NULL DEFAULT '',
  project_type          TEXT NOT NULL DEFAULT '',
  lead_account_id       TEXT NOT NULL DEFAULT '',
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, project_id)
);

CREATE INDEX jira_projects_by_key
  ON jira_projects (cloud_id, project_key);

CREATE TABLE jira_issues (
  cloud_id              TEXT NOT NULL,
  issue_id              TEXT NOT NULL,
  issue_key             TEXT NOT NULL,
  project_key           TEXT NOT NULL,
  project_id            TEXT NOT NULL DEFAULT '',
  summary               TEXT NOT NULL DEFAULT '',
  status_name           TEXT NOT NULL DEFAULT '',
  status_category_key   TEXT NOT NULL DEFAULT '',
  priority_name         TEXT NOT NULL DEFAULT '',
  issuetype_name        TEXT NOT NULL DEFAULT '',
  assignee_account_id   TEXT NOT NULL DEFAULT '',
  reporter_account_id   TEXT NOT NULL DEFAULT '',
  created_at_seconds    BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds    BIGINT NOT NULL DEFAULT 0,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, issue_id)
);

CREATE INDEX jira_issues_by_key
  ON jira_issues (cloud_id, issue_key);
CREATE INDEX jira_issues_by_project
  ON jira_issues (cloud_id, project_key, status_name);

CREATE TABLE jira_comments (
  cloud_id              TEXT NOT NULL,
  issue_id              TEXT NOT NULL,
  comment_id            TEXT NOT NULL,
  author_account_id     TEXT NOT NULL DEFAULT '',
  body                  TEXT NOT NULL DEFAULT '',
  created_at_seconds    BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds    BIGINT NOT NULL DEFAULT 0,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, issue_id, comment_id)
);

CREATE INDEX jira_comments_by_issue
  ON jira_comments (cloud_id, issue_id, created_at_seconds DESC);

CREATE TABLE jira_users (
  cloud_id              TEXT NOT NULL,
  account_id            TEXT NOT NULL,
  display_name          TEXT NOT NULL DEFAULT '',
  email                 TEXT NOT NULL DEFAULT '',
  active                BOOLEAN NOT NULL DEFAULT true,
  last_event_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, account_id)
);

CREATE TABLE jira_sync_state (
  cloud_id              TEXT PRIMARY KEY,
  cloud_url             TEXT NOT NULL DEFAULT '',
  scope                 TEXT NOT NULL,
  last_event_id         TEXT,
  last_event_received   TIMESTAMPTZ,
  token_expires_at      BIGINT NOT NULL DEFAULT 0,
  installed_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
