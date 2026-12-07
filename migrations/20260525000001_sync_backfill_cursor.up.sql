-- k9o-jira v1.2.0 — add backfill tracking columns to jira_sync_state.
--
-- backfill_cursor: startAt offset for resumable post-install backfill;
--   0 = not started or complete.
-- backfill_complete: true once the initial backfill finishes for this cloud site.
-- backfill_issues_synced: running count of issues written during backfill;
--   informational / Pathmaker operator visibility.

ALTER TABLE jira_sync_state
  ADD COLUMN backfill_cursor          BIGINT  NOT NULL DEFAULT 0,
  ADD COLUMN backfill_complete        BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN backfill_issues_synced   INTEGER NOT NULL DEFAULT 0;
