/**
 * k9o-jira — outbound REST API surface.
 *
 * Proxies Atlassian Jira REST API v3 calls (and Agile v1.0 for sprints) through
 * the K9O egress proxy (k9o.fetch). All calls require a cloudId + Bearer access
 * token obtained at install time and maintained by the token rotation tick.
 *
 * Base URL pattern:
 *   REST v3:  https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/
 *   Agile:    https://api.atlassian.com/ex/jira/{cloudId}/rest/agile/1.0/
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { JiraErrorCode } from "./errors.ts";

const JIRA_REST_V3 = (cloudId: string) =>
  `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3`;

const JIRA_AGILE = (cloudId: string) =>
  `https://api.atlassian.com/ex/jira/${cloudId}/rest/agile/1.0`;

function bearerHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function handleJiraResponse<T>(res: Response, label: string): Promise<T> {
  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After") ?? "60";
    throw Object.assign(
      new Error(`Jira rate limit reached; retry after ${retryAfter}s`),
      { code: JiraErrorCode.JIRA_API_RATE_LIMITED, retryAfter },
    );
  }
  if (res.status === 404) {
    throw Object.assign(
      new Error(`Jira resource not found: ${label}`),
      { code: JiraErrorCode.JIRA_ISSUE_NOT_FOUND },
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "(unreadable)");
    let msg = text;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const errs = parsed["errorMessages"] as unknown[] | undefined;
      msg = String(parsed["message"] ?? (errs?.[0]) ?? text);
    } catch { /* use raw */ }
    throw new Error(`Jira ${label} HTTP ${res.status}: ${msg}`);
  }
  // 204 No Content
  if (res.status === 204) return undefined as unknown as T;
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

export type IssueFields = {
  project: { key: string };
  summary: string;
  issuetype: { name: string };
  [key: string]: unknown;
};

export type CreatedIssue = {
  id: string;
  key: string;
  self: string;
};

/**
 * createIssue — POST /rest/api/3/issue
 */
export async function createIssue(
  cloudId: string,
  accessToken: string,
  fields: IssueFields,
  k9o: ExtensionClient,
): Promise<CreatedIssue> {
  const res = await k9o.fetch(`${JIRA_REST_V3(cloudId)}/issue`, {
    method: "POST",
    headers: bearerHeaders(accessToken),
    body: JSON.stringify({ fields }),
  });
  return handleJiraResponse<CreatedIssue>(res, "issues.create");
}

/**
 * transitionIssue — POST /rest/api/3/issue/{issueIdOrKey}/transitions
 * transitionId obtained via GET /issue/{key}/transitions.
 */
export async function transitionIssue(
  cloudId: string,
  accessToken: string,
  issueIdOrKey: string,
  transitionId: string,
  k9o: ExtensionClient,
): Promise<void> {
  const res = await k9o.fetch(
    `${JIRA_REST_V3(cloudId)}/issue/${encodeURIComponent(issueIdOrKey)}/transitions`,
    {
      method: "POST",
      headers: bearerHeaders(accessToken),
      body: JSON.stringify({ transition: { id: transitionId } }),
    },
  );
  await handleJiraResponse<void>(res, "issues.transition");
}

/**
 * addComment — POST /rest/api/3/issue/{issueIdOrKey}/comment
 *
 * Uses Atlassian Document Format (ADF) for the comment body per REST API v3
 * requirements. The plain text string is wrapped in a paragraph node.
 */
export async function addComment(
  cloudId: string,
  accessToken: string,
  issueIdOrKey: string,
  commentText: string,
  k9o: ExtensionClient,
): Promise<{ id: string; self: string }> {
  const res = await k9o.fetch(
    `${JIRA_REST_V3(cloudId)}/issue/${encodeURIComponent(issueIdOrKey)}/comment`,
    {
      method: "POST",
      headers: bearerHeaders(accessToken),
      body: JSON.stringify({
        body: {
          type: "doc",
          version: 1,
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: commentText }],
            },
          ],
        },
      }),
    },
  );
  return handleJiraResponse<{ id: string; self: string }>(res, "issues.addComment");
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export type JiraProject = {
  id: string;
  key: string;
  name: string;
  projectTypeKey: string;
  lead?: { accountId: string; displayName?: string };
};

/**
 * listProjects — GET /rest/api/3/project/search (paginated)
 * Returns projects the token has access to.
 */
export async function listProjects(
  cloudId: string,
  accessToken: string,
  opts: { startAt?: number; maxResults?: number },
  k9o: ExtensionClient,
): Promise<{ values: JiraProject[]; total: number; isLast: boolean }> {
  const params = new URLSearchParams({
    startAt: String(opts.startAt ?? 0),
    maxResults: String(opts.maxResults ?? 50),
  });
  const res = await k9o.fetch(
    `${JIRA_REST_V3(cloudId)}/project/search?${params}`,
    {
      method: "GET",
      headers: bearerHeaders(accessToken),
    },
  );
  return handleJiraResponse<{ values: JiraProject[]; total: number; isLast: boolean }>(
    res,
    "projects.list",
  );
}

/**
 * getProject — GET /rest/api/3/project/{projectIdOrKey}
 */
export async function getProject(
  cloudId: string,
  accessToken: string,
  projectIdOrKey: string,
  k9o: ExtensionClient,
): Promise<JiraProject> {
  const res = await k9o.fetch(
    `${JIRA_REST_V3(cloudId)}/project/${encodeURIComponent(projectIdOrKey)}`,
    {
      method: "GET",
      headers: bearerHeaders(accessToken),
    },
  );
  return handleJiraResponse<JiraProject>(res, "projects.get");
}

// ---------------------------------------------------------------------------
// Sprints (Agile API)
// ---------------------------------------------------------------------------

export type JiraSprint = {
  id: number;
  name: string;
  state: string;
  startDate?: string;
  endDate?: string;
  completeDate?: string;
  originBoardId?: number;
};

/**
 * listSprints — GET /rest/agile/1.0/board/{boardId}/sprint
 * state filter: "active" | "closed" | "future" (optional; omit for all states)
 */
export async function listSprints(
  cloudId: string,
  accessToken: string,
  boardId: string,
  opts: { state?: string; startAt?: number; maxResults?: number },
  k9o: ExtensionClient,
): Promise<{ values: JiraSprint[]; total: number; isLast: boolean }> {
  const params = new URLSearchParams({
    startAt: String(opts.startAt ?? 0),
    maxResults: String(opts.maxResults ?? 50),
  });
  if (opts.state) params.set("state", opts.state);

  const res = await k9o.fetch(
    `${JIRA_AGILE(cloudId)}/board/${encodeURIComponent(boardId)}/sprint?${params}`,
    {
      method: "GET",
      headers: bearerHeaders(accessToken),
    },
  );
  return handleJiraResponse<{ values: JiraSprint[]; total: number; isLast: boolean }>(
    res,
    "sprints.list",
  );
}

// ---------------------------------------------------------------------------
// JQL search (single page — see src/jql.ts for paginated aggregation)
// ---------------------------------------------------------------------------

export type JiraIssueSearchResult = {
  id: string;
  key: string;
  fields: Record<string, unknown>;
};

/**
 * searchJql — GET /rest/api/3/search
 *
 * Returns a single page of JQL results. Use jqlAll() in src/jql.ts for
 * multi-page aggregation.
 */
export async function searchJql(
  cloudId: string,
  accessToken: string,
  jql: string,
  startAt: number,
  maxResults: number,
  k9o: ExtensionClient,
): Promise<{
  issues: JiraIssueSearchResult[];
  total: number;
  startAt: number;
  maxResults: number;
}> {
  if (!jql.trim()) {
    throw Object.assign(new Error("JQL expression is empty"), {
      code: JiraErrorCode.JIRA_JQL_PARSE_ERROR,
    });
  }
  const params = new URLSearchParams({
    jql,
    startAt: String(startAt),
    maxResults: String(maxResults),
  });
  const res = await k9o.fetch(`${JIRA_REST_V3(cloudId)}/search?${params}`, {
    method: "GET",
    headers: bearerHeaders(accessToken),
  });
  return handleJiraResponse<{
    issues: JiraIssueSearchResult[];
    total: number;
    startAt: number;
    maxResults: number;
  }>(res, "search.jql");
}
