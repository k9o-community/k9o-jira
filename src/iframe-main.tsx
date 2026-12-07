/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the view for the route it sends. */
import { createRoot } from "react-dom/client";
import { JqlWorkbench, SyncStateDashboard, _resolveRoute } from "./console.tsx";
import { createHost } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();
const el = document.getElementById("root");

if (el) {
  const root = createRoot(el);
  // Render once the Console has sent its context: until then there is no origin to talk to. A later context message
  // with another route (same extension) re-renders; the key remounts the view so no state leaks between routes.
  void host.whenReady().then(() => {
    host.onRoute((route) => {
      const { view, params } = _resolveRoute(route);
      const props = { host, params };
      root.render(view === "jql" ? <JqlWorkbench key="jql" {...props} /> : <SyncStateDashboard key={`state:${params["cloud_id"] ?? ""}`} {...props} />);
    });
  });
}
