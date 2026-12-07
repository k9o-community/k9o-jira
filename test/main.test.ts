import { describe, expect, test, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { FEATURE_FLAG_DEFAULTS, getFeatureFlagNumber } from "../src/defaults.ts";
import {
  installStart,
  installComplete,
  uninstall,
  handleWebhook,
  processEvent,
  normaliseWebhook,
  extractSprintRow,
  extractProjectRow,
  tokenRotationTick,
  JIRA_FEATURE_FLAG_DEFAULTS,
  JiraErrorCode,
  type InstallStartPayload,
} from "../src/main.ts";
import {
  authorizationUrl,
  type OAuthConfig,
} from "../src/oauth.ts";
import {
  extractIssueRow,
  extractCommentRow,
  type NormalisedEvent,
} from "../src/webhook.ts";
import {
  createIssue,
  transitionIssue,
  addComment,
  listProjects,
  getProject,
  listSprints,
  searchJql,
} from "../src/outbound.ts";
import { jqlAll } from "../src/jql.ts";
import { runBackfill } from "../src/sync.ts";
import { createExtensionClient as _createExtensionClient } from "@k9o/extension-runtime";

const TEST_CTX = {
  pluginToken: "tok_test_jira",
  baseUrl: "https://api.k9o.test/v2",
  projectId: "proj_test_jira",
  projectSlug: "test-jira",
  extensionSlug: "jira",
} as const;

const TEST_OAUTH_CONFIG: OAuthConfig = {
  clientId: "jira-client-id-test",
  clientSecret: "jira-client-secret-test",
  redirectUri: "https://api.k9o.io/v2/projects/proj_test/extensions/k9o-jira/oauth/callback",
  scopes: ["read:jira-work", "write:jira-work", "offline_access"],
};

const TEST_DECRYPTED_PLAINTEXT = "jira-decrypted-plaintext-deadbeef-abcdef1234";

function makeJiraFetch(opts: {
  tokenStatus?: number;
  tokenBody?: object;
} = {}): {
  fetchFn: typeof globalThis.fetch;
  calls: { url: string; body: unknown; headers: Record<string, string> }[];
} {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  let kiboEncrypts = 0;

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown;
    if (init?.body) {
      const raw = String(init.body);
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, body, headers });

    if (url.includes("/kibo/encrypt")) {
      kiboEncrypts++;
      return new Response(
        JSON.stringify({
          data: { ciphertext: `ct_${kiboEncrypts}`, keyId: "key_jira" },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/kibo/decrypt")) {
      return new Response(
        JSON.stringify({
          data: { plaintext: btoa(TEST_DECRYPTED_PLAINTEXT) },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/egress")) {
      // The egress proxy wraps outbound calls: body.url is the actual target URL
      const proxyBody = body as { url?: string } | undefined;
      const targetUrl = String(proxyBody?.url ?? "");

      // accessible-resources discovery call
      if (targetUrl.includes("accessible-resources")) {
        return new Response(
          JSON.stringify([
            { id: "cloud-id-test-001", url: "https://test.atlassian.net", name: "Test Site" },
          ]),
          { status: 200 },
        );
      }
      // token exchange / refresh (oauth/token)
      if (opts.tokenBody !== undefined) {
        return new Response(JSON.stringify(opts.tokenBody), { status: opts.tokenStatus ?? 200 });
      }
      return new Response(
        JSON.stringify({
          access_token: "atl_access_token_test",
          refresh_token: "atl_refresh_token_test",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "read:jira-work write:jira-work offline_access",
        }),
        { status: opts.tokenStatus ?? 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, calls };
}

beforeEach(() => { uninstall(); });

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

describe("k9o-jira manifest", () => {
  test("slug is 'jira'", () => {
    expect(manifest.slug).toBe("jira");
  });

  test("version is 1.4.3", () => {
    expect(manifest.version).toBe("1.4.3");
  });

  test("attribution.built_by is 'kilimanjaro'", () => {
    expect(manifest.attribution?.built_by).toBe("kilimanjaro");
    expect(manifest.attribution?.trailblazer).toBeUndefined();
  });

  test("declares schema with 6 owned tables including jira_sprints (not jira_users)", () => {
    expect(manifest.schema?.tables).toHaveLength(6);
    expect(manifest.schema?.tables).toContain("jira_events");
    expect(manifest.schema?.tables).toContain("jira_projects");
    expect(manifest.schema?.tables).toContain("jira_issues");
    expect(manifest.schema?.tables).toContain("jira_sprints");
    expect(manifest.schema?.tables).toContain("jira_comments");
    expect(manifest.schema?.tables).not.toContain("jira_sync_state");
    expect(manifest.schema?.tables).toContain("jira_issue_people");
    expect(manifest.external_endpoints ?? []).toEqual([]);
    expect(manifest.schema?.tables).not.toContain("jira_users");
  });

  test("declares 12 webhook subscribe qualifiers covering issue / comment / sprint / project", () => {
    const webhookPerm = manifest.permissions.find((p) => p.domain === "webhooks");
    expect(webhookPerm?.qualifier).toContain("jira.issue.created");
    expect(webhookPerm?.qualifier).toContain("jira.issue.updated");
    expect(webhookPerm?.qualifier).toContain("jira.issue.deleted");
    expect(webhookPerm?.qualifier).toContain("jira.issue.transitioned");
    expect(webhookPerm?.qualifier).toContain("jira.comment.created");
    expect(webhookPerm?.qualifier).toContain("jira.sprint.started");
    expect(webhookPerm?.qualifier).toContain("jira.sprint.closed");
    expect(webhookPerm?.qualifier).toContain("jira.project.created");
    expect(webhookPerm?.qualifier).toContain("jira.user.updated");
    expect(Array.isArray(webhookPerm?.qualifier) ? (webhookPerm?.qualifier as string[]).length : 0).toBe(12);
  });

  test("webhook ingress is declared for the gateway verifier (D-009): atlassian-jwt, Authorization header; no hooks", () => {
    const m = manifest as typeof manifest & { hooks?: unknown };
    expect(m.webhook_ingress).toEqual([
      {
        path: "/jira",
        signature_scheme: "atlassian-jwt",
        signature_header: "Authorization",
        signing_secret_ref: "kibo://webhook-secrets/jira",
        enabled: true,
      },
    ]);
    // The verifier reads `exp`: a declared window could only narrow its 60 s tolerance, so none is declared, and no timestamp header.
    const e = m.webhook_ingress![0] as Record<string, unknown>;
    expect(e["timestamp_header"]).toBeUndefined();
    expect(e["replay_protection_window_secs"]).toBeUndefined();
    expect(e["signature_prefix"]).toBeUndefined();
    expect(m.hooks).toBeUndefined();
  });

  test("free connector: no pricing block, no consumption_reward, no consumption-based field anywhere in the manifest", () => {
    expect(manifest.pricing).toBeUndefined();
    const json = JSON.stringify(manifest);
    expect(json).not.toContain("consumption_reward");
    expect(json).not.toContain("consumption_attribution");
  });

  test("surfaces.console declares bundle + 3 routes; background_logic.runtime_tier is wasm; runtime_api carries no prefix", () => {
    const console_ = manifest.surfaces?.console;
    expect(console_).not.toBeNull();
    if (console_ !== null) {
      expect(console_.bundle).toBe("./dist/console.js");
      expect(console_.routes).toHaveLength(3);
    }
    expect(manifest.surfaces?.background_logic?.runtime_tier).toBe("wasm");
    expect(manifest.surfaces?.runtime_api).toEqual({ spec: "./openapi.yaml", function: "host" });
  });
});

// ---------------------------------------------------------------------------
// OAuth helpers
// ---------------------------------------------------------------------------

describe("k9o-jira authorizationUrl", () => {
  test("builds authorize URL against auth.atlassian.com with required params", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "state-xyz");
    expect(url.startsWith("https://auth.atlassian.com/authorize?")).toBe(true);
    expect(url).toContain("client_id=jira-client-id-test");
    expect(url).toContain("response_type=code");
    expect(url).toContain("state=state-xyz");
  });

  test("contains audience=api.atlassian.com and prompt=consent for Atlassian 3LO", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "s");
    expect(url).toContain("audience=api.atlassian.com");
    expect(url).toContain("prompt=consent");
  });

  test("scopes are space-separated in the URL", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "s");
    // URLSearchParams encodes spaces as "+" — scope value contains the three scopes
    expect(url).toContain("scope=");
    // Decode and verify space-joined scopes are present
    const parsed = new URL(url);
    const scope = parsed.searchParams.get("scope") ?? "";
    expect(scope).toContain("read:jira-work");
    expect(scope).toContain("write:jira-work");
    expect(scope).toContain("offline_access");
  });
});

// ---------------------------------------------------------------------------
// Install start
// ---------------------------------------------------------------------------

describe("k9o-jira installStart", () => {
  function makePayload(): InstallStartPayload {
    return {
      config: {
        JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
        JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
        JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
        JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
      },
      state: "state-test-001",
    };
  }

  test("encrypts clientSecret (no webhook secret) and returns Atlassian OAuth authorize URL", async () => {
    const { fetchFn, calls } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await installStart(makePayload(), client);

    expect(result.authorizationUrl).toContain("auth.atlassian.com/authorize");
    expect(result.authorizationUrl).toContain("state=state-test-001");

    const encryptCalls = calls.filter((c) => String(c.url).includes("/kibo/encrypt"));
    // installStart encrypts only the clientSecret (1 call); the gateway owns the webhook signing secret
    expect(encryptCalls).toHaveLength(1);
  });

  test("throws when JIRA_CLIENT_ID is missing", async () => {
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const payload = makePayload();
    payload.config.JIRA_CLIENT_ID = "";
    await expect(installStart(payload, client)).rejects.toThrow("JIRA_CLIENT_ID is required");
  });

  test("throws when JIRA_SCOPES is empty array", async () => {
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const payload = makePayload();
    payload.config.JIRA_SCOPES = [];
    await expect(installStart(payload, client)).rejects.toThrow("at least one scope");
  });
});

// ---------------------------------------------------------------------------
// Install complete
// ---------------------------------------------------------------------------

describe("k9o-jira installComplete", () => {
  async function doInstallStart(client: ReturnType<typeof createExtensionClient>) {
    return installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );
  }

  test("exchanges code, discovers cloudId, returns cloudId in result", async () => {
    const { fetchFn, calls } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    await doInstallStart(client);
    const result = await installComplete({ code: "auth-code-jira-test", state: "s" }, client);

    expect(result.installed).toBe(true);
    expect(result.scope).toBe("read:jira-work write:jira-work offline_access");
    expect(result.cloudId).toBe("cloud-id-test-001");

    // total kibo encrypt calls: 1 from installStart + 2 from installComplete = 3
    const encryptCalls = calls.filter((c) => String(c.url).includes("/kibo/encrypt"));
    expect(encryptCalls).toHaveLength(3);
  });

  test("makes accessible-resources call to discover cloudId", async () => {
    const { fetchFn, calls } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    await doInstallStart(client);
    await installComplete({ code: "code-x", state: "s" }, client);

    // The accessible-resources call goes through the egress proxy;
    // the target URL is encoded in the request body as body.url
    const resourcesCalls = calls.filter((c) => {
      const b = c.body as { url?: string } | undefined;
      return String(b?.url ?? "").includes("accessible-resources");
    });
    expect(resourcesCalls).toHaveLength(1);
  });

  test("throws if installComplete called before installStart", async () => {
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(installComplete({ code: "x", state: "s" }, client)).rejects.toThrow(
      "installStart must be called first",
    );
  });
});


// ---------------------------------------------------------------------------
// Webhook normalisation
// ---------------------------------------------------------------------------

describe("k9o-jira normaliseWebhook", () => {
  test("extracts eventType and issueKey from issue_created event body", () => {
    const body = {
      webhookEvent: "jira:issue_created",
      issue: {
        id: "10001",
        key: "PROJ-42",
        fields: {
          project: { id: "10000", key: "PROJ" },
        },
      },
      user: { accountId: "acc-123" },
    };
    const ev = normaliseWebhook("uuid-event-001", body);
    expect(ev.eventType).toBe("jira:issue_created");
    expect(ev.issueKey).toBe("PROJ-42");
    expect(ev.issueId).toBe("10001");
    expect(ev.projectKey).toBe("PROJ");
    expect(ev.projectId).toBe("10000");
    expect(ev.accountId).toBe("acc-123");
    expect(ev.eventId).toBe("uuid-event-001");
  });

  test("extracts comment event type from comment_created body", () => {
    const body = {
      webhookEvent: "comment_created",
      issue: { id: "10002", key: "PROJ-43", fields: { project: { id: "10000", key: "PROJ" } } },
      comment: { id: "c-001", body: "Looks good!", author: { accountId: "acc-456" } },
    };
    const ev = normaliseWebhook("uuid-event-002", body);
    expect(ev.eventType).toBe("comment_created");
    expect(ev.issueKey).toBe("PROJ-43");
  });

  test("unknown webhookEvent falls back to 'unknown' but fields default to empty string not undefined", () => {
    const body = { webhookEvent: "some_future_event" };
    const ev = normaliseWebhook(undefined, body);
    expect(ev.eventType).toBe("unknown");
    expect(ev.issueKey).toBe("");
    expect(ev.issueId).toBe("");
    expect(ev.projectKey).toBe("");
    expect(ev.accountId).toBe("");
    // Ensure no undefined values — all fields are strings
    expect(typeof ev.issueKey).toBe("string");
    expect(typeof ev.projectId).toBe("string");
  });

  test("ping event normalises to eventType 'ping'", () => {
    const ev = normaliseWebhook("uuid-ping", { webhookEvent: "ping" });
    expect(ev.eventType).toBe("ping");
    expect(ev.issueKey).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Entity extractors
// ---------------------------------------------------------------------------

describe("k9o-jira entity extractors", () => {
  const CLOUD_ID = "cloud-id-test-001";

  const issueEvent: NormalisedEvent = {
    eventType: "jira:issue_created",
    eventId: "uuid-issue-001",
    issueKey: "TEAM-7",
    issueId: "20001",
    projectKey: "TEAM",
    projectId: "30001",
    accountId: "acc-reporter",
    payload: {
      webhookEvent: "jira:issue_created",
      issue: {
        id: "20001",
        key: "TEAM-7",
        fields: {
          summary: "Fix the login bug",
          project: { id: "30001", key: "TEAM" },
          status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
          priority: { name: "High" },
          issuetype: { name: "Bug" },
          assignee: { accountId: "acc-dev", emailAddress: " Dev@Example.com" },
          reporter: { accountId: "acc-reporter" },
          created: "2026-05-16T08:00:00.000Z",
          updated: "2026-05-16T09:00:00.000Z",
        },
      },
    },
    receivedAtMs: 1747382400000,
  };

  const commentEvent: NormalisedEvent = {
    eventType: "comment_created",
    eventId: "uuid-comment-001",
    issueKey: "TEAM-7",
    issueId: "20001",
    projectKey: "TEAM",
    projectId: "30001",
    accountId: "acc-commenter",
    payload: {
      webhookEvent: "comment_created",
      issue: { id: "20001", key: "TEAM-7", fields: { project: { id: "30001", key: "TEAM" } } },
      comment: {
        id: "c-5001",
        body: "Investigating now.",
        author: { accountId: "acc-commenter", emailAddress: "C@Example.com" },
        created: "2026-05-16T08:30:00.000Z",
        updated: "2026-05-16T08:30:00.000Z",
      },
    },
    receivedAtMs: 1747384200000,
  };

  test("extractIssueRow returns correct issueKey, projectKey, and summary for issue event", () => {
    const row = extractIssueRow(issueEvent, CLOUD_ID);
    expect(row).not.toBeNull();
    expect(row?.issueKey).toBe("TEAM-7");
    expect(row?.projectKey).toBe("TEAM");
    expect(row?.summary).toBe("Fix the login bug");
    expect(row?.statusName).toBe("In Progress");
    expect(row?.priorityName).toBe("High");
    expect(row?.issuetypeName).toBe("Bug");
    expect(row?.assigneeEmail).toBe("dev@example.com");
    expect(row?.reporterEmail).toBeNull();
    expect(row?.cloudId).toBe(CLOUD_ID);
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
  });

  test("extractIssueRow returns null for a comment event", () => {
    const row = extractIssueRow(commentEvent, CLOUD_ID);
    expect(row).toBeNull();
  });

  test("extractCommentRow returns correct commentId and body for comment event", () => {
    const row = extractCommentRow(commentEvent, CLOUD_ID);
    expect(row).not.toBeNull();
    expect(row?.commentId).toBe("c-5001");
    expect(row?.body).toBe("Investigating now.");
    expect(row?.authorEmail).toBe("c@example.com");
    expect(row?.issueId).toBe("20001");
    expect(row?.cloudId).toBe(CLOUD_ID);
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
  });

  test("extractCommentRow returns null for an issue event", () => {
    const row = extractCommentRow(issueEvent, CLOUD_ID);
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// processEvent — dispatch
// ---------------------------------------------------------------------------

describe("k9o-jira processEvent", () => {
  test("issueRow populated and commentRow null for issue event", () => {
    const ev: NormalisedEvent = {
      eventType: "jira:issue_updated",
      eventId: "uuid-pe-001",
      issueKey: "ALPHA-5",
      issueId: "50001",
      projectKey: "ALPHA",
      projectId: "60001",
      accountId: "acc-updater",
      payload: {
        webhookEvent: "jira:issue_updated",
        issue: {
          id: "50001",
          key: "ALPHA-5",
          fields: {
            summary: "Update dependencies",
            project: { id: "60001", key: "ALPHA" },
            status: { name: "To Do", statusCategory: { key: "new" } },
            priority: { name: "Medium" },
            issuetype: { name: "Task" },
            assignee: null,
            reporter: { accountId: "acc-updater" },
            created: "2026-05-16T07:00:00.000Z",
            updated: "2026-05-16T10:00:00.000Z",
          },
        },
      },
      receivedAtMs: 1747382400000,
    };

    const out = processEvent(ev, "cloud-alpha");
    expect(out.rawRow).toBe(ev);
    expect(out.issueRow).not.toBeNull();
    expect(out.commentRow).toBeNull();
    expect(out.issueRow?.summary).toBe("Update dependencies");
  });

  test("commentRow populated and issueRow null for comment event", () => {
    const ev: NormalisedEvent = {
      eventType: "comment_updated",
      eventId: "uuid-pe-002",
      issueKey: "ALPHA-5",
      issueId: "50001",
      projectKey: "ALPHA",
      projectId: "60001",
      accountId: "acc-commenter",
      payload: {
        webhookEvent: "comment_updated",
        comment: {
          id: "c-8001",
          body: "Revised comment text.",
          author: { accountId: "acc-commenter" },
          created: "2026-05-16T10:00:00.000Z",
          updated: "2026-05-16T10:05:00.000Z",
        },
      },
      receivedAtMs: 1747382400000,
    };

    const out = processEvent(ev, "cloud-alpha");
    expect(out.rawRow).toBe(ev);
    expect(out.commentRow).not.toBeNull();
    expect(out.issueRow).toBeNull();
    expect(out.commentRow?.body).toBe("Revised comment text.");
  });
});

// ---------------------------------------------------------------------------
// Sprint extractor
// ---------------------------------------------------------------------------

describe("k9o-jira sprint extractor", () => {
  const CLOUD_ID = "cloud-id-test-001";

  const sprintStartedEvent: NormalisedEvent = {
    eventType: "sprint_started",
    eventId: "uuid-sprint-001",
    issueKey: "",
    issueId: "",
    projectKey: "",
    projectId: "",
    accountId: "",
    payload: {
      webhookEvent: "sprint_started",
      sprint: {
        id: "sprint-42",
        originBoardId: "board-7",
        name: "Sprint 42",
        state: "active",
        goal: "Ship the login refactor.",
        startDate: "2026-05-19T08:00:00.000Z",
        endDate: "2026-06-02T08:00:00.000Z",
        completeDate: null,
      },
    },
    receivedAtMs: 1747382400000,
  };

  const sprintClosedEvent: NormalisedEvent = {
    eventType: "sprint_closed",
    eventId: "uuid-sprint-002",
    issueKey: "",
    issueId: "",
    projectKey: "",
    projectId: "",
    accountId: "",
    payload: {
      webhookEvent: "sprint_closed",
      sprint: {
        id: "sprint-41",
        originBoardId: "board-7",
        name: "Sprint 41",
        state: "closed",
        goal: "Complete the auth migration.",
        startDate: "2026-05-05T08:00:00.000Z",
        endDate: "2026-05-19T08:00:00.000Z",
        completeDate: "2026-05-18T16:00:00.000Z",
      },
    },
    receivedAtMs: 1747382400000,
  };

  test("extractSprintRow returns correct fields for sprint_started event", () => {
    const row = extractSprintRow(sprintStartedEvent, CLOUD_ID);
    expect(row).not.toBeNull();
    expect(row?.sprintId).toBe("sprint-42");
    expect(row?.boardId).toBe("board-7");
    expect(row?.name).toBe("Sprint 42");
    expect(row?.state).toBe("active");
    expect(row?.goal).toBe("Ship the login refactor.");
    expect(row?.cloudId).toBe(CLOUD_ID);
    expect(row?.startDateSeconds).toBeGreaterThan(0);
    expect(row?.endDateSeconds).toBeGreaterThan(row?.startDateSeconds ?? 0);
    expect(row?.completeDate).toBe(0);
  });

  test("extractSprintRow returns correct completeDate for sprint_closed event", () => {
    const row = extractSprintRow(sprintClosedEvent, CLOUD_ID);
    expect(row).not.toBeNull();
    expect(row?.state).toBe("closed");
    expect(row?.completeDate).toBeGreaterThan(0);
  });

  test("extractSprintRow returns null for issue event", () => {
    const issueEv: NormalisedEvent = {
      eventType: "jira:issue_created",
      eventId: "uuid-iss-001",
      issueKey: "X-1",
      issueId: "1",
      projectKey: "X",
      projectId: "1",
      accountId: "",
      payload: { webhookEvent: "jira:issue_created" },
      receivedAtMs: Date.now(),
    };
    expect(extractSprintRow(issueEv, CLOUD_ID)).toBeNull();
  });

  test("processEvent populates sprintRow and nulls issueRow + commentRow for sprint event", () => {
    const out = processEvent(sprintStartedEvent, CLOUD_ID);
    expect(out.sprintRow).not.toBeNull();
    expect(out.issueRow).toBeNull();
    expect(out.commentRow).toBeNull();
    expect(out.rawRow).toBe(sprintStartedEvent);
  });
});

// ---------------------------------------------------------------------------
// JIRA_* error codes
// ---------------------------------------------------------------------------

describe("k9o-jira error codes", () => {
  test("JiraErrorCode enum contains all 5 extension-domain codes", () => {
    expect(JiraErrorCode.JIRA_API_RATE_LIMITED).toBe("JIRA_API_RATE_LIMITED");
    expect(JiraErrorCode.JIRA_TOKEN_REFRESH_FAILED).toBe("JIRA_TOKEN_REFRESH_FAILED");
    expect(JiraErrorCode.JIRA_CLOUD_ID_NOT_DISCOVERED).toBe("JIRA_CLOUD_ID_NOT_DISCOVERED");
    expect(JiraErrorCode.JIRA_JQL_PARSE_ERROR).toBe("JIRA_JQL_PARSE_ERROR");
    expect(JiraErrorCode.JIRA_ISSUE_NOT_FOUND).toBe("JIRA_ISSUE_NOT_FOUND");
  });

  test("all JIRA_* codes carry the JIRA_ prefix (no K9O_ codes in extension namespace)", () => {
    for (const code of Object.values(JiraErrorCode)) {
      expect(code.startsWith("JIRA_")).toBe(true);
    }
  });

  test("JiraErrorCode has exactly 5 entries", () => {
    expect(Object.keys(JiraErrorCode)).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// jira:issue_transitioned event type
// ---------------------------------------------------------------------------

describe("k9o-jira issue_transitioned event", () => {
  test("normaliseWebhook maps jira:issue_transitioned to correct event type", () => {
    const body = {
      webhookEvent: "jira:issue_transitioned",
      issue: {
        id: "10005",
        key: "ENG-99",
        fields: {
          project: { id: "10000", key: "ENG" },
        },
      },
      changelog: {
        items: [{ field: "status", fromString: "To Do", toString: "In Progress" }],
      },
      user: { accountId: "acc-transition" },
    };
    const ev = normaliseWebhook("uuid-transition-001", body);
    expect(ev.eventType).toBe("jira:issue_transitioned");
    expect(ev.issueKey).toBe("ENG-99");
    expect(ev.accountId).toBe("acc-transition");
  });

  test("extractIssueRow materialises jira:issue_transitioned (J1: status changes update the issue row)", () => {
    const ev: NormalisedEvent = {
      eventType: "jira:issue_transitioned",
      eventId: "uuid-t-001",
      issueKey: "ENG-99",
      issueId: "10005",
      projectKey: "ENG",
      projectId: "10000",
      accountId: "acc-transition",
      payload: {
        webhookEvent: "jira:issue_transitioned",
        issue: { id: "10005", key: "ENG-99", fields: { project: { id: "10000", key: "ENG" } } },
      },
      receivedAtMs: Date.now(),
    };
    expect(extractIssueRow(ev, "cloud-id-test")).toMatchObject({ issueId: "10005", issueKey: "ENG-99", projectKey: "ENG" });
  });
});

// ---------------------------------------------------------------------------
// Manifest — featureFlags (additions)
// ---------------------------------------------------------------------------

describe("k9o-jira manifest feature_flags", () => {
  const m = manifest as unknown as Record<string, unknown>;
  const flags = m.feature_flags as { key: string; default: unknown; description: string; scope: string }[];

  test("has no featureFlags key: the signed bytes carry only the wire feature_flags", () => {
    expect("featureFlags" in m).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain("featureFlags");
    expect(Array.isArray(m.feature_flags)).toBe(true);
  });

  test("every feature_flags entry has a boolean default, description and scope", () => {
    expect(Array.isArray(flags)).toBe(true);
    const keys = flags.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const f of flags) {
      expect(typeof f.default).toBe("boolean");
      expect(f.description.length).toBeGreaterThan(0);
      expect(["project", "extension", "runtime"]).toContain(f.scope);
    }
    expect(flags.find((f) => f.key === "outbound_enabled")?.default).toBe(true);
  });

  test("code defaults equal the old values", () => {
    expect(FEATURE_FLAG_DEFAULTS.backfill_max_issues_per_project).toBe(1000);
    expect(FEATURE_FLAG_DEFAULTS.jql_max_results_per_page).toBe(50);
    expect(JIRA_FEATURE_FLAG_DEFAULTS.outbound_enabled).toBe(true);
  });

  test("getFeatureFlagNumber falls back to code defaults", () => {
    expect(getFeatureFlagNumber(undefined, "backfill_max_issues_per_project")).toBe(1000);
    expect(getFeatureFlagNumber({ featureFlags: { jql_max_results_per_page: 25 } }, "jql_max_results_per_page")).toBe(25);
    expect(getFeatureFlagNumber({ featureFlags: { jql_max_results_per_page: "x" } }, "jql_max_results_per_page")).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// handleWebhook — end-to-end
// ---------------------------------------------------------------------------

describe("k9o-jira handleWebhook", () => {
  test("rejects when extension is not installed", async () => {
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await handleWebhook({ headers: {}, rawBody: "{}", body: {} }, client);
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain("not installed");
  });

  test("accepts a gateway-verified Jira issue webhook with no signature header and decrypts nothing", async () => {
    const { fetchFn, calls } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );

    const rawBody = JSON.stringify({
      webhookEvent: "jira:issue_created",
      issue: { id: "99001", key: "DEMO-1", fields: { project: { id: "88001", key: "DEMO" } } },
      user: { accountId: "acc-demo" },
    });

    // Verified by the gateway before dispatch; the extension checks no signature and reads no secret.
    const result = await handleWebhook(
      {
        headers: { "x-atlassian-webhook-identifier": "wh-uuid-demo-001" },
        rawBody,
        body: JSON.parse(rawBody) as Record<string, unknown>,
      },
      client,
    );
    expect(result.accepted).toBe(true);
    expect(result.event?.eventType).toBe("jira:issue_created");
    expect(result.event?.issueKey).toBe("DEMO-1");
    // The dedupe key is derived from the body, not the unsigned header; the header is kept for tracing.
    expect(result.event?.eventId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.event?.deliveryId).toBe("wh-uuid-demo-001");
    expect(calls.filter((c) => c.url.includes("/kibo/decrypt")).length).toBe(0);

    // A different body must not collapse onto the same dedupe key.
    const otherBody = JSON.stringify({ ...JSON.parse(rawBody), timestamp: 1 });
    const other = await handleWebhook(
      {
        headers: { "x-atlassian-webhook-identifier": "wh-uuid-demo-001" },
        rawBody: otherBody,
        body: JSON.parse(otherBody) as Record<string, unknown>,
      },
      client,
    );
    expect(other.event?.eventId).not.toBe(result.event?.eventId);
  });

  test("exports no signature verifier", async () => {
    const mod = await import("../src/main.ts");
    expect((mod as Record<string, unknown>)["verifyJiraSignature"]).toBeUndefined();
  });

  test("replay: the SAME payload delivered twice (different X-Atlassian-Webhook-Identifier) produces exactly one effect", async () => {
    // Jira has no signed timestamp, so the gateway re-verifies a byte-identical replay. The effect is
    // keyed by eventId (jira_events PK / ledger key); model the ledger as a set keyed on it and apply
    // the entity upsert only on first insert.
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );

    const rawBody = JSON.stringify({
      webhookEvent: "jira:issue_created",
      issue: { id: "99001", key: "DEMO-1", fields: { project: { id: "88001", key: "DEMO" } } },
      user: { accountId: "acc-demo" },
    });
    const deliver = (identifier: string) =>
      handleWebhook(
        {
          headers: { "x-atlassian-webhook-identifier": identifier },
          rawBody,
          body: JSON.parse(rawBody) as Record<string, unknown>,
        },
        client,
      );

    const ledger = new Map<string, ReturnType<typeof processEvent>>();
    let effects = 0;
    for (const id of ["wh-uuid-first", "attacker-fresh-uuid"]) {
      const r = await deliver(id);
      expect(r.accepted).toBe(true);
      const ev = r.event!;
      if (!ledger.has(ev.eventId)) {
        ledger.set(ev.eventId, processEvent(ev, "cloud-alpha"));
        effects++;
      }
    }
    expect(effects).toBe(1);
    expect(ledger.size).toBe(1);

    // And the entity row the upsert would write is identical for both deliveries (natural key cloudId+issueId).
    const a = processEvent((await deliver("a")).event!, "cloud-alpha");
    const b = processEvent((await deliver("b")).event!, "cloud-alpha");
    expect(a.issueRow).toEqual(b.issueRow);
    expect(a.issueRow?.issueId).toBe("99001");
  });
});

// ===========================================================================
// CYCLE-2 TESTS
// ===========================================================================

// ---------------------------------------------------------------------------
// Outbound API helpers — shared fetch factory
// ---------------------------------------------------------------------------

function makeOutboundFetch(opts: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  rateLimited?: boolean;
} = {}): {
  fetchFn: typeof globalThis.fetch;
  calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[];
} {
  const calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[] =
    [];

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown;
    if (init?.body) {
      const raw = String(init.body);
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, body, headers });

    if (opts.rateLimited) {
      return new Response(JSON.stringify({ message: "Rate limit exceeded" }), {
        status: 429,
        headers: { "Retry-After": "30" },
      });
    }

    const status = opts.status ?? 200;
    const responseBody = opts.body !== undefined ? JSON.stringify(opts.body) : "{}";
    return new Response(responseBody, { status });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, calls };
}

const TEST_CLOUD_ID = "cloud-test-outbound-001";
const TEST_ACCESS_TOKEN = "atl_access_token_test_outbound";

// ---------------------------------------------------------------------------
// outbound — createIssue
// ---------------------------------------------------------------------------

// Helper to extract the Atlassian target URL from a proxy call's body
function proxyTargetUrl(call: { body: unknown } | undefined): string {
  return String((call?.body as { url?: string } | undefined)?.url ?? "");
}
// Helper to get the inner method from a proxy call's body
function proxyMethod(call: { body: unknown } | undefined): string {
  return String((call?.body as { method?: string } | undefined)?.method ?? "");
}
// Helper to parse the inner body from a proxy call's body
function proxyInnerBody(call: { body: unknown } | undefined): unknown {
  const raw = (call?.body as { body?: string } | undefined)?.body;
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return raw; }
}

describe("k9o-jira outbound createIssue", () => {
  test("POSTs to /rest/api/3/issue and returns { id, key, self }", async () => {
    const { fetchFn, calls } = makeOutboundFetch({
      status: 201,
      body: { id: "10001", key: "PROJ-1", self: "https://api.atlassian.com/ex/jira/cloud-test/rest/api/3/issue/10001" },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await createIssue(
      TEST_CLOUD_ID,
      TEST_ACCESS_TOKEN,
      { project: { key: "PROJ" }, summary: "Test issue", issuetype: { name: "Bug" } },
      k9o,
    );
    expect(result.id).toBe("10001");
    expect(result.key).toBe("PROJ-1");
    expect(proxyMethod(calls[0])).toBe("POST");
    expect(proxyTargetUrl(calls[0])).toContain("/rest/api/3/issue");
    expect(proxyTargetUrl(calls[0])).toContain(TEST_CLOUD_ID);
  });

  test("throws JIRA_API_RATE_LIMITED on 429 with retryAfter", async () => {
    const { fetchFn } = makeOutboundFetch({ rateLimited: true });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      createIssue(
        TEST_CLOUD_ID,
        TEST_ACCESS_TOKEN,
        { project: { key: "PROJ" }, summary: "Test", issuetype: { name: "Bug" } },
        k9o,
      ),
    ).rejects.toMatchObject({ code: JiraErrorCode.JIRA_API_RATE_LIMITED });
  });
});

// ---------------------------------------------------------------------------
// outbound — transitionIssue
// ---------------------------------------------------------------------------

describe("k9o-jira outbound transitionIssue", () => {
  test("POSTs transition payload to /issue/{key}/transitions and resolves on 204", async () => {
    const { fetchFn, calls } = makeOutboundFetch({ status: 204 });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      transitionIssue(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "PROJ-42", "31", k9o),
    ).resolves.toBeUndefined();
    expect(proxyTargetUrl(calls[0])).toContain("PROJ-42");
    expect(proxyTargetUrl(calls[0])).toContain("transitions");
    const b = proxyInnerBody(calls[0]) as { transition: { id: string } } | undefined;
    expect(b?.transition?.id).toBe("31");
  });

  test("throws JIRA_ISSUE_NOT_FOUND on 404", async () => {
    const { fetchFn } = makeOutboundFetch({ status: 404, body: { errorMessages: ["Issue not found"] } });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      transitionIssue(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "PROJ-999", "31", k9o),
    ).rejects.toMatchObject({ code: JiraErrorCode.JIRA_ISSUE_NOT_FOUND });
  });
});

// ---------------------------------------------------------------------------
// outbound — addComment
// ---------------------------------------------------------------------------

describe("k9o-jira outbound addComment", () => {
  test("POSTs ADF body to /issue/{key}/comment and returns { id, self }", async () => {
    const { fetchFn, calls } = makeOutboundFetch({
      status: 201,
      body: { id: "c-001", self: "https://api.atlassian.com/ex/jira/c/rest/api/3/issue/1/comment/c-001" },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await addComment(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "PROJ-42", "Looking good!", k9o);
    expect(result.id).toBe("c-001");
    expect(proxyTargetUrl(calls[0])).toContain("PROJ-42");
    expect(proxyTargetUrl(calls[0])).toContain("comment");
    // Verify ADF doc structure in the inner body
    const b = proxyInnerBody(calls[0]) as { body: { type: string; version: number } } | undefined;
    expect(b?.body?.type).toBe("doc");
    expect(b?.body?.version).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// outbound — listProjects + getProject
// ---------------------------------------------------------------------------

describe("k9o-jira outbound projects", () => {
  test("listProjects GETs /project/search with startAt + maxResults params", async () => {
    const { fetchFn, calls } = makeOutboundFetch({
      body: { values: [{ id: "10000", key: "PROJ", name: "Project Alpha", projectTypeKey: "software" }], total: 1, isLast: true },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await listProjects(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, { maxResults: 25 }, k9o);
    expect(result.values).toHaveLength(1);
    expect(result.values[0]?.key).toBe("PROJ");
    expect(proxyTargetUrl(calls[0])).toContain("project/search");
    expect(proxyTargetUrl(calls[0])).toContain("maxResults=25");
  });

  test("getProject GETs /project/{key} and returns project", async () => {
    const { fetchFn } = makeOutboundFetch({
      body: { id: "10000", key: "PROJ", name: "Project Alpha", projectTypeKey: "software" },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await getProject(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "PROJ", k9o);
    expect(result.key).toBe("PROJ");
    expect(result.name).toBe("Project Alpha");
  });

  test("getProject throws JIRA_ISSUE_NOT_FOUND for 404", async () => {
    const { fetchFn } = makeOutboundFetch({ status: 404 });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      getProject(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "MISSING", k9o),
    ).rejects.toMatchObject({ code: JiraErrorCode.JIRA_ISSUE_NOT_FOUND });
  });
});

// ---------------------------------------------------------------------------
// outbound — listSprints
// ---------------------------------------------------------------------------

describe("k9o-jira outbound listSprints", () => {
  test("GETs Agile /board/{boardId}/sprint with state filter", async () => {
    const { fetchFn, calls } = makeOutboundFetch({
      body: {
        values: [
          { id: 42, name: "Sprint 42", state: "active", originBoardId: 7 },
        ],
        total: 1,
        isLast: true,
      },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await listSprints(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "7", { state: "active" }, k9o);
    expect(result.values).toHaveLength(1);
    expect(result.values[0]?.name).toBe("Sprint 42");
    expect(proxyTargetUrl(calls[0])).toContain("/agile/1.0/board/7/sprint");
    expect(proxyTargetUrl(calls[0])).toContain("state=active");
  });
});

// ---------------------------------------------------------------------------
// outbound — searchJql
// ---------------------------------------------------------------------------

describe("k9o-jira outbound searchJql", () => {
  test("GETs /search with jql + pagination params and returns issues page", async () => {
    const { fetchFn, calls } = makeOutboundFetch({
      body: {
        issues: [{ id: "10001", key: "PROJ-1", fields: { summary: "Bug fix" } }],
        total: 1,
        startAt: 0,
        maxResults: 50,
      },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await searchJql(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "project = PROJ", 0, 50, k9o);
    expect(result.issues).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(proxyTargetUrl(calls[0])).toContain("/search");
    expect(proxyTargetUrl(calls[0])).toContain("startAt=0");
  });

  test("throws JIRA_JQL_PARSE_ERROR for empty JQL string", async () => {
    const { fetchFn } = makeOutboundFetch({});
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      searchJql(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "   ", 0, 50, k9o),
    ).rejects.toMatchObject({ code: JiraErrorCode.JIRA_JQL_PARSE_ERROR });
  });
});

// ---------------------------------------------------------------------------
// JQL pagination — jqlAll
// ---------------------------------------------------------------------------

describe("k9o-jira jqlAll pagination", () => {
  test("single page (total ≤ maxResults) returns all issues and truncated=false", async () => {
    const { fetchFn } = makeOutboundFetch({
      body: {
        issues: [
          { id: "1", key: "P-1", fields: {} },
          { id: "2", key: "P-2", fields: {} },
        ],
        total: 2,
        startAt: 0,
        maxResults: 50,
      },
    });
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await jqlAll(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "project = P", 1000, k9o);
    expect(result.issues).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.truncated).toBe(false);
  });

  test("multi-page: fetches page 2 when page 1 is not the last page", async () => {
    let callCount = 0;
    const fetchFn = async (_input: string | URL | Request, _init?: RequestInit) => {
      callCount++;
      // Page 1: 2 issues, total 4
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ issues: [{ id: "1", key: "P-1", fields: {} }, { id: "2", key: "P-2", fields: {} }], total: 4, startAt: 0, maxResults: 2 }),
          { status: 200 },
        );
      }
      // Page 2: 2 issues, startAt 2, total 4
      return new Response(
        JSON.stringify({ issues: [{ id: "3", key: "P-3", fields: {} }, { id: "4", key: "P-4", fields: {} }], total: 4, startAt: 2, maxResults: 2 }),
        { status: 200 },
      );
    };
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn: fetchFn as typeof globalThis.fetch });
    const result = await jqlAll(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "project = P", 1000, k9o, 2);
    expect(result.issues).toHaveLength(4);
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(false);
    expect(callCount).toBe(2);
  });

  test("truncates at maxTotal and sets truncated=true", async () => {
    const fetchFn = async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({ issues: [{ id: "1", key: "P-1", fields: {} }, { id: "2", key: "P-2", fields: {} }], total: 100, startAt: 0, maxResults: 2 }),
        { status: 200 },
      );
    };
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn: fetchFn as typeof globalThis.fetch });
    // maxTotal=2, pageSize=2 — collects exactly 2 then stops
    const result = await jqlAll(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, "project = P", 2, k9o, 2);
    expect(result.issues).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Sync backfill — runBackfill
// ---------------------------------------------------------------------------

describe("k9o-jira sync runBackfill", () => {
  test("returns BackfillResult per project and collects all issues", async () => {
    const fetchFn = async (_input: string | URL | Request, _init?: RequestInit) => {
      // Return 2 issues for any project query
      return new Response(
        JSON.stringify({ issues: [{ id: "1", key: "A-1", fields: {} }, { id: "2", key: "A-2", fields: {} }], total: 2, startAt: 0, maxResults: 50 }),
        { status: 200 },
      );
    };
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn: fetchFn as typeof globalThis.fetch });
    const { results, issues } = await runBackfill(
      TEST_CLOUD_ID,
      TEST_ACCESS_TOKEN,
      ["ALPHA", "BETA"],
      1000,
      k9o,
    );
    // One BackfillResult per project key
    expect(results).toHaveLength(2);
    expect(results[0]?.projectKey).toBe("ALPHA");
    expect(results[0]?.issuesFetched).toBe(2);
    expect(results[0]?.truncated).toBe(false);
    expect(results[1]?.projectKey).toBe("BETA");
    // All issues from all projects collected
    expect(issues).toHaveLength(4);
  });

  test("respects maxIssuesPerProject — sets truncated when cap reached", async () => {
    const fetchFn = async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({ issues: [{ id: "1", key: "P-1", fields: {} }, { id: "2", key: "P-2", fields: {} }], total: 500, startAt: 0, maxResults: 2 }),
        { status: 200 },
      );
    };
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn: fetchFn as typeof globalThis.fetch });
    const { results } = await runBackfill(TEST_CLOUD_ID, TEST_ACCESS_TOKEN, ["PROJ"], 2, k9o);
    expect(results[0]?.issuesFetched).toBe(2);
    expect(results[0]?.truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Webhook — project extractor (extractProjectRow)
// ---------------------------------------------------------------------------

describe("k9o-jira project extractor", () => {
  const CLOUD_ID = "cloud-id-test-001";

  const projectCreatedEvent: NormalisedEvent = {
    eventType: "project_created",
    eventId: "uuid-proj-001",
    issueKey: "",
    issueId: "",
    projectKey: "NEWP",
    projectId: "40001",
    accountId: "",
    payload: {
      webhookEvent: "project_created",
      project: {
        id: "40001",
        key: "NEWP",
        name: "New Project",
        projectTypeKey: "software",
        projectLead: { accountId: "acc-lead-001", emailAddress: "Lead@Example.com" },
      },
    },
    receivedAtMs: 1747382400000,
  };

  test("extractProjectRow returns correct fields for project_created event", () => {
    const row = extractProjectRow(projectCreatedEvent, CLOUD_ID);
    expect(row).not.toBeNull();
    expect(row?.projectId).toBe("40001");
    expect(row?.projectKey).toBe("NEWP");
    expect(row?.name).toBe("New Project");
    expect(row?.projectTypeKey).toBe("software");
    expect(row?.leadEmail).toBe("lead@example.com");
    expect(row?.cloudId).toBe(CLOUD_ID);
    expect(row?.lastEventAtMs).toBe(1747382400000);
  });

  test("extractProjectRow returns null for a non-project event", () => {
    const issueEv: NormalisedEvent = {
      eventType: "jira:issue_created",
      eventId: "uuid-x",
      issueKey: "X-1",
      issueId: "1",
      projectKey: "X",
      projectId: "1",
      accountId: "",
      payload: { webhookEvent: "jira:issue_created" },
      receivedAtMs: Date.now(),
    };
    expect(extractProjectRow(issueEv, CLOUD_ID)).toBeNull();
  });

  test("processEvent populates projectRow and nulls issueRow + commentRow + sprintRow for project event", () => {
    const out = processEvent(projectCreatedEvent, CLOUD_ID);
    expect(out.projectRow).not.toBeNull();
    expect(out.projectRow?.name).toBe("New Project");
    expect(out.issueRow).toBeNull();
    expect(out.commentRow).toBeNull();
    expect(out.sprintRow).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Webhook — jira:issue_transitioned synthesis from jira:issue_updated + changelog
// ---------------------------------------------------------------------------

describe("k9o-jira issue_transitioned changelog synthesis", () => {
  test("normaliseWebhook synthesizes jira:issue_transitioned from jira:issue_updated + status changelog", () => {
    const body = {
      webhookEvent: "jira:issue_updated",
      issue: {
        id: "10010",
        key: "ENG-10",
        fields: { project: { id: "10000", key: "ENG" } },
      },
      changelog: {
        items: [
          { field: "status", fromString: "To Do", toString: "In Progress" },
        ],
      },
      user: { accountId: "acc-dev" },
    };
    const ev = normaliseWebhook("uuid-synth-001", body);
    expect(ev.eventType).toBe("jira:issue_transitioned");
    expect(ev.issueKey).toBe("ENG-10");
    expect(ev.accountId).toBe("acc-dev");
  });

  test("normaliseWebhook does NOT synthesize when changelog has no status field change", () => {
    const body = {
      webhookEvent: "jira:issue_updated",
      issue: {
        id: "10011",
        key: "ENG-11",
        fields: { project: { id: "10000", key: "ENG" } },
      },
      changelog: {
        items: [
          { field: "assignee", fromString: "Alice", toString: "Bob" },
        ],
      },
      user: { accountId: "acc-pm" },
    };
    const ev = normaliseWebhook("uuid-synth-002", body);
    // Assignee change is still jira:issue_updated
    expect(ev.eventType).toBe("jira:issue_updated");
  });

  test("normaliseWebhook maps jira:issue_updated without changelog as jira:issue_updated (no synthesis)", () => {
    const body = {
      webhookEvent: "jira:issue_updated",
      issue: { id: "10012", key: "ENG-12", fields: { project: { id: "10000", key: "ENG" } } },
      user: { accountId: "acc-x" },
    };
    const ev = normaliseWebhook("uuid-synth-003", body);
    expect(ev.eventType).toBe("jira:issue_updated");
  });
});

// ---------------------------------------------------------------------------
// Token rotation tick
// ---------------------------------------------------------------------------

describe("k9o-jira tokenRotationTick", () => {
  test("returns { rotated: false, reason: 'not installed' } when extension is not installed", async () => {
    const { fetchFn } = makeJiraFetch();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await tokenRotationTick(k9o);
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain("not installed");
  });

  test("returns { rotated: false } when token expiry is far in the future", async () => {
    const { fetchFn } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    // Install so _state is populated
    await installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );
    // installComplete sets tokens with expiresAt derived from expires_in: 3600
    await installComplete({ code: "code-x", state: "s" }, client);

    // Token expires in 3600s — well above the 300s threshold
    const result = await tokenRotationTick(client);
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain("not near expiry");
  });

  test("rotates token when expiresAt is within threshold; re-encrypts access + refresh", async () => {
    const { fetchFn, calls } = makeJiraFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    await installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );
    await installComplete({ code: "code-x", state: "s" }, client);

    // Manually force token near expiry by patching the module-private _state
    // via the exported refreshTokens function's side-effect path:
    // We achieve this by manipulating the returned tokens' expiresAt via the
    // mock fetch's token response — but since _state is module-private, we
    // test the rotation by calling the tick after setting expiresAt to NOW+60s
    // via a fresh install that returns expires_in: 60 (within 300s threshold).
    uninstall();

    const expiredFetch = makeJiraFetch({
      tokenBody: {
        access_token: "atl_access_rotated",
        refresh_token: "atl_refresh_rotated",
        expires_in: 60, // 60s — within the 5-min REFRESH_THRESHOLD
        token_type: "Bearer",
        scope: "read:jira-work",
      },
    });
    const expiredClient = createExtensionClient({ context: TEST_CTX, fetchFn: expiredFetch.fetchFn });

    await installStart(
      {
        config: {
          JIRA_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          JIRA_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          JIRA_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          JIRA_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      expiredClient,
    );
    await installComplete({ code: "code-x", state: "s" }, expiredClient);

    // Token expires in 60s (< 300s threshold); tick should rotate
    const result = await tokenRotationTick(expiredClient);
    expect(result.rotated).toBe(true);

    // After rotation: 2 new kibo encrypt calls (access + refresh) on top of prior 3
    const encryptCalls = expiredFetch.calls.filter((c) =>
      String(c.url).includes("/kibo/encrypt"),
    );
    // installStart: 1 + installComplete: 2 + tokenRotationTick: 2 = 5 total
    expect(encryptCalls).toHaveLength(5);
  });
});

// =============================================================================
// Console UI — route registration + component state initializers
// =============================================================================

import {
  CONSOLE_ROUTES_MAP,
  type SavedQuery,
} from "../src/console.tsx";

// The egress proxy marks every pass-through of an UPSTREAM response (`x-k9o-egress: proxied`); the SDK
// throws an unmarked non-2xx as a proxy-originated KError instead. These mocks stand in for the proxy
// AND the upstream, so mark each response the way the real proxy would.
const createExtensionClient: typeof _createExtensionClient = (opts) => {
  const fetchFn = opts?.fetchFn;
  if (fetchFn === undefined) return _createExtensionClient(opts);
  const marked = (async (...a: Parameters<typeof fetch>) => {
    const res = await fetchFn(...a);
    if (res.headers.has("x-k9o-egress")) return res;
    const headers = new Headers(res.headers);
    headers.set("x-k9o-egress", "proxied");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }) as typeof fetch;
  return _createExtensionClient({ ...opts, fetchFn: marked });
};

describe("console manifest — version + routes declared", () => {
  test("manifest version is 1.4.3", () => {
    expect(manifest.version).toBe("1.4.3");
  });

  test("manifest.surfaces.console is non-null with bundle + routes", () => {
    const console_ = manifest.surfaces.console;
    expect(console_).not.toBeNull();
    if (console_ !== null) {
      expect(console_.bundle).toBe("./dist/console.js");
      expect(Array.isArray(console_.routes)).toBe(true);
      expect(console_.routes).toHaveLength(3);
    }
  });

  test("console routes include install + state + jql surfaces", () => {
    const console_ = manifest.surfaces.console;
    if (console_ === null) throw new Error("console surface is null");
    expect(console_.routes).toContain("/extensions-admin/jira/install");
    expect(console_.routes).toContain("/extensions-admin/jira/clouds/:cloud_id/state");
    expect(console_.routes).toContain("/extensions/jira/jql");
  });
});

describe("console route map — keys match manifest routes", () => {
  test("CONSOLE_ROUTES_MAP has exactly 3 routes", () => {
    const keys = Object.keys(CONSOLE_ROUTES_MAP);
    expect(keys).toHaveLength(3);
  });

  test("route map keys align with manifest.surfaces.console.routes", () => {
    const console_ = manifest.surfaces.console;
    if (console_ === null) throw new Error("console surface is null");
    for (const route of console_.routes) {
      expect(CONSOLE_ROUTES_MAP).toHaveProperty(route);
    }
  });

  test("each route maps to a function (React component)", () => {
    for (const [, component] of Object.entries(CONSOLE_ROUTES_MAP)) {
      expect(typeof component).toBe("function");
    }
  });
});

describe("the declared webhook path", () => {
  test("webhook_ingress declares exactly one path, /jira, and it is not /webhook", () => {
    const decl = manifest.webhook_ingress ?? [];
    expect(decl.length).toBe(1);
    expect(decl[0]!.path).toBe("/jira");
    expect(decl[0]!.path).not.toBe("/webhook");
  });

  test("function/main.ts registers the handler on the manifest's declared path", () => {
    const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");
    const declared = manifest.webhook_ingress![0]!.path;
    expect(fn).toContain(`webhookIngress.handle("${declared}"`);
    expect(fn).not.toContain('webhookIngress.handle("/webhook"');
  });

  test("openapi.yaml serves the receiver at the declared path", () => {
    const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(spec).toContain("\n  /jira:\n");
    expect(spec).not.toContain("\n  /webhook:\n");
  });
});
