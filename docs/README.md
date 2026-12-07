# Jira

Jira receives Jira Cloud webhook deliveries and records issues, comments, projects and sprints in your project's own tables, with a ledger of event ids. It is receive-only: it makes no call to Jira.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project ([section 4](#4-install-and-configure)). It has no settings.
2. From your Atlassian Connect app, deliver Jira webhooks to `<webhook-url>`, and enter the app's shared secret as the webhook secret for the path `/jira`, stored under `kibo://webhook-secrets/jira` ([section 3](#3-requirements)).
3. Install the client: `npm install @k9o/core`.

Read what the extension recorded. This example lists the newest ledger rows and the newest issues.

`snippets/illustrative/read-recorded-events.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest ledger rows the extension wrote, then the issue each one names.
const events = await k9o.query<{ event_type: string; issue_key: string; received_at: string }>(
  "SELECT event_type, issue_key, received_at FROM jira_events ORDER BY received_at DESC LIMIT 10",
);

for (const event of events.data) {
  console.log(`${event.received_at} ${event.event_type} ${event.issue_key}`);
}

const issues = await k9o.query<{ issue_key: string; summary: string; status_name: string }>(
  "SELECT issue_key, summary, status_name FROM jira_issues ORDER BY updated_at_seconds DESC LIMIT 10",
);

for (const issue of issues.data) {
  console.log(`${issue.issue_key} ${issue.status_name}: ${issue.summary}`);
}
```

`snippets/illustrative/read-recorded-events.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# The newest ledger rows the extension wrote.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT event_type, issue_key, received_at FROM jira_events ORDER BY received_at DESC LIMIT 10"
  }'

# The newest issues.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT issue_key, summary, status_name FROM jira_issues ORDER BY updated_at_seconds DESC LIMIT 10"
  }'
```

The gateway verifies each delivery's signature, then the extension writes `jira_issues` and `jira_events`. A body delivered again changes no row.

The [usage guide](usage-guide.md#1-receive-a-first-delivery) receives a first delivery and reads the tables. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Accept a Jira webhook delivery at the declared ingress path `/jira` once the platform gateway has verified its signed `Authorization: JWT` token, and upsert the matching row in `jira_issues` (with `jira_issue_people`), `jira_comments`, `jira_projects` or `jira_sprints`. The path takes only deliveries the gateway has verified.
- Record one `jira_events` row per applied delivery (ids and the event name only) and ignore a redelivery of the same bytes.
- Turn a `jira:issue_updated` delivery whose changelog changes `status` into `jira:issue_transitioned`.
- Store each person as the email Jira returned (reporter and assignee in `jira_issue_people`, comment author in `author_email`, project lead in `lead_email`), trimmed and lower-cased. Jira often hides the email; then the person is stored as null. No Jira account id is stored.

It does not:

- Call Jira, create or change an issue, search with JQL, or run a backfill. No outbound call is served.
- Serve an install flow, an operator route (no role is needed to call one), per-site event toggles or a project filter. There is no sync-state table and no `/sync/state` or `/sync/config` route.
- Mirror deletes. A `jira:issue_deleted` or `comment_deleted` delivery upserts the row from the delivery; the row stays and a deleted comment's text stays in `jira_comments`.
- Emit platform events for the 12 `jira.*` qualifiers the manifest declares. A delivery writes rows only.
- Guarantee order. Rows are last-write-wins, so an older delivery arriving late can overwrite newer data until the next update.
- Reject a replay. Jira signs the body only, so a byte-identical replay verifies again; the extension recognises it by the SHA-256 of the body and changes nothing.

## 3. Requirements

- A Jira Cloud site and an Atlassian Connect app that delivers its webhooks. A Jira system webhook signed with `X-Hub-Signature` is not accepted.
- The Connect app's shared secret, entered as the webhook secret for this extension's webhook path `/jira` (the reference `kibo://webhook-secrets/jira`, which the manifest declares), which the gateway uses to verify each delivery. The extension holds no secret.
- Each delivery must reach `<webhook-url>`. This repository declares the path `/jira` and not the full address; take the address from your gateway.
- No operator or end-user role: the extension serves only the verified webhook path. Reading the tables needs whatever access your project grants for its own tables.
- `@k9o/core`, which the Quick start example imports to read the tables.

## 4. Install and configure

The extension has no settings and no install form. Every verified delivery is recorded. Set the Connect app's shared secret for the `/jira` path as described in [section 3](#3-requirements), and point the app's webhooks at `<webhook-url>`.

The manifest also declares the flag `outbound_enabled` (default `true`). Nothing reads it, because no outbound call is served.

For the routes, tables and errors, see the [API reference](api-reference.md).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Delivery rejected before the extension | The gateway could not verify the `Authorization: JWT` token: it is missing, expired, or signed for a different method, path or query (the token does not cover the body). | Deliver the webhook from your Atlassian Connect app, and set that app's shared secret for the `/jira` path on the gateway. |
| Rows have an empty `cloud_id` | A Jira webhook body does not carry the cloud id. | Expected. |
| A person's email is empty (null) | Jira did not return the email in the delivery. | Expected; no account id is kept in its place. |
| A deleted issue is still stored | Deletes are not mirrored. | Remove the row yourself. |

## 6. What it stores and where it sends data

**Stores**, in six tables of your project: `jira_events` (event id, event name, issue id and key, project key and id, cloud id, received time; the body is not stored), `jira_issues`, `jira_issue_people` (role and email), `jira_comments` (including comment text and the author's email), `jira_projects` (with the lead's email) and `jira_sprints`. The ledger has no retention: rows stay until you remove them.

**Sends**: nothing. It calls no host.

## 7. Limits

| Limit | Value |
|---|---|
| Request and delivery size caps | none set by the extension |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<webhook-url>` | The address your gateway serves for the extension's `/jira` webhook path. | Given by the platform for your project. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | Given by the platform for your project. |
| `<gateway-url>` | The project's gateway address. | Given by the platform for your project. |
| `<api-key>` | A project API key (a service token). | Issued by the platform for your project. |

## 9. Where to go next

- [Usage guide](usage-guide.md): receive a first delivery, read the tables.
- [API reference](api-reference.md): every route, table, setting and error.
- [Snippets](snippets/): the code files the pages quote.
