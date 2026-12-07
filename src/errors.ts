/**
 * JIRA_* error code enum — extension-typed-binding namespace per Rule 1 + Rule 2.
 * K9O_* platform codes are emitted by the gateway substrate; these are
 * extension-domain codes surfaced to Stack-SDK consumers and Pathmaker operators.
 */

export const JiraErrorCode = {
  /** Atlassian rate-limit ceiling reached; consumer should honour Retry-After. */
  JIRA_API_RATE_LIMITED: "JIRA_API_RATE_LIMITED",
  /** OAuth refresh token exchange failed; background tick detected expiry. */
  JIRA_TOKEN_REFRESH_FAILED: "JIRA_TOKEN_REFRESH_FAILED",
  /** accessible-resources returned no eligible Jira Cloud site at install time. */
  JIRA_CLOUD_ID_NOT_DISCOVERED: "JIRA_CLOUD_ID_NOT_DISCOVERED",
  /** JQL expression is syntactically invalid; Atlassian diagnostic included in details. */
  JIRA_JQL_PARSE_ERROR: "JIRA_JQL_PARSE_ERROR",
  /** Outbound call targeted an issue that no longer exists. */
  JIRA_ISSUE_NOT_FOUND: "JIRA_ISSUE_NOT_FOUND",
} as const;

export type JiraErrorCode = (typeof JiraErrorCode)[keyof typeof JiraErrorCode];
