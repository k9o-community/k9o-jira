-- k9o-jira: drop the table nothing creates a row in (and the two routes that read and wrote it), stop storing Jira account ids,
-- and keep the people of an issue, comment and project as emails.
DROP TABLE jira_sync_state;
CREATE TABLE jira_issue_people (
  cloud_id   TEXT NOT NULL,
  issue_id   TEXT NOT NULL,
  role       TEXT NOT NULL,
  email      TEXT,
  PRIMARY KEY (cloud_id, issue_id, role)
);
ALTER TABLE jira_events DROP COLUMN account_id;
ALTER TABLE jira_issues DROP COLUMN assignee_account_id;
ALTER TABLE jira_issues DROP COLUMN reporter_account_id;
ALTER TABLE jira_projects DROP COLUMN lead_account_id;
ALTER TABLE jira_projects ADD COLUMN lead_email TEXT;
ALTER TABLE jira_comments DROP COLUMN author_account_id;
ALTER TABLE jira_comments ADD COLUMN author_email TEXT;
