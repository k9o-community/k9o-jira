/**
 * k9o-jira — webhook receiver.
 *
 * An Atlassian Connect app delivers Jira webhooks with `Authorization: JWT <token>` (HS256, the app's
 * shared secret). The GATEWAY verifies the token before dispatch (`atlassian-jwt`, 60 s clock tolerance on `exp`,
 * `qsh` bound to method, path and query; D-009); nothing in this file verifies a signature or
 * holds the signing secret. The token does not cover the body, so a byte-identical redelivery inside `exp`
 * verifies again and dedupe is on the body hash (see NormalisedEvent.eventId), not the unsigned
 * `X-Atlassian-Webhook-Identifier` header.
 *
 * Event type is in the body as `webhookEvent`:
 *   "jira:issue_created" | "jira:issue_updated" | ... | "ping"
 */

export type JiraEventType =
  | "jira:issue_created"
  | "jira:issue_updated"
  | "jira:issue_deleted"
  | "jira:issue_transitioned"
  | "comment_created"
  | "comment_updated"
  | "comment_deleted"
  | "jira:version_released"
  | "jira:version_created"
  | "sprint_started"
  | "sprint_closed"
  | "project_created"
  | "project_updated"
  | "user_updated"
  | "ping"
  | "unknown";

export type NormalisedEvent = {
  eventType: JiraEventType;
  /**
   * Dedupe key. Derived from the SIGNED raw body (`sha256:<hex>`), never from a header: Jira signs
   * only the body, so `X-Atlassian-Webhook-Identifier` is attacker-controllable and a replay with a
   * fresh header would otherwise bypass the delivery ledger. Jira's own retries resend the same
   * bytes, so they still collapse to one key.
   */
  eventId: string;
  /** X-Atlassian-Webhook-Identifier, for tracing only. UNSIGNED: never use it as an identity or dedupe key. */
  deliveryId?: string;
  /** Issue key e.g. "PROJ-123" — from body.issue.key */
  issueKey: string;
  /** Issue numeric ID — from body.issue.id */
  issueId: string;
  /** Project key — from body.issue.fields.project.key */
  projectKey: string;
  /** Project numeric ID — from body.issue.fields.project.id */
  projectId: string;
  /** Actor account ID — from body.user.accountId */
  accountId: string;
  /** Raw event payload, used by the entity extractors only. The ledger stores `ledgerPayload(payload)`, never this. */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  "jira:issue_created",
  "jira:issue_updated",
  "jira:issue_deleted",
  "jira:issue_transitioned",
  "comment_created",
  "comment_updated",
  "comment_deleted",
  "jira:version_released",
  "jira:version_created",
  "sprint_started",
  "sprint_closed",
  "project_created",
  "project_updated",
  "user_updated",
  "ping",
]);

/** sha256 of a string, lower-case hex. */
export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * normaliseWebhook — convert a gateway-verified webhook into a NormalisedEvent.
 *
 * Event type comes from `body.webhookEvent`. `eventId` is the caller-supplied dedupe key, the
 * `sha256:<hex>` hash of the signed raw body (never the unsigned X-Atlassian-Webhook-Identifier header).
 *
 * K9O synthesis: if webhookEvent is "jira:issue_updated" and the body
 * carries a changelog.items entry with field === "status", the event type
 * is synthesized to "jira:issue_transitioned". Atlassian does not natively
 * emit a jira:issue_transitioned event; K9O normalises it from the changelog.
 */
export function normaliseWebhook(
  eventId: string | undefined,
  body: Record<string, unknown>,
): NormalisedEvent {
  const rawEventType = String(body["webhookEvent"] ?? "").trim();
  let eventType: JiraEventType = (
    KNOWN_EVENT_TYPES.has(rawEventType) ? rawEventType : "unknown"
  ) as JiraEventType;

  // Synthesize jira:issue_transitioned from jira:issue_updated + status changelog
  if (eventType === "jira:issue_updated") {
    const changelog = body["changelog"] as Record<string, unknown> | undefined;
    const items = (changelog?.["items"] as Record<string, unknown>[] | undefined) ?? [];
    if (items.some((item) => String(item["field"] ?? "") === "status")) {
      eventType = "jira:issue_transitioned";
    }
  }

  const issue = body["issue"] as Record<string, unknown> | undefined;
  const fields = issue?.["fields"] as Record<string, unknown> | undefined;
  const project = fields?.["project"] as Record<string, unknown> | undefined;
  const user = body["user"] as Record<string, unknown> | undefined;

  return {
    eventType,
    eventId: String(eventId ?? ""),
    issueKey: String(issue?.["key"] ?? ""),
    issueId: String(issue?.["id"] ?? ""),
    projectKey: String(project?.["key"] ?? ""),
    projectId: String(project?.["id"] ?? ""),
    accountId: String(user?.["accountId"] ?? ""),
    payload: body,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors — pull row shapes for materialised view inserts
// ---------------------------------------------------------------------------

/**
 * The email Jira returned for a person (`emailAddress`), trimmed and lower-cased (the erasure subject), else null.
 * Jira often hides it. The webhook's `user` (whoever caused the event) stands in when it is that same account.
 * A Jira account id is never kept: with no email the person is stored as null.
 */
export function personEmail(person: unknown, actor: unknown): string | null {
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(person)) return null;
  let raw: unknown = person["emailAddress"];
  if (
    typeof raw !== "string" &&
    isObj(actor) &&
    typeof person["accountId"] === "string" &&
    person["accountId"] !== "" &&
    actor["accountId"] === person["accountId"]
  ) {
    raw = actor["emailAddress"];
  }
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email === "" ? null : email;
}

export type IssueRow = {
  cloudId: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  projectId: string;
  summary: string;
  statusName: string;
  statusCategoryKey: string;
  priorityName: string;
  issuetypeName: string;
  /** Email Jira returned for the assignee / reporter; null when none came back. */
  assigneeEmail: string | null;
  reporterEmail: string | null;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractIssueRow(event: NormalisedEvent, cloudId: string): IssueRow | null {
  const isIssueEvent =
    event.eventType === "jira:issue_created" ||
    event.eventType === "jira:issue_updated" ||
    event.eventType === "jira:issue_transitioned" ||
    event.eventType === "jira:issue_deleted";
  if (!isIssueEvent) return null;

  const issue = event.payload["issue"] as Record<string, unknown> | undefined;
  if (!issue) return null;

  const fields = issue["fields"] as Record<string, unknown> | undefined;
  const status = fields?.["status"] as Record<string, unknown> | undefined;
  const statusCategory = status?.["statusCategory"] as Record<string, unknown> | undefined;
  const priority = fields?.["priority"] as Record<string, unknown> | undefined;
  const issuetype = fields?.["issuetype"] as Record<string, unknown> | undefined;
  const assignee = fields?.["assignee"] as Record<string, unknown> | undefined;
  const reporter = fields?.["reporter"] as Record<string, unknown> | undefined;
  const project = fields?.["project"] as Record<string, unknown> | undefined;

  return {
    cloudId,
    issueId: String(issue["id"] ?? ""),
    issueKey: String(issue["key"] ?? ""),
    projectKey: String(project?.["key"] ?? ""),
    projectId: String(project?.["id"] ?? ""),
    summary: String(fields?.["summary"] ?? ""),
    statusName: String(status?.["name"] ?? ""),
    statusCategoryKey: String(statusCategory?.["key"] ?? ""),
    priorityName: String(priority?.["name"] ?? ""),
    issuetypeName: String(issuetype?.["name"] ?? ""),
    assigneeEmail: personEmail(assignee, event.payload["user"]),
    reporterEmail: personEmail(reporter, event.payload["user"]),
    createdAtSeconds: parseIsoToSeconds(fields?.["created"]),
    updatedAtSeconds: parseIsoToSeconds(fields?.["updated"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type CommentRow = {
  cloudId: string;
  issueId: string;
  commentId: string;
  authorEmail: string | null;
  body: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractCommentRow(event: NormalisedEvent, cloudId: string): CommentRow | null {
  const isCommentEvent =
    event.eventType === "comment_created" ||
    event.eventType === "comment_updated" ||
    event.eventType === "comment_deleted";
  if (!isCommentEvent) return null;

  const comment = event.payload["comment"] as Record<string, unknown> | undefined;
  if (!comment) return null;

  const author = comment["author"] as Record<string, unknown> | undefined;

  return {
    cloudId,
    issueId: event.issueId,
    commentId: String(comment["id"] ?? ""),
    authorEmail: personEmail(author, event.payload["user"]),
    body: String(comment["body"] ?? ""),
    createdAtSeconds: parseIsoToSeconds(comment["created"]),
    updatedAtSeconds: parseIsoToSeconds(comment["updated"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type SprintRow = {
  cloudId: string;
  sprintId: string;
  boardId: string;
  name: string;
  state: string;
  goal: string;
  startDateSeconds: number;
  endDateSeconds: number;
  completeDate: number;
  lastEventAtMs: number;
};

/**
 * extractSprintRow — pull sprint entity row from sprint_started / sprint_closed events.
 *
 * Atlassian places the sprint object at body.sprint. Returns null for non-sprint events.
 */
export function extractSprintRow(event: NormalisedEvent, cloudId: string): SprintRow | null {
  const isSprintEvent =
    event.eventType === "sprint_started" ||
    event.eventType === "sprint_closed";
  if (!isSprintEvent) return null;

  const sprint = event.payload["sprint"] as Record<string, unknown> | undefined;
  if (!sprint) return null;

  return {
    cloudId,
    sprintId: String(sprint["id"] ?? ""),
    boardId: String(sprint["originBoardId"] ?? ""),
    name: String(sprint["name"] ?? ""),
    state: String(sprint["state"] ?? ""),
    goal: String(sprint["goal"] ?? ""),
    startDateSeconds: parseIsoToSeconds(sprint["startDate"]),
    endDateSeconds: parseIsoToSeconds(sprint["endDate"]),
    completeDate: parseIsoToSeconds(sprint["completeDate"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type ProjectRow = {
  cloudId: string;
  projectId: string;
  projectKey: string;
  name: string;
  projectTypeKey: string;
  leadEmail: string | null;
  lastEventAtMs: number;
};

/**
 * extractProjectRow — pull project entity row from project_created / project_updated events.
 *
 * Atlassian places the project object at body.project. Returns null for
 * non-project events.
 */
export function extractProjectRow(event: NormalisedEvent, cloudId: string): ProjectRow | null {
  const isProjectEvent =
    event.eventType === "project_created" ||
    event.eventType === "project_updated";
  if (!isProjectEvent) return null;

  const project = event.payload["project"] as Record<string, unknown> | undefined;
  if (!project) return null;

  const lead = project["projectLead"] as Record<string, unknown> | undefined;

  return {
    cloudId,
    projectId: String(project["id"] ?? ""),
    projectKey: String(project["key"] ?? ""),
    name: String(project["name"] ?? ""),
    projectTypeKey: String(project["projectTypeKey"] ?? ""),
    leadEmail: personEmail(lead, event.payload["user"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

function parseIsoToSeconds(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
