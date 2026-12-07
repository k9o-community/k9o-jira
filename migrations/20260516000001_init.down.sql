-- k9o-jira — rollback initial schema.
-- Drop all 6 tables in reverse dependency order.

DROP TABLE IF EXISTS jira_sync_state;
DROP TABLE IF EXISTS jira_users;
DROP TABLE IF EXISTS jira_comments;
DROP TABLE IF EXISTS jira_issues;
DROP TABLE IF EXISTS jira_projects;
DROP TABLE IF EXISTS jira_events;
