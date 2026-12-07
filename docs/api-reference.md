# Jira API reference

Every route, table, setting and error of Jira. For orientation, see the [README](README.md).

The extension receives webhook deliveries on the path `/jira` and serves nothing else. The repository declares the path and not the gateway URL that fronts it, so this page gives the path only; `<webhook-url>` stands for the gateway address.

The OpenAPI file also lists `POST /install`, `POST /uninstall`, `GET /sync/status` and `POST /sync/backfill`. The `/sync/state` and `/sync/config` routes were removed with `jira_sync_state`, in which nothing created a row. The extension serves none of them. Its answer shape for `/jira` also differs from the file's `{ event_id, processed }`; the shape below is what the code returns. Their handle methods are `lifecycle.install`, `lifecycle.uninstall`, `sync.status` and `sync.backfill`.

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One sandbox function, `host` (`function/main.ts`), receives the webhook frame and nothing else. It keeps no state between calls. The install, token-refresh and Jira REST call code in the repository is not wired to it.

## 2. Routes and webhooks

### `POST /jira` (webhook)

Applies one Jira delivery the gateway has verified.

Handle method: `webhooks.receive`

| | |
|---|---|
| Called by | the platform gateway, for a Jira webhook from an Atlassian Connect app |
| Needs | a valid `Authorization: JWT <token>` (HS256, signed with the app's shared secret, with `exp` and a `qsh` claim over the method, path and query); the gateway checks it and the extension checks nothing |
| Idempotent | yes (key: `sha256:` plus the SHA-256 of the raw body, kept in `jira_events` with no expiry) |
| Limits | none set by the extension |

**Input**: the Jira webhook body, a JSON object. The event type is `webhookEvent`. Fields read: `issue.id`, `issue.key`, `issue.fields` (`summary`, `status.name`, `status.statusCategory.key`, `priority.name`, `issuetype.name`, `assignee.emailAddress`, `reporter.emailAddress`, `project.id`, `project.key`, `created`, `updated`), `comment` (`id`, `author.emailAddress`, `body`, `created`, `updated`), `sprint` (`id`, `originBoardId`, `name`, `state`, `goal`, `startDate`, `endDate`, `completeDate`), `project` (`id`, `key`, `name`, `projectTypeKey`, `projectLead.emailAddress`), `user` (`accountId`, `emailAddress`: only to stand in for a person who is that same account and whose own object carries no email), `changelog.items[].field`, `timestamp`. A missing field is stored as an empty string or `0`. `X-Atlassian-Webhook-Identifier` is kept for tracing only.

**Output**: the frame is acknowledged with one of:

| Result | Meaning |
|---|---|
| `{ status: "applied", event_id, event_type, tables_written }` | Rows written. `tables_written` lists entity tables (`jira_issues` is followed by `jira_issue_people`), then `jira_events`. |
| `{ status: "duplicate", event_id }` | The same body was applied before. Nothing written. |
| `{ status: "ignored", reason }` | Nothing written. `reason`: `body is not a JSON object`. |

`eventType` is one of `jira:issue_created`, `jira:issue_updated`, `jira:issue_deleted`, `jira:issue_transitioned`, `comment_created`, `comment_updated`, `comment_deleted`, `jira:version_created`, `jira:version_released`, `sprint_started`, `sprint_closed`, `project_created`, `project_updated`, `user_updated`, `ping`, `unknown`. A `jira:issue_updated` whose `changelog.items` has an item with `field` `status` becomes `jira:issue_transitioned`.

An entity row is written only when its id is non-empty and the object is present: issue events write `jira_issues`; comment events `jira_comments`; project events `jira_projects`; sprint events `jira_sprints`.

**Errors**: none are returned for a verified delivery that parses. A write failure is thrown and the gateway retries the delivery.

**Example**: `snippets/illustrative/read-recorded-events.ts`, curl `snippets/illustrative/read-recorded-events.sh`

## 3. Tables

Six tables in the project (`20261116233000_personal_data_rulings` drops `jira_sync_state`, adds `jira_issue_people`, drops every Jira account id column and adds the email columns `jira_projects.lead_email` and `jira_comments.author_email`). A person is stored as the email Jira returned, trimmed and lower-cased, or null when none came back; no Jira account id is stored. The extension reads and writes them through the project tables client; who else can read them follows your project's table permissions. No table has a retention rule. List reads by the extension return up to 2 rows.

### `jira_events`

Primary key `event_id`. Indexes: `(project_key, received_at DESC)`, `(event_type, received_at DESC)`.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `event_id` | text | no | | `sha256:` and the hex SHA-256 of the body. |
| `event_type` | text | no | | |
| `issue_key`, `issue_id`, `project_key`, `cloud_id` | text | no | empty | |
| `payload` | jsonb | no | | Only `webhookEvent`, `issue_id`, `issue_key`, `project_id`, `timestamp`; a missing or non-scalar value is `null`. |
| `received_at` | timestamptz | no | now | |

### `jira_issues`

Primary key `(cloud_id, issue_id)`. Indexes: `(cloud_id, issue_key)`, `(cloud_id, project_key, status_name)`.

| Column | Type | Null | Default |
|---|---|---|---|
| `cloud_id`, `issue_id`, `issue_key`, `project_key` | text | no | |
| `project_id`, `summary`, `status_name`, `status_category_key`, `priority_name`, `issuetype_name` | text | no | empty |
| `created_at_seconds`, `updated_at_seconds` | bigint | no | 0 |
| `last_event_at` | timestamptz | no | now |

### `jira_issue_people`

Primary key `(cloud_id, issue_id, role)`. One row per role (`assignee`, `reporter`) of each recorded issue. Columns: `cloud_id`, `issue_id`, `role` (text, not null) and `email` (text, null when Jira returned none or the issue has no one in the role).

### `jira_comments`

Primary key `(cloud_id, issue_id, comment_id)`. Index: `(cloud_id, issue_id, created_at_seconds DESC)`. Columns: `author_email` (text, null when none), `body` (text, empty default; the comment text), `created_at_seconds`, `updated_at_seconds` (bigint, 0), `last_event_at` (timestamptz, now).

### `jira_projects`

Primary key `(cloud_id, project_id)`. Index: `(cloud_id, project_key)`. Columns: `project_key` (text, not null), `name`, `project_type`, `lead_email` (text, null when none), `last_event_at`.

### `jira_sprints`

Primary key `(cloud_id, sprint_id)`. Index: `(cloud_id, board_id, state)`. Columns: `board_id`, `name`, `state`, `goal` (text, empty), `start_date_seconds`, `end_date_seconds`, `complete_date` (bigint, 0; seconds), `last_event_at`.

## 4. Schedules

None. The repository contains token-refresh and backfill code that no schedule runs.

## 5. Settings

None. The manifest declares the flag `outbound_enabled` (boolean, default `true`); nothing reads it, because no outbound call is served.

## 6. Events the extension writes

None. The manifest declares permission to subscribe to 12 platform events (`jira.issue.created`, `jira.issue.updated`, `jira.issue.deleted`, `jira.issue.transitioned`, `jira.comment.created`, `jira.comment.updated`, `jira.comment.deleted`, `jira.project.created`, `jira.project.updated`, `jira.sprint.started`, `jira.sprint.closed`, `jira.user.updated`); the delivery path emits none of them. It writes rows only.

## 7. Errors

A webhook delivery has no error status of its own: a signature the gateway rejects never reaches the extension, and a thrown write failure is retried. The extension serves no other route, so it returns no other error.
