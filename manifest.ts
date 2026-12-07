/**
 * k9o-jira — Atlassian Jira OAuth + Webhooks bidirectional connector.
 *
 * Pattern B (Anchor-class): Atlassian OAuth 2.0 3LO (Three-legged OAuth) for
 * Jira Cloud + atlassian-jwt (Authorization: JWT, signed with the Atlassian app's shared secret) webhook
 * verification (done by the gateway; extension code receives pre-verified events).
 * Bidirectional sync of issues / projects / sprints / comments to project tables.
 * WASM runtime. Schema-owning (event ledger + 4 materialised entity tables
 * + sync state). Console UI is a framed iframe (surfaces.console.iframe_path).
 *
 * Atlassian OAuth 2.0 3LO is cloud-only; on-premise Jira Server/Data Center
 * requires a separate OAuth 1.0a flow — DEFERRED to a follow-up version.
 * cloudId is discovered post-token-exchange via the accessible-resources API.
 *
 * Surfaces:
 *   - Runtime API `/extensions/jira` — install / OAuth callback / webhook
 *     receiver. (OpenAPI spec at ./openapi.yaml)
 *   - Console UI `./dist/console.js` — OAuth install wizard + per-cloud sync
 *     state dashboard + JQL query workbench (src/console.tsx).
 *   - Background logic (WASM) — sync backfill jobs.
 *
 * Schema (k9o_<proj_id>_ext_jira):
 *   - jira_events: raw event ledger
 *   - jira_projects: materialised Project entity
 *   - jira_issues: materialised Issue entity
 *   - jira_sprints: materialised Sprint entity
 *   - jira_comments: issue comment events
 *   - jira_issue_people: the reporter and assignee of an issue, by email
 */

import type { Manifest, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type FeatureFlagDeclaration = {
  readonly key: string;
  readonly default: boolean;
  readonly description: string;
  readonly scope: "project" | "extension" | "runtime";
};
type ConsoleEntry = {
  bundle: string;
  routes: readonly string[];
  iframe_path?: string;
};
type ManifestWithWebhookIngress = Omit<Manifest, "webhook_ingress"> & {
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
  readonly feature_flags?: ReadonlyArray<FeatureFlagDeclaration>;
  readonly surfaces: {
    readonly console: ConsoleEntry | null;
    readonly runtime_api?: { spec?: string; function?: string };
    readonly background_logic?: {
      runtime_tier: string;
      functions?: readonly {
        name: string;
        runtime: string;
        tier: string;
        entry_point: string;
        description?: string;
      }[];
    };
  };
};

export const manifest: ManifestWithWebhookIngress = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "jira",
  // Webhooks from an Atlassian Connect app carry `Authorization: JWT <token>`, HS256, signed with the app's shared secret
  // (D-009: the spec wins over the admin-webhook HMAC). The GATEWAY verifies it before dispatch (`atlassian-jwt`): the
  // signature, the `qsh` claim bound to method, path and sorted query, and `exp` with a 60 s clock tolerance. The extension
  // holds no signing secret. No replay window is declared: the verifier reads `exp`, and a declared window could only narrow
  // the 60 s tolerance. A byte-identical redelivery inside `exp` still verifies, so the
  // handler stays idempotent on the body hash.
  webhook_ingress: [
    {
      path: "/jira",
      signature_scheme: "atlassian-jwt",
      signature_header: "Authorization",
      signing_secret_ref: "kibo://webhook-secrets/jira",
      enabled: true,
    },
  ],
  name: "Jira",
  version: "1.4.3",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Receives Jira webhook deliveries and records issues, comments, projects and sprints in the project's own tables. The extension makes no Jira call.",
  permissions: [
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "jira.issue.created",
        "jira.issue.updated",
        "jira.issue.deleted",
        "jira.issue.transitioned",
        "jira.comment.created",
        "jira.comment.updated",
        "jira.comment.deleted",
        "jira.project.created",
        "jira.project.updated",
        "jira.sprint.started",
        "jira.sprint.closed",
        "jira.user.updated",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  surfaces: {
    console: {
      bundle: "./dist/console.js",
      routes: [
        "/extensions-admin/jira/install",
        "/extensions-admin/jira/clouds/:cloud_id/state",
        "/extensions/jira/jql",
      ],
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that hosts the verified webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Jira webhook frame; stateless, writes jira_* tables.",
        },
      ],
    },
  },
  feature_flags: [
    {
      key: "outbound_enabled",
      default: true,
      description: "Global kill switch for outbound Jira REST API calls. The extension makes no outbound call and does not read this flag.",
      scope: "project",
    },
  ] satisfies ReadonlyArray<FeatureFlagDeclaration>,
  schema: {
    tables: [
      "jira_events",
      "jira_projects",
      "jira_issues",
      "jira_sprints",
      "jira_comments",
      "jira_issue_people",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. A Jira account id is never a subject or a stored value: a person is
  // stored as the email Jira returned (trimmed and lower-cased by personEmail in src/webhook.ts), or as null when none
  // came back. The reporter and assignee of an issue live in `jira_issue_people`, so erasing an address reaches both.
  personal_data: [
    {
      table: "jira_events",
      no_personal_data: true,
      reviewed_columns: [{ name: "payload", reason: "ledgerPayload keeps the event name, issue id and key, project id and timestamp only; no person" }],
    },
    {
      table: "jira_projects",
      subject_kind: "contact",
      subject_column: "lead_email",
      columns: [{ name: "lead_email", class: "contact" }],
    },
    { table: "jira_issues", no_personal_data: true },
    {
      table: "jira_issue_people",
      subject_kind: "contact",
      subject_column: "email",
      columns: [{ name: "email", class: "contact" }],
    },
    {
      table: "jira_comments",
      subject_kind: "contact",
      subject_column: "author_email",
      columns: [
        { name: "author_email", class: "contact" },
        { name: "body", class: "content" },
      ],
    },
    { table: "jira_sprints", no_personal_data: true },
  ],
  // No pricing block: this connector is free. A flat_rate must be greater than zero, so no $0 entry is declared.
  attribution: {
    built_by: "kilimanjaro",
  },
  listing: {
    tagline: "Jira webhook events recorded in your project tables.",
    description: `**Jira webhook receiver for Kilimanjaro.** It receives Jira webhook deliveries and records issues, comments, projects and sprints in the project's own tables (\`jira_issues\`, \`jira_comments\`, \`jira_projects\`, \`jira_sprints\`), alongside an event ledger (\`jira_events\`) and \`jira_issue_people\` (an issue's reporter and assignee, by email).

Each delivery's signed token (\`Authorization: JWT\`) is verified by the platform gateway before it reaches the extension, against the shared secret of your Atlassian Connect app that you enter for the \`/jira\` path. A delivery whose token is missing, expired, or signed for a different method, path or query is not accepted. The token does not cover the body. Jira admin webhooks signed with \`X-Hub-Signature\` are not accepted.

The event ledger keeps ids and event names only (event id, event name, issue id and key, project id, timestamp); the webhook body itself is not stored there. Redelivered bodies are deduplicated by a hash of the body.

Deletes are not mirrored: a deleted issue or comment in Jira does not delete the stored row, and the text of a deleted comment stays in \`jira_comments\`. Issues are keyed with an empty cloud id. A person is stored as the email Jira returned (Jira often hides it), or as nothing when none came back; no Jira account id is kept.`,
    documentation_url: "https://github.com/k9o-community/k9o-jira/docs/",
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/jira/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
