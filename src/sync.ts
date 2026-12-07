/**
 * k9o-jira — post-install historical sync backfill.
 *
 * runBackfill: for each project key, issues a JQL query to paginate historical
 * issues up to maxIssuesPerProject (default 1000; controlled by the
 * backfill_max_issues_per_project feature flag in FEATURE_FLAG_DEFAULTS in src/defaults.ts).
 *
 * Results are returned (not upserted) so the caller can batch-write via
 * k9o.tables. This keeps the sync function pure + testable without a live DB.
 *
 * Background logic (WASM) invokes this after installComplete writes the initial
 * sync state row. This function keeps no progress of its own.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { jqlAll } from "./jql.ts";
import type { JiraIssueSearchResult } from "./outbound.ts";

export type BackfillResult = {
  /** Jira project key (e.g. "PROJ") */
  projectKey: string;
  /** Number of issues fetched for this project */
  issuesFetched: number;
  /** True when maxIssuesPerProject cap was reached before exhausting results */
  truncated: boolean;
};

/**
 * runBackfill — fetch historical issues for the given project keys via JQL.
 *
 * JQL per project: `project = "{key}" ORDER BY created ASC`
 *
 * Returns the flat issue list plus a per-project BackfillResult summary.
 * The caller is responsible for upserting issues into jira_issues via
 * k9o.tables after the backfill completes.
 */
export async function runBackfill(
  cloudId: string,
  accessToken: string,
  projectKeys: string[],
  maxIssuesPerProject: number = 1000,
  k9o: ExtensionClient,
): Promise<{ results: BackfillResult[]; issues: JiraIssueSearchResult[] }> {
  const results: BackfillResult[] = [];
  const allIssues: JiraIssueSearchResult[] = [];

  for (const key of projectKeys) {
    const jql = `project = "${key}" ORDER BY created ASC`;
    const { issues, truncated } = await jqlAll(
      cloudId,
      accessToken,
      jql,
      maxIssuesPerProject,
      k9o,
    );
    results.push({ projectKey: key, issuesFetched: issues.length, truncated });
    allIssues.push(...issues);
  }

  return { results, issues: allIssues };
}
