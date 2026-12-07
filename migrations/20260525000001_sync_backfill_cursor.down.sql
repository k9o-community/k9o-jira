-- k9o-jira v1.2.0 — reverse backfill tracking migration.

ALTER TABLE jira_sync_state
  DROP COLUMN IF EXISTS backfill_cursor,
  DROP COLUMN IF EXISTS backfill_complete,
  DROP COLUMN IF EXISTS backfill_issues_synced;
