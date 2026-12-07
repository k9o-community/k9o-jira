/**
 * Console iframe tests. Bun has no DOM here, so these cover what is pure: the route map, the route resolver,
 * formatters, and the Console host bridge (createHost / applyTheme) against a fake window.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
// @ts-expect-error react-dom ships no types in this repo; only renderToStaticMarkup is used
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import {
  CONSOLE_ROUTES_MAP,
  JqlWorkbench,
  SyncStateDashboard,
  _fmtEpoch,
  _fmtLag,
  _needsSelection,
  _resolveRoute,
} from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("CONSOLE_ROUTES_MAP", () => {
  test("keys match manifest.surfaces.console.routes and map to the views", () => {
    const routes = manifest.surfaces.console?.routes ?? [];
    expect(Object.keys(CONSOLE_ROUTES_MAP).sort()).toEqual([...routes].sort());
    // The Console serves the install route; if it is still declared, the iframe shows the default screen for it.
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/jira/install"]).toBe(SyncStateDashboard);
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/jira/clouds/:cloud_id/state"]).toBe(SyncStateDashboard);
    expect(CONSOLE_ROUTES_MAP["/extensions/jira/jql"]).toBe(JqlWorkbench);
  });
  test("the manifest names the iframe page", () => {
    expect(manifest.surfaces.console?.iframe_path).toBe("iframe/console/index.html");
  });
});

describe("_resolveRoute — view from the Console's route string", () => {
  test("the state page carries its cloud id, with or without slashes", () => {
    expect(_resolveRoute("clouds/abc-123/state")).toEqual({ view: "state", params: { cloud_id: "abc-123" } });
    expect(_resolveRoute("/clouds/abc-123/state/")).toEqual({ view: "state", params: { cloud_id: "abc-123" } });
    expect(_resolveRoute("accounts/acc_1/state")).toEqual({ view: "state", params: { cloud_id: "acc_1" } });
    expect(_resolveRoute("clouds/a%2Fb/state")).toEqual({ view: "state", params: { cloud_id: "a/b" } });
    expect(_resolveRoute("clouds/x/state?code=1#h")).toEqual({ view: "state", params: { cloud_id: "x" } });
  });
  test("the JQL page", () => {
    expect(_resolveRoute("jql").view).toBe("jql");
    expect(_resolveRoute("/jql/").view).toBe("jql");
  });
  test("absent, empty or unknown routes are the state dashboard with no cloud id", () => {
    const dflt: ReturnType<typeof _resolveRoute> = { view: "state", params: {} };
    expect(_resolveRoute(undefined)).toEqual(dflt);
    expect(_resolveRoute("")).toEqual(dflt);
    expect(_resolveRoute("/")).toEqual(dflt);
    expect(_resolveRoute("install")).toEqual(dflt);
    expect(_resolveRoute("jqlish")).toEqual(dflt);
    expect(_resolveRoute("clouds//state")).toEqual(dflt);
  });
});

test("formatters", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
  expect(_fmtLag(undefined)).toBe("—");
  expect(_fmtLag(0)).toBe("Current");
  expect(_fmtLag(1200)).toBe(`${(1200).toLocaleString()} events behind`);
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — route from the host context", () => {
  test("a missing route is the empty string", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect((await host.whenReady()).route).toBe("");
    expect(host.route()).toBe("");
  });
  test("a non-string route is ignored", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 5 } });
    await host.whenReady();
    expect(host.route()).toBe("");
  });
  test("reads the route and notifies when a later context changes it, not when it repeats", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "jql" } });
    expect((await host.whenReady()).route).toBe("jql");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "jql" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "clouds/c1/state" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    expect(seen).toEqual(["", "jql", "clouds/c1/state", ""]);
    expect(host.route()).toBe("");
    expect(sent.filter((s) => (s.msg as { type: string }).type === "k9o:ext:ack")).toHaveLength(4);
  });
  test("a context from another origin after pinning cannot change the route; unsubscribe stops calls", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "jql" } });
    await host.whenReady();
    deliver("https://evil.example", { type: "k9o:host:context", payload: { route: "x" } });
    expect(host.route()).toBe("jql");
    off();
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "y" } });
    expect(seen).toEqual(["", "jql"]);
  });
});

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error; PATCH is passed through", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/state?cloudId=c");
    const req = sent.at(-1)!.msg.payload as { requestId: string; method: string };
    expect(req.requestId.startsWith("jira-api_")).toBe(true);
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: req.requestId, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("PATCH", "/sync/config", { cloudId: "c", projectFilter: [] });
    const p2 = sent.at(-1)!.msg.payload as { requestId: string; method: string; body: unknown };
    expect(p2.method).toBe("PATCH");
    expect(p2.body).toEqual({ cloudId: "c", projectFilter: [] });
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: p2.requestId, ok: false, status: 503, error: { code: "X", message: "down", context: { retryAfter: "14:32" } } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down", context: { retryAfter: "14:32" } });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("dashboard without a site id", () => {
  const calls: unknown[][] = [];
  const host = {
    api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; },
    toast: () => {},
  } as never;
  const render = (params: Record<string, string>) =>
    renderToStaticMarkup(createElement(SyncStateDashboard, { host, params } as never));

  test("_needsSelection is true for absent, empty and blank ids only", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("abc")).toBe(false);
  });
  test("an empty id shows the empty state, no call and no action buttons", () => {
    calls.length = 0;
    const html = render({});
    expect(html).toContain("No Jira site selected");
    expect(html).toContain("Open one from the Console to see its sync state.");
    expect(html).not.toContain("Rotate");
    expect(html).not.toContain("Backfill");
    expect(calls).toHaveLength(0);
  });
  test("the iframe calls no route that has no handler (token-rotate)", () => {
    expect(readFileSync(new URL("../src/console.tsx", import.meta.url), "utf8")).not.toContain("token-rotate");
  });
  test("an id renders the dashboard, not the empty state", () => {
    const html = render({ cloud_id: "c1" });
    expect(html).not.toContain("No Jira site selected");
    expect(html).toContain("c1");
  });
  test("every API call on the screen sits behind the guard", () => {
    const src = readFileSync(new URL("../src/console.tsx", import.meta.url), "utf8");
    const dash = src.slice(src.indexOf("const SyncStateDashboard"), src.indexOf("const JqlWorkbench"));
    expect(dash).toContain("if (_needsSelection(cloudId)) return;\n      try {");
    expect(dash.match(/_needsSelection\(cloudId\) \|\| dash\.status !== "loaded"/g)).toHaveLength(2);
    expect(dash).toContain("if (_needsSelection(cloudId)) {\n    return (");
  });
});
