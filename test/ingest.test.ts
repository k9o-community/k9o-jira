import { describe, expect, test } from "bun:test";
import { ingestDelivery, ledgerPayload, rowWithKey, type IngestTables } from "../src/ingest.ts";
import { personEmail, sha256Hex } from "../src/webhook.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const delivery = (obj: unknown, deliveryId = "d1") => ({ deliveryId, body: JSON.stringify(obj), json: obj });

const issueEvent = {
  webhookEvent: "jira:issue_created",
  user: { accountId: "acc_1", emailAddress: " Reporter@Example.COM" },
  issue: {
    id: "10001",
    key: "PROJ-1",
    fields: {
      summary: "Broken thing",
      status: { name: "To Do", statusCategory: { key: "new" } },
      priority: { name: "High" },
      issuetype: { name: "Bug" },
      assignee: { accountId: "acc_2", emailAddress: "  Assignee@Example.com " },
      reporter: { accountId: "acc_1" },
      project: { id: "10", key: "PROJ" },
      created: "2026-10-01T00:00:00.000Z",
      updated: "2026-10-02T00:00:00.000Z",
    },
  },
};

/** Like fakeTables, but query IGNORES the filter and returns every stored row (the gateway bug). */
function filterIgnoringTables() {
  const base = fakeTables();
  const tables: IngestTables = {
    upsert: base.tables.upsert,
    async query(name) {
      return { rows: [...(base.store.get(name) ?? [])] };
    },
  };
  return { ...base, tables };
}

describe("filter-ignoring gateway", () => {
  test("a brand-new event is applied, not dropped as a duplicate of an unrelated ledger row", async () => {
    const { tables, store } = filterIgnoringTables();
    store.set("jira_events", [{ event_id: "sha256:other-event" }]);
    const r = await ingestDelivery(delivery(issueEvent), tables);
    expect(r.status).toBe("applied");
    expect(store.get("jira_issues")?.length).toBe(1);
    expect(store.get("jira_events")?.length).toBe(2);
  });

  test("an already-ledgered event is still duplicate when its key is among the returned rows", async () => {
    const { tables, store } = filterIgnoringTables();
    store.set("jira_events", [{ event_id: "sha256:other-event" }]);
    await ingestDelivery(delivery(issueEvent), tables);
    const second = await ingestDelivery(delivery(issueEvent, "d2"), tables);
    expect(second.status).toBe("duplicate");
    expect(store.get("jira_events")?.length).toBe(2);
  });

  test("rowWithKey requires every filter column to match", () => {
    const rows = [{ a: 1, b: 2 }, { a: 1, b: 3 }];
    expect(rowWithKey(rows, { a: 1, b: 3 })).toBe(rows[1]);
    expect(rowWithKey(rows, { a: 2 })).toBeUndefined();
    expect(rowWithKey(rows, {})).toBeUndefined();
  });
});

describe("ingestDelivery", () => {
  test("applies an issue event: entity row then ledger row, ledger last", async () => {
    const { tables, store, calls } = fakeTables();
    const body = JSON.stringify(issueEvent);
    const r = await ingestDelivery(delivery(issueEvent), tables, 1_700_000_100_000);
    const id = `sha256:${await sha256Hex(body)}`;
    expect(r).toEqual({
      status: "applied",
      event_id: id,
      event_type: "jira:issue_created",
      tables_written: ["jira_issues", "jira_issue_people", "jira_events"],
    });
    expect(calls).toEqual(["jira_issues", "jira_issue_people", "jira_issue_people", "jira_events"]);
    expect(store.get("jira_issues")?.[0]).toMatchObject({
      cloud_id: "",
      issue_id: "10001",
      issue_key: "PROJ-1",
      project_key: "PROJ",
      project_id: "10",
      summary: "Broken thing",
      status_name: "To Do",
      status_category_key: "new",
      priority_name: "High",
      issuetype_name: "Bug",
      created_at_seconds: Math.floor(Date.parse("2026-10-01T00:00:00.000Z") / 1000),
      updated_at_seconds: Math.floor(Date.parse("2026-10-02T00:00:00.000Z") / 1000),
    });
    // No Jira account id is stored: the people are emails (trimmed, lower-cased) in the link table; the reporter's comes from the actor.
    for (const col of ["assignee_account_id", "reporter_account_id"]) expect(Object.keys(store.get("jira_issues")?.[0] ?? {})).not.toContain(col);
    expect(store.get("jira_issue_people")).toEqual([
      { cloud_id: "", issue_id: "10001", role: "assignee", email: "assignee@example.com" },
      { cloud_id: "", issue_id: "10001", role: "reporter", email: "reporter@example.com" },
    ]);
    expect(JSON.stringify([...store.values()])).not.toMatch(/acc_[12]/);
    expect(store.get("jira_events")?.[0]).toMatchObject({
      event_id: id,
      event_type: "jira:issue_created",
      issue_key: "PROJ-1",
      issue_id: "10001",
      project_key: "PROJ",
      cloud_id: "",
    });
  });

  test("comment, sprint and project events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(
      delivery({
        webhookEvent: "comment_created",
        issue: { id: "10001", key: "PROJ-1" },
        comment: { id: "c1", author: { accountId: "acc_1", emailAddress: "Author@X.io" }, body: "hi", created: "2026-10-01T00:00:00.000Z", updated: "2026-10-01T00:00:00.000Z" },
      }),
      tables,
    );
    await ingestDelivery(
      delivery({ webhookEvent: "sprint_started", sprint: { id: 7, originBoardId: 3, name: "S1", state: "active", goal: "g", startDate: "2026-10-01T00:00:00.000Z" } }),
      tables,
    );
    await ingestDelivery(
      delivery({ webhookEvent: "project_created", project: { id: "10", key: "PROJ", name: "Proj", projectTypeKey: "software", projectLead: { accountId: "acc_9", emailAddress: " Lead@X.io" } } }),
      tables,
    );
    expect(store.get("jira_comments")?.[0]).toMatchObject({ issue_id: "10001", comment_id: "c1", author_email: "author@x.io", body: "hi" });
    expect(Object.keys(store.get("jira_comments")?.[0] ?? {})).not.toContain("author_account_id");
    expect(store.get("jira_sprints")?.[0]).toMatchObject({ sprint_id: "7", board_id: "3", name: "S1", state: "active", goal: "g" });
    expect(store.get("jira_projects")?.[0]).toMatchObject({ project_id: "10", project_key: "PROJ", project_type: "software", lead_email: "lead@x.io" });
    expect(Object.keys(store.get("jira_projects")?.[0] ?? {})).not.toContain("lead_account_id");
    expect(store.get("jira_events")?.length).toBe(3);
  });

  test("the same signed body twice has one effect, whatever the delivery id", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(issueEvent), tables);
    const second = await ingestDelivery(delivery(issueEvent, "d2-different-delivery-id"), tables);
    expect(second.status).toBe("duplicate");
    expect(store.get("jira_issues")?.length).toBe(1);
    expect(store.get("jira_events")?.length).toBe(1);
  });

  test("a failure on the ledger write leaves no ledger row, so the retry re-applies and completes", async () => {
    const failing = fakeTables({ failOn: "jira_events" });
    await expect(ingestDelivery(delivery(issueEvent), failing.tables)).rejects.toThrow("boom:jira_events");
    expect(failing.store.get("jira_events")).toBeUndefined();
    expect(failing.store.get("jira_issues")?.length).toBe(1);

    const retry = fakeTables();
    retry.store.set("jira_issues", failing.store.get("jira_issues") ?? []);
    const r = await ingestDelivery(delivery(issueEvent), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("jira_issues")?.length).toBe(1);
    expect(retry.store.get("jira_events")?.length).toBe(1);
  });

  test("an unknown event type is ledgered with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery({ webhookEvent: "some:future_event" }), tables);
    expect(r).toMatchObject({ status: "applied", event_type: "unknown", tables_written: ["jira_events"] });
    expect(store.get("jira_issues")).toBeUndefined();
    expect(store.get("jira_events")?.length).toBe(1);
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({
      status: "ignored",
      reason: "body is not a JSON object",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({ status: "ignored" });
    expect(await ingestDelivery({ deliveryId: "d", body: "42" }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("only this repo's jira_* tables are written", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(delivery(issueEvent), tables);
    expect(calls.every((c) => c.startsWith("jira_"))).toBe(true);
  });
});

describe("ledger reduction", () => {
  const secretEvent = {
    webhookEvent: "comment_created",
    timestamp: 1_760_000_000_000,
    user: { accountId: "acc_1", displayName: "SECRET-DISPLAY-NAME", emailAddress: "actor@secret.example" },
    issue: {
      id: "10001",
      key: "PROJ-1",
      fields: {
        summary: "s",
        description: "SECRET-DESCRIPTION-TEXT",
        customfield_10010: "SECRET-CUSTOM-FIELD",
        project: { id: "10", key: "PROJ" },
        reporter: { accountId: "acc_r", emailAddress: "reporter@secret.example" },
      },
    },
    comment: { id: "c1", author: { accountId: "acc_1" }, body: "SECRET-COMMENT-BODY", created: "2026-10-01T00:00:00.000Z" },
    changelog: { items: [{ field: "description", toString: "SECRET-CHANGELOG" }] },
  };

  test("ledgerPayload keeps exactly the five id/name keys, none a person", () => {
    const out = ledgerPayload(secretEvent);
    expect(Object.keys(out).sort()).toEqual(
      ["issue_id", "issue_key", "project_id", "timestamp", "webhookEvent"].sort(),
    );
    expect(out).toEqual({
      webhookEvent: "comment_created",
      issue_id: "10001",
      issue_key: "PROJ-1",
      project_id: "10",
      timestamp: 1_760_000_000_000,
    });
  });

  test("ledgerPayload: project id falls back to body.project; missing or non-scalar values are null", () => {
    expect(ledgerPayload({ webhookEvent: "project_created", project: { id: "77" }, issue: { id: { x: 1 } } })).toEqual({
      webhookEvent: "project_created",
      issue_id: null,
      issue_key: null,
      project_id: "77",
      timestamp: null,
    });
  });

  test("the stored jira_events row carries none of the secret strings", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(secretEvent), tables);
    const row = JSON.stringify(store.get("jira_events")?.[0]);
    for (const secret of ["SECRET-DESCRIPTION-TEXT", "SECRET-COMMENT-BODY", "reporter@secret.example", "actor@secret.example", "SECRET-DISPLAY-NAME", "SECRET-CUSTOM-FIELD", "SECRET-CHANGELOG"]) {
      expect(row).not.toContain(secret);
    }
    // the comment entity table still keeps what it needs
    expect(store.get("jira_comments")?.[0]).toMatchObject({ body: "SECRET-COMMENT-BODY" });
  });
});

describe("J1: status transition updates the issue row", () => {
  test("a transition delivery updates status_name", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(issueEvent), tables);
    expect(store.get("jira_issues")?.[0]).toMatchObject({ status_name: "To Do" });
    const transition = {
      webhookEvent: "jira:issue_updated",
      user: { accountId: "acc_1" },
      changelog: { items: [{ field: "status", fromString: "To Do", toString: "Done" }] },
      issue: {
        ...issueEvent.issue,
        fields: { ...issueEvent.issue.fields, status: { name: "Done", statusCategory: { key: "done" } } },
      },
    };
    const r = await ingestDelivery(delivery(transition), tables);
    expect(r).toMatchObject({ status: "applied", event_type: "jira:issue_transitioned" });
    expect(store.get("jira_issues")?.length).toBe(1);
    expect(store.get("jira_issues")?.[0]).toMatchObject({ status_name: "Done", status_category_key: "done" });
  });
});

describe("personEmail", () => {
  test("trims and lower-cases the email the person object carries", () => {
    expect(personEmail({ accountId: "a1", emailAddress: "  Ann.Lee@Example.COM \t" }, undefined)).toBe("ann.lee@example.com");
  });
  test("falls back to the actor's email only when the actor is that account", () => {
    expect(personEmail({ accountId: "a1" }, { accountId: "a1", emailAddress: "A@B.co" })).toBe("a@b.co");
    expect(personEmail({ accountId: "a1" }, { accountId: "a2", emailAddress: "other@b.co" })).toBeNull();
    expect(personEmail({}, { accountId: "", emailAddress: "x@y.z" })).toBeNull();
  });
  test("no email, a blank email or no person is null, never the account id", () => {
    expect(personEmail({ accountId: "a1" }, undefined)).toBeNull();
    expect(personEmail({ accountId: "a1", emailAddress: "  " }, undefined)).toBeNull();
    expect(personEmail(undefined, { accountId: "a1", emailAddress: "a@b.co" })).toBeNull();
  });
});

describe("no sync state", () => {
  test("the function reads no table to resolve a cloud or a config: every delivery is applied, with cloud_id empty", async () => {
    const { tables, calls, store } = fakeTables();
    const r = await ingestDelivery(delivery({ ...issueEvent, webhookEvent: "comment_created", comment: { id: "c" } }), tables);
    expect(r.status).toBe("applied");
    expect(calls).not.toContain("jira_sync_state");
    expect(store.get("jira_sync_state")).toBeUndefined();
  });
});
