/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=atlassian-jwt, Authorization]`); no
 * signature is checked and no signing secret is read here. The function holds no module state.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is `sha256:<hex>` of the raw signed body, the same key `handleWebhook` uses. Jira signs
 *     only the body, so the unsigned `X-Atlassian-Webhook-Identifier` header is never an identity;
 *     the gateway `deliveryId` is not used either (a replay gets a fresh one);
 *   - the ledger row in `jira_events` is written LAST, so a retry after a partial failure finds no
 *     ledger row and re-applies the entity upserts, which are idempotent on their primary keys;
 *   - a retry after full success finds the ledger row and returns `duplicate`.
 *
 * cloud_id: Jira webhook bodies do not carry the cloud id and this function has no install state, so
 * it is "" (the same default `processEvent` uses).
 *
 * People: a Jira account id is never stored. The reporter and assignee of an issue are rows of `jira_issue_people`
 * (cloud, issue, role, email); a comment author and a project lead are an email column. The email is the one Jira
 * returned (`emailAddress`, which Jira often hides), trimmed and lower-cased, or null when none came back.
 *
 * Not guaranteed here: ordering. Entity upserts are last-write-wins, so an older event arriving late
 * can overwrite a newer state until the entity is next updated.
 */
import {
  extractCommentRow,
  extractIssueRow,
  extractProjectRow,
  extractSprintRow,
  normaliseWebhook,
  sha256Hex,
  type NormalisedEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export type IngestResult =
  | { status: "applied"; event_id: string; event_type: string; tables_written: string[] }
  | { status: "duplicate"; event_id: string }
  | { status: "ignored"; reason: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (isObject(delivery.json)) return delivery.json;
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (isObject(parsed)) return parsed;
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

/**
 * Returns the first row in which EVERY filter column equals the requested value, else undefined.
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate, never invent one); a missed
 * duplicate is harmless because entity upserts are idempotent.
 */
export function rowWithKey(
  rows: ReadonlyArray<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  if (entries.length === 0) return undefined;
  return rows.find((r) => entries.every(([k, v]) => r[k] === v));
}

/**
 * The event ledger keeps ids and event names only. A Jira webhook body carries the whole issue (description,
 * custom fields, assignee and reporter names and emails), comment bodies, the changelog and the actor, and the
 * ledger is plain operational storage with no retention. The entity tables keep the fields they need themselves.
 * The ledger `event_id` is the sha256 of the raw body (not X-Atlassian-Webhook-Identifier).
 */
export function ledgerPayload(body: Record<string, unknown>): Record<string, unknown> {
  const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
  const scalar = (v: unknown): string | number | null =>
    typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : null;
  const issue = obj(body["issue"]);
  const issueProject = obj(obj(issue["fields"])["project"]);
  const bodyProject = obj(body["project"]);
  return {
    webhookEvent: scalar(body["webhookEvent"]),
    issue_id: scalar(issue["id"]),
    issue_key: scalar(issue["key"]),
    project_id: scalar(issueProject["id"]) ?? scalar(bodyProject["id"]),
    timestamp: scalar(body["timestamp"]),
  };
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  const eventId = `sha256:${await sha256Hex(delivery.body)}`;
  const event: NormalisedEvent = { ...normaliseWebhook(eventId, body), receivedAtMs: nowMs };

  const seenFilter = { event_id: eventId };
  const seen = await tables.query("jira_events", seenFilter, { limit: 1 });
  if (rowWithKey(seen.rows, seenFilter) !== undefined) return { status: "duplicate", event_id: eventId };

  const cloudId = "";
  const written: string[] = [];
  const stamp = new Date(nowMs).toISOString();

  const project = extractProjectRow(event, cloudId);
  if (project !== null && project.projectId !== "") {
    await tables.upsert(
      "jira_projects",
      {
        cloud_id: project.cloudId,
        project_id: project.projectId,
        project_key: project.projectKey,
        name: project.name,
        project_type: project.projectTypeKey,
        lead_email: project.leadEmail,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "project_id"] },
    );
    written.push("jira_projects");
  }

  const issue = extractIssueRow(event, cloudId);
  if (issue !== null && issue.issueId !== "") {
    await tables.upsert(
      "jira_issues",
      {
        cloud_id: issue.cloudId,
        issue_id: issue.issueId,
        issue_key: issue.issueKey,
        project_key: issue.projectKey,
        project_id: issue.projectId,
        summary: issue.summary,
        status_name: issue.statusName,
        status_category_key: issue.statusCategoryKey,
        priority_name: issue.priorityName,
        issuetype_name: issue.issuetypeName,
        created_at_seconds: issue.createdAtSeconds,
        updated_at_seconds: issue.updatedAtSeconds,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "issue_id"] },
    );
    written.push("jira_issues");
    // A role is written even when Jira returned no email (null), so an assignee who is removed, or who has no
    // email, overwrites the earlier address.
    for (const [role, email] of [["assignee", issue.assigneeEmail], ["reporter", issue.reporterEmail]] as const) {
      await tables.upsert(
        "jira_issue_people",
        { cloud_id: issue.cloudId, issue_id: issue.issueId, role, email },
        { conflictTarget: ["cloud_id", "issue_id", "role"] },
      );
    }
    written.push("jira_issue_people");
  }

  const comment = extractCommentRow(event, cloudId);
  if (comment !== null && comment.commentId !== "") {
    await tables.upsert(
      "jira_comments",
      {
        cloud_id: comment.cloudId,
        issue_id: comment.issueId,
        comment_id: comment.commentId,
        author_email: comment.authorEmail,
        body: comment.body,
        created_at_seconds: comment.createdAtSeconds,
        updated_at_seconds: comment.updatedAtSeconds,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "issue_id", "comment_id"] },
    );
    written.push("jira_comments");
  }

  const sprint = extractSprintRow(event, cloudId);
  if (sprint !== null && sprint.sprintId !== "") {
    await tables.upsert(
      "jira_sprints",
      {
        cloud_id: sprint.cloudId,
        sprint_id: sprint.sprintId,
        board_id: sprint.boardId,
        name: sprint.name,
        state: sprint.state,
        goal: sprint.goal,
        start_date_seconds: sprint.startDateSeconds,
        end_date_seconds: sprint.endDateSeconds,
        complete_date: sprint.completeDate,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "sprint_id"] },
    );
    written.push("jira_sprints");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "jira_events",
    {
      event_id: eventId,
      event_type: event.eventType,
      issue_key: event.issueKey,
      issue_id: event.issueId,
      project_key: event.projectKey,
      cloud_id: cloudId,
      payload: ledgerPayload(event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["event_id"] },
  );
  written.push("jira_events");

  return { status: "applied", event_id: eventId, event_type: event.eventType, tables_written: written };
}
