/**
 * jira: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * Two views, chosen from the `route` the Console sends in its k9o:host:context message (the tail after
 * /extensions/<slug>/, empty for the root):
 *   clouds/:cloud_id/state    -> SyncStateDashboard (Architect + Scout)   (also accepted as accounts/:id/state)
 *   jql                      -> JqlWorkbench       (Pathmaker + Scout)
 * An empty or unknown route shows the state dashboard. Connecting and disconnecting Jira (the OAuth flow) belongs to the
 * Console; this page has no install wizard and never sees the OAuth return.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, TextField, Switch). Calls to this extension's
 * API go through the Console (`host.api`), which makes them as the operator; the iframe holds no token. Outcomes of an
 * action are Console toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { X } from "./ui/icons.tsx";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat, Switch, TextField } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown, fallback: string): string => (e instanceof ApiError ? e.code : fallback);

const JIRA_EVENT_LABELS: Record<string, string> = {
  "jira:issue_created": "Issue created",
  "jira:issue_updated": "Issue updated",
  "jira:issue_deleted": "Issue deleted",
  "jira:issue_transitioned": "Issue transitioned",
  comment_created: "Comment created",
  comment_updated: "Comment updated",
  comment_deleted: "Comment deleted",
  project_created: "Project created",
  project_updated: "Project updated",
  sprint_started: "Sprint started",
  sprint_closed: "Sprint closed",
  jira_user_updated: "User updated",
};

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

const ALL_EVENT_TYPES = Object.keys(JIRA_EVENT_LABELS);

type SyncStateData = {
  cloudId: string;
  cloudUrl?: string;
  lastEventId?: string;
  lagEvents?: number;
  lastChecked?: number;
  lastError?: string;
  backfillCursor: number;
  backfillComplete: boolean;
  backfillIssuesSynced: number;
  tokenExpiresAt?: number;
  enabledEventTypes: string[];
  projectFilter: string[];
};

type DashState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData; rateLimited?: { resetAt: string } }
  | { status: "error"; message: string };

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

export function _fmtLag(lag?: number): string {
  if (lag == null) return "—";
  if (lag === 0) return "Current";
  return `${lag.toLocaleString()} events behind`;
}

/** True when no Jira site is selected: the dashboard must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

const SyncStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const cloudId = params["cloud_id"] ?? "";
  const [dash, setDash] = useState<DashState>({ status: "loading" });
  const [projectFilterInput, setProjectFilterInput] = useState("");
  const [savingFilter, setSavingFilter] = useState(false);
  const [togglingEvent, setTogglingEvent] = useState<string | null>(null);

  const loadState = useCallback(
    async (preserveOnRateLimit?: SyncStateData) => {
      if (_needsSelection(cloudId)) return;
      try {
        const r = await host.api<SyncStateData>("GET", `/sync/state?cloudId=${encodeURIComponent(cloudId)}`);
        setDash({ status: "loaded", data: r.data });
        setProjectFilterInput(r.data.projectFilter.join(", "));
      } catch (e) {
        if (e instanceof ApiError && e.status === 503) {
          const retry = (e.context as { retryAfter?: string } | undefined)?.retryAfter;
          const resetAt = String(retry ?? "unknown");
          if (preserveOnRateLimit) setDash({ status: "loaded", data: preserveOnRateLimit, rateLimited: { resetAt } });
          else setDash({ status: "error", message: `Atlassian is rate-limiting requests. ${retry ? `Try again after ${retry}.` : "Try again shortly."}` });
        } else {
          setDash({ status: "error", message: errorText(e) });
        }
      }
    },
    [host, cloudId],
  );

  useEffect(() => {
    if (_needsSelection(cloudId)) return;
    setDash({ status: "loading" });
    void loadState();
  }, [loadState, cloudId]);

  // Refresh every 30 s while the backfill is still running.
  useEffect(() => {
    const id = setInterval(() => {
      if (dash.status === "loaded" && !dash.data.backfillComplete) void loadState(dash.data);
    }, 30_000);
    return () => clearInterval(id);
  }, [dash, loadState]);

  const handleEventTypeToggle = useCallback(
    async (eventType: string, enabled: boolean) => {
      if (_needsSelection(cloudId) || dash.status !== "loaded") return;
      setTogglingEvent(eventType);
      const next = enabled
        ? [...dash.data.enabledEventTypes, eventType]
        : dash.data.enabledEventTypes.filter((e) => e !== eventType);
      try {
        await host.api("PATCH", "/sync/config", { cloudId, enabledEventTypes: next });
        host.toast("success", `${JIRA_EVENT_LABELS[eventType] ?? eventType} ${enabled ? "enabled" : "disabled"}.`);
        void loadState(dash.data);
      } catch (e) {
        host.toast("error", `Couldn't update the subscription. ${errorText(e)}`);
      } finally {
        setTogglingEvent(null);
      }
    },
    [host, cloudId, dash, loadState],
  );

  const handleSaveProjectFilter = useCallback(async () => {
    if (_needsSelection(cloudId) || dash.status !== "loaded") return;
    setSavingFilter(true);
    const projectFilter = projectFilterInput
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    try {
      await host.api("PATCH", "/sync/config", { cloudId, projectFilter });
      host.toast("success", "Project filter saved.");
      void loadState(dash.data);
    } catch (e) {
      host.toast("error", `Couldn't save the project filter. ${errorText(e)}`);
    } finally {
      setSavingFilter(false);
    }
  }, [host, cloudId, dash, loadState, projectFilterInput]);

  const d = dash.status === "loaded" ? dash.data : null;

  // The default screen carries no account: the Console opens a connected Jira site's state page with its id.
  if (_needsSelection(cloudId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Sync state" />
        <EmptyState title="No Jira site selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Sync state"
        sub={<>Cloud <code>{cloudId}</code></>}
        actions={
          <Button
            variant="secondary"
            loading={dash.status === "loading"}
            onClick={() => {
              setDash({ status: "loading" });
              void loadState();
            }}
          >
            Refresh
          </Button>
        }
      />

      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}
      {dash.status === "loaded" && dash.rateLimited && (
        <Notice variant="warning" title="Atlassian is rate-limiting requests">
          Try again after {dash.rateLimited.resetAt}. Sync polling is paused.
        </Notice>
      )}

      {d && (
        <>
          <div className="k9o-stats k9o-stats--4">
            <Stat text label="Cloud URL" value={d.cloudUrl ? <code>{d.cloudUrl}</code> : "—"} />
            <Stat text label="Last checked" value={_fmtEpoch(d.lastChecked)} />
            <Stat text label="Event lag" value={_fmtLag(d.lagEvents)} />
            <Stat text label="Token expires" value={_fmtEpoch(d.tokenExpiresAt)} />
          </div>

          <Panel
            title="Backfill"
            description="Historical issue sync after the install."
            actions={<Pill variant={d.backfillComplete ? "success" : "primary"}>{d.backfillComplete ? "Complete" : "In progress"}</Pill>}
          >
            <div className="k9o-stack">
              <p className="k9o-page-sub">
                {d.backfillIssuesSynced.toLocaleString()} issues synced. Cursor <code>{d.backfillCursor}</code>.
              </p>
              {d.lastError && <Notice variant="danger" title="Last sync error">{d.lastError}</Notice>}
            </div>
          </Panel>

          <Panel title="Event subscriptions" description="Choose which Jira event types are processed." flush>
            {ALL_EVENT_TYPES.map((et) => {
              const enabled = d.enabledEventTypes.includes(et);
              const label = JIRA_EVENT_LABELS[et] ?? et;
              return (
                <div key={et} className="k9o-setting">
                  <div>
                    <p className="k9o-setting-label">{label}</p>
                    <p className="k9o-setting-meta"><code>{et}</code></p>
                  </div>
                  <Switch
                    checked={enabled}
                    ariaLabel={label}
                    disabled={togglingEvent === et}
                    onChange={(v) => {
                      void handleEventTypeToggle(et, v);
                    }}
                  />
                </div>
              );
            })}
          </Panel>

          <Panel title="Project filter">
            <div className="k9o-form-row">
              <TextField
                mono
                label="Project keys"
                help="Comma-separated Jira project keys, for example PROJ, ENG. Leave empty to include all projects."
                placeholder="PROJ, ENG, OPS"
                value={projectFilterInput}
                onChange={setProjectFilterInput}
              />
              <Button variant="secondary" loading={savingFilter} onClick={handleSaveProjectFilter}>Save</Button>
            </div>
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// JQL workbench
// ---------------------------------------------------------------------------

type JiraIssueRow = {
  key: string;
  summary: string;
  status: string;
  assignee?: string;
  updated?: string;
};

type JqlResult =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; issues: JiraIssueRow[]; total: number; truncated: boolean }
  | { status: "error"; code: string; message: string };

type SavedQuery = { name: string; jql: string };

const JqlWorkbench: FC<ConsoleRouteProps> = ({ host }) => {
  const [jql, setJql] = useState("");
  const [result, setResult] = useState<JqlResult>({ status: "idle" });
  const [savedQueries, setSavedQueries] = useState<SavedQuery[]>([]);
  const [saveNameInput, setSaveNameInput] = useState("");
  const [showSaveForm, setShowSaveForm] = useState(false);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  const handleExecute = useCallback(async () => {
    const jqlTrimmed = jql.trim();
    if (!jqlTrimmed) {
      setResult({ status: "error", code: "JIRA_JQL_PARSE_ERROR", message: "Enter a JQL query to run." });
      return;
    }
    setResult({ status: "loading" });
    try {
      const r = await host.api<{ issues: JiraIssueRow[]; total: number; truncated: boolean }>("POST", "/jql/search", { jql: jqlTrimmed });
      setResult({ status: "success", issues: r.data.issues, total: r.data.total, truncated: r.data.truncated });
    } catch (e) {
      setResult({ status: "error", code: errorCode(e, "FETCH_ERROR"), message: errorText(e) });
    }
  }, [host, jql]);

  const handleSaveQuery = useCallback(() => {
    const name = saveNameInput.trim();
    if (!name || !jql.trim()) return;
    setSavedQueries((prev) => {
      const at = prev.findIndex((q) => q.name === name);
      if (at >= 0) {
        const next = [...prev];
        next[at] = { name, jql: jql.trim() };
        return next;
      }
      return [...prev, { name, jql: jql.trim() }];
    });
    setSaveNameInput("");
    setShowSaveForm(false);
    host.toast("success", `Saved “${name}” for this session.`);
  }, [host, saveNameInput, jql]);

  const handleLoadQuery = useCallback((saved: SavedQuery) => {
    setJql(saved.jql);
    setResult({ status: "idle" });
    inputRef.current?.focus();
  }, []);

  const handleDeleteQuery = useCallback((name: string) => {
    setSavedQueries((prev) => prev.filter((q) => q.name !== name));
  }, []);

  const parseError = result.status === "error" && result.code === "JIRA_JQL_PARSE_ERROR" ? result.message : undefined;

  return (
    <main className="k9o-page">
      <PageHeader title="JQL workbench" sub="Run JQL against the connected Jira Cloud site. Results are live Atlassian data." />

      <div className="k9o-split">
        <div className="k9o-stack">
          <Panel>
            <div className="k9o-stack">
              <TextField
                mono
                label="JQL query"
                rows={5}
                placeholder="issuetype = Story AND sprint in openSprints() ORDER BY created DESC"
                value={jql}
                onChange={setJql}
                inputRef={inputRef}
                {...(parseError !== undefined ? { error: parseError } : {})}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleExecute();
                  }
                }}
              />
              <div className="k9o-row">
                <Button loading={result.status === "loading"} disabled={!jql.trim()} onClick={handleExecute}>Run query</Button>
                <span className="k9o-setting-meta">⌘↵ to run</span>
                {jql.trim() && (
                  <Button variant="ghost" onClick={() => setShowSaveForm((v) => !v)}>Save query</Button>
                )}
              </div>
              {showSaveForm && (
                <div className="k9o-form-row">
                  <TextField
                    label="Query name"
                    value={saveNameInput}
                    onChange={setSaveNameInput}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveQuery();
                    }}
                  />
                  <Button variant="secondary" disabled={!saveNameInput.trim()} onClick={handleSaveQuery}>Save</Button>
                  <Button variant="ghost" onClick={() => { setShowSaveForm(false); setSaveNameInput(""); }}>Cancel</Button>
                </div>
              )}
            </div>
          </Panel>

          {result.status === "error" && result.code !== "JIRA_JQL_PARSE_ERROR" && (
            <Notice variant="danger" title="Couldn't run the query">{result.message}</Notice>
          )}

          {result.status === "success" && (
            <Panel
              title={`${result.total.toLocaleString()} ${result.total === 1 ? "issue" : "issues"}`}
              actions={result.truncated ? <Pill variant="warning">Truncated. Refine the query to see more.</Pill> : undefined}
              flush
            >
              {result.issues.length === 0 ? (
                <EmptyState title="No issues matched" description="Change the JQL and run it again." />
              ) : (
                <table className="k9o-table">
                  <thead>
                    <tr>
                      <th scope="col">Key</th>
                      <th scope="col">Summary</th>
                      <th scope="col">Status</th>
                      <th scope="col">Assignee</th>
                      <th scope="col">Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.issues.map((issue) => (
                      <tr key={issue.key}>
                        <td className="k9o-primary"><code>{issue.key}</code></td>
                        <td className="k9o-clip">{issue.summary}</td>
                        <td><Pill>{issue.status}</Pill></td>
                        <td className="k9o-meta">{issue.assignee ?? "—"}</td>
                        <td className="k9o-meta">{issue.updated ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
          )}
        </div>

        <Panel title="Saved queries" description="Kept until you close this page.">
          {savedQueries.length === 0 ? (
            <p className="k9o-help">No saved queries yet. Write a query and choose Save query.</p>
          ) : (
            <div className="k9o-stack">
              {savedQueries.map((q) => (
                <div key={q.name} className="k9o-saved">
                  <button type="button" className="k9o-link" title={q.jql} onClick={() => handleLoadQuery(q)}>{q.name}</button>
                  <Button variant="ghost" iconOnly ariaLabel={`Delete ${q.name}`} onClick={() => handleDeleteQuery(q.name)}><X /></Button>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Canonical route map. Keys must match manifest.surfaces.console.routes. The install route is served by the Console. */
export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/jira/install": SyncStateDashboard,
  "/extensions-admin/jira/clouds/:cloud_id/state": SyncStateDashboard,
  "/extensions/jira/jql": JqlWorkbench,
};

export type ResolvedRoute = { view: "state" | "jql"; params: Record<string, string> };

/**
 * Picks the view from the Console's route string (the tail after /extensions/<slug>/). Leading and trailing slashes,
 * a query and a hash are ignored. Absent, empty or unknown routes give the state dashboard with no cloud id.
 */
export function _resolveRoute(route: string | undefined): ResolvedRoute {
  const tail = (route ?? "").split(/[?#]/)[0] ?? "";
  const path = tail.replace(/^\/+|\/+$/g, "");
  const m = /^(?:clouds|accounts)\/([^/]+)\/state$/.exec(path);
  if (m) {
    let id = m[1] ?? "";
    try { id = decodeURIComponent(id); } catch { /* keep the raw segment */ }
    return { view: "state", params: { cloud_id: id } };
  }
  if (path === "jql") return { view: "jql", params: {} };
  return { view: "state", params: {} };
}

export { SyncStateDashboard, JqlWorkbench };
export type { SyncStateData, DashState, JiraIssueRow, JqlResult, SavedQuery };
