-- k9o-jira v1.3.3 — reverse sync configuration migration.

ALTER TABLE jira_sync_state
  DROP COLUMN IF EXISTS enabled_event_types,
  DROP COLUMN IF EXISTS project_filter;
