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
