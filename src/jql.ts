/**
 * k9o-jira — JQL pagination helpers.
 *
 * jqlAll: iterates pages via searchJql() until total is exhausted or the
 * maxTotal cap is hit. Uses Jira's startAt + maxResults cursor pattern.
 *
 * Default page size is 50 (well below Jira's 100 per-page ceiling).
 * Default maxTotal is 1000; can be overridden by the
 * backfill_max_issues_per_project feature flag in the sync backfill context.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { searchJql, type JiraIssueSearchResult } from "./outbound.ts";

const DEFAULT_PAGE_SIZE = 50;

/**
 * jqlAll — paginate a JQL query to completion, collecting all matching issues.
 *
 * @param maxTotal   Cap on total issues fetched (guards against runaway scans).
 *                   Default 1000. Pass Infinity to disable (not recommended in prod).
 * @param pageSize   Issues per page request (default 50).
 *
 * Returns the collected issues, the server-reported total, and a truncated flag
 * that is true when maxTotal was reached before the result set was exhausted.
 */
export async function jqlAll(
  cloudId: string,
  accessToken: string,
  jql: string,
  maxTotal: number = 1000,
  k9o: ExtensionClient,
  pageSize: number = DEFAULT_PAGE_SIZE,
): Promise<{ issues: JiraIssueSearchResult[]; total: number; truncated: boolean }> {
  const collected: JiraIssueSearchResult[] = [];
  let startAt = 0;
  let serverTotal = 0;

  while (true) {
    const remaining = maxTotal - collected.length;
    if (remaining <= 0) break;

    const batchSize = Math.min(pageSize, remaining);
    const page = await searchJql(cloudId, accessToken, jql, startAt, batchSize, k9o);

    serverTotal = page.total;

    if (page.issues.length === 0) break;

    collected.push(...page.issues);
    startAt += page.issues.length;

    // Reached the server-reported end
    if (startAt >= page.total) break;

    // Short page means we hit the end even if startAt < total
    if (page.issues.length < batchSize) break;
  }

  const truncated = collected.length >= maxTotal && collected.length < serverTotal;
  return { issues: collected, total: serverTotal, truncated };
}
