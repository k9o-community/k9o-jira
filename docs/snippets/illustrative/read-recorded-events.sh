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
