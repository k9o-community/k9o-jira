/**
 * Console-matching components for extension iframes. Styling lives in ui.css and uses the Console's tokens only.
 * Shapes follow the Console's own components (k9o-console src/components/ui): Button, Pill, Panel, Banner (here `Notice`),
 * EmptyState. Outcomes of an action go to a Console toast (host.toast), not to a notice on the page.
 */
import { useId, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Inbox } from "./icons.tsx";

const cx = (...c: (string | false | undefined)[]): string => c.filter(Boolean).join(" ");

export function Button(p: {
  children: ReactNode;
  variant?: "primary" | "secondary" | "ghost" | "destructive";
  block?: boolean;
  loading?: boolean;
  disabled?: boolean;
  /** Icon-only buttons set this: it is the accessible name and the tooltip. */
  ariaLabel?: string;
  iconOnly?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className={cx("k9o-btn", `k9o-btn--${p.variant ?? "primary"}`, p.block && "k9o-btn--block", p.iconOnly && "k9o-btn--icon")}
      disabled={p.disabled || p.loading}
      aria-label={p.ariaLabel}
      title={p.ariaLabel}
      onClick={p.onClick}
    >
      {p.loading && <Spinner />}
      {p.children}
    </button>
  );
}

export type PillVariant = "default" | "primary" | "success" | "warning" | "danger" | "info";

export function Pill(p: { variant?: PillVariant; children: ReactNode }) {
  return <span className={cx("k9o-pill", `k9o-pill--${p.variant ?? "default"}`)}>{p.children}</span>;
}

export function Panel(p: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; flush?: boolean; children: ReactNode }) {
  return (
    <section className="k9o-panel">
      {(p.title || p.description || p.actions) && (
        <header className="k9o-panel-head">
          <div>
            {p.title && <h2 className="k9o-panel-title">{p.title}</h2>}
            {p.description && <p className="k9o-panel-desc">{p.description}</p>}
          </div>
          {p.actions}
        </header>
      )}
      <div className={cx("k9o-panel-body", p.flush && "k9o-panel-body--flush")}>{p.children}</div>
    </section>
  );
}

export function Notice(p: { variant?: "info" | "success" | "warning" | "danger"; title: string; children?: ReactNode }) {
  const v = p.variant ?? "info";
  return (
    <div className={cx("k9o-notice", `k9o-notice--${v}`)} role={v === "danger" ? "alert" : "status"}>
      <div>
        <p className="k9o-notice-title">{p.title}</p>
        {p.children && <div className="k9o-notice-body">{p.children}</div>}
      </div>
    </div>
  );
}

export function Stat(p: { label: string; value: ReactNode; text?: boolean }) {
  return (
    <div className="k9o-stat">
      <p className="k9o-stat-label">{p.label}</p>
      <p className={cx("k9o-stat-value", p.text && "k9o-stat-value--text")}>{p.value}</p>
    </div>
  );
}

export function EmptyState(p: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="k9o-empty">
      <span style={{ color: "var(--color-text-tertiary)", marginBottom: "var(--space-3)" }}><Inbox /></span>
      <h3 className="k9o-empty-title">{p.title}</h3>
      {p.description && <p className="k9o-empty-desc">{p.description}</p>}
      {p.action && <div style={{ marginTop: "var(--space-4)" }}>{p.action}</div>}
    </div>
  );
}

export function Spinner() {
  return <span className="k9o-spinner" role="status" aria-label="Loading" />;
}

export function Loading(p: { children: ReactNode }) {
  return <div className="k9o-loading"><Spinner />{p.children}</div>;
}

export function PageHeader(p: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="k9o-page-header">
      <div>
        <h1 className="k9o-page-title">{p.title}</h1>
        {p.sub && <p className="k9o-page-sub">{p.sub}</p>}
      </div>
      {p.actions}
    </div>
  );
}

/** Label, input or textarea (when `rows` is set), helper text and error text, wired with for/id and aria-describedby. */
export function TextField(p: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  help?: string;
  error?: string;
  placeholder?: string;
  mono?: boolean;
  rows?: number;
  disabled?: boolean;
  inputRef?: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  const common = {
    id,
    className: cx("k9o-input", p.mono && "k9o-input--mono", p.rows !== undefined && "k9o-input--area"),
    value: p.value,
    placeholder: p.placeholder,
    disabled: p.disabled,
    spellCheck: false,
    "aria-invalid": p.error ? true : undefined,
    "aria-describedby": p.error ? errId : p.help ? helpId : undefined,
    onKeyDown: p.onKeyDown,
  };
  return (
    <div className="k9o-field">
      <label className="k9o-label" htmlFor={id}>{p.label}</label>
      {p.rows !== undefined ? (
        <textarea {...common} ref={p.inputRef as RefObject<HTMLTextAreaElement | null> | undefined} rows={p.rows} onChange={(e) => p.onChange(e.target.value)} />
      ) : (
        <input {...common} ref={p.inputRef as RefObject<HTMLInputElement | null> | undefined} type="text" onChange={(e) => p.onChange(e.target.value)} />
      )}
      {p.error ? <p id={errId} className="k9o-error" role="alert">{p.error}</p> : p.help ? <p id={helpId} className="k9o-help">{p.help}</p> : null}
    </div>
  );
}

export function Switch(p: { checked: boolean; onChange: (v: boolean) => void; ariaLabel: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={p.checked}
      aria-label={p.ariaLabel}
      className="k9o-switch"
      disabled={p.disabled}
      onClick={() => p.onChange(!p.checked)}
    >
      <span className="k9o-switch-thumb" />
    </button>
  );
}
