# Jira usage guide

Tasks, in the order you do them. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders).

| Placeholder | Meaning |
|---|---|
| `<webhook-url>` | The address your gateway serves for the extension's `/jira` webhook path. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. |
| `<account-id>`, `<issue-id>`, `<project-id>` | Jira ids for the actor, issue and project of the test delivery. |
| `<project-key>`, `<other-project-key>` | Jira project keys, upper case, such as `PROJ`. |

## Contents

1. [Receive a first delivery](#1-receive-a-first-delivery)
2. [Read what was stored](#2-read-what-was-stored)
3. [Know what a redelivery, a delete and a late event do](#3-know-what-a-redelivery-a-delete-and-a-late-event-do)
4. [Stop receiving and remove the data](#4-stop-receiving-and-remove-the-data)

## 1. Receive a first delivery

**Goal**: have a Jira event written to your project's tables.

**Before you start**: the extension is enabled in the project, and the shared secret of your Atlassian Connect app is set as the webhook secret for the `/jira` path. The app delivers Jira webhooks to the address `<webhook-url>` for the events you want, each carrying a signed `Authorization: JWT` token. A system webhook signed with `X-Hub-Signature` is not accepted.

1. Trigger an event in Jira, then read the rows it wrote with the snippet below.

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

**Check**: `jira_issues` holds a row for the issue and `jira_events` holds a row whose `event_id` is `sha256:` and the hex SHA-256 of the body. `jira_events` is written last, after the entity rows.

**When it goes wrong**: the gateway does not pass a delivery whose signature it cannot verify, so nothing is written (use the same secret on both sides and sign the exact bytes). A body that is not a JSON object is acknowledged and ignored. A `ping` or version event is ledgered under its own name and writes no entity row; an event type the extension does not know is ledgered as `unknown` and writes no entity row.

**Next**: task 2.

## 2. Read what was stored

**Goal**: know which table and column holds what.

**Before you start**: task 1 done.

1. Read the project's tables with the tool you already use. The columns are in the [API reference](api-reference.md#3-tables).
2. `jira_issues` is keyed by `cloud_id` and `issue_id` (its reporter and assignee are rows of `jira_issue_people`, keyed by `cloud_id`, `issue_id` and `role`, with an `email`), `jira_comments` by `cloud_id`, `issue_id` and `comment_id`, `jira_projects` by `cloud_id` and `project_id`, `jira_sprints` by `cloud_id` and `sprint_id`.

**Check**: an issue event writes `jira_issues`; a comment event writes `jira_comments`; `project_created` and `project_updated` write `jira_projects`; `sprint_started` and `sprint_closed` write `jira_sprints`. `user_updated`, version events and `ping` write only `jira_events`.

**When it goes wrong**: `cloud_id` is empty. A Jira webhook body does not carry the cloud id, so the extension stores an empty string. A person's email (`email`, `author_email`, `lead_email`) is null when Jira did not return it in the delivery; no Jira account id is stored in its place.

**Next**: task 3.

## 3. Know what a redelivery, a delete and a late event do

**Goal**: predict the stored rows.

1. Redelivery: Jira retries send the same bytes, so the ledger key is the same and the retry is answered `duplicate`. A changed body is a new event, even with the same `X-Atlassian-Webhook-Identifier`, which is not used as a key.
2. Delete: `jira:issue_deleted` and `comment_deleted` upsert the row from the delivery and remove nothing. Remove the row yourself if you need it gone.
3. Order: rows are last-write-wins. Compare `updated_at_seconds` with the Jira record if order matters.
4. A failure part way through a delivery is retried by the gateway. The entity upserts are idempotent and the ledger row is written last, so the retry completes the work.

**Check**: `jira_events` has one row per applied body.

**Next**: task 4.

## 4. Stop receiving and remove the data

**Goal**: stop recording and clear what was stored.

1. In Jira, delete or disable the webhook. The extension has no call that does this.
2. The extension declares no step that clears its tables, so removing it does not remove the rows. Delete the rows you do not want to keep, starting with `jira_comments` (comment text) and `jira_issues`.

**Check**: no new rows arrive after the webhook is off.

