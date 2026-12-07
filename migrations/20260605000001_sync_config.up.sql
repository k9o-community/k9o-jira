-- k9o-jira v1.3.3 — per-cloud sync configuration written by the Console (PATCH /sync/config).
--
-- enabled_event_types: JSON array of Jira event names the page toggles; NULL = never configured (all enabled).
-- project_filter: JSON array of upper-case Jira project keys; empty = no filter.

ALTER TABLE jira_sync_state
  ADD COLUMN enabled_event_types JSONB,
  ADD COLUMN project_filter      JSONB NOT NULL DEFAULT '[]'::jsonb;
