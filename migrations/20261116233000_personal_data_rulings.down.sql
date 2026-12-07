ALTER TABLE jira_comments DROP COLUMN author_email;
ALTER TABLE jira_comments ADD COLUMN author_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE jira_projects DROP COLUMN lead_email;
ALTER TABLE jira_projects ADD COLUMN lead_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE jira_issues ADD COLUMN reporter_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE jira_issues ADD COLUMN assignee_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE jira_events ADD COLUMN account_id TEXT NOT NULL DEFAULT '';
DROP TABLE jira_issue_people;
CREATE TABLE jira_sync_state (
  cloud_id                TEXT PRIMARY KEY,
  cloud_url               TEXT NOT NULL DEFAULT '',
  scope                   TEXT NOT NULL,
  last_event_id           TEXT,
  last_event_received     TIMESTAMPTZ,
  token_expires_at        BIGINT NOT NULL DEFAULT 0,
  installed_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  backfill_cursor         BIGINT NOT NULL DEFAULT 0,
  backfill_complete       BOOLEAN NOT NULL DEFAULT false,
  backfill_issues_synced  INTEGER NOT NULL DEFAULT 0,
  enabled_event_types     JSONB,
  project_filter          JSONB NOT NULL DEFAULT '[]'::jsonb
);
