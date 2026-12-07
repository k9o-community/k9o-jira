/**
 * k9o-jira — extension entrypoint.
 *
 * Composes oauth.ts + webhook.ts into the install / runtime API / Webhooks
 * receiver surface the K9O runtime invokes.
 *
 * Install flow:
 *   1. Operator visits /api/k9o-jira/install/start with { JIRA_CLIENT_ID,
 *      JIRA_CLIENT_SECRET, JIRA_REDIRECT_URI, JIRA_SCOPES } body.
 *   2. Extension stores clientSecret in Kibo, returns the
 *      Atlassian OAuth 2.0 authorize URL with state.
 *   3. Atlassian redirects user-agent back with code → exchangeCode →
 *      discoverCloudId → tokens stored Kibo-encrypted.
 *
 * Webhook flow:
 *   1. Atlassian POSTs to /api/k9o-jira/webhooks with Authorization: JWT +
 *      X-Atlassian-Webhook-Identifier.
 *   2. The GATEWAY verifies the token (`atlassian-jwt`, `Authorization: JWT`)
 *      before dispatch. The extension checks no signature and holds no signing
 *      secret. The token does not cover the body, so a byte-identical replay inside `exp` verifies
 *      again: the handler is idempotent on the payload (eventId = sha256 of the raw body).
 *   3. normaliseWebhook → insert into jira_events keyed by body hash →
 *      extract entity row → upsert into jira_issues / jira_comments per event type.
 *   4. Emit platform webhook (jira.issue.created etc.) for Workflow triggers.
 */

import { createExtensionClient, type ExtensionClient } from "@k9o/extension-runtime";
import { FEATURE_FLAG_DEFAULTS } from "./defaults.ts";
import {
  authorizationUrl,
  exchangeCode,
  refreshTokens,
  type OAuthConfig,
  type OAuthTokens,
} from "./oauth.ts";
import {
  normaliseWebhook,
  extractIssueRow,
  extractCommentRow,
  extractSprintRow,
  extractProjectRow,
  type NormalisedEvent,
  sha256Hex,
} from "./webhook.ts";
import { JiraErrorCode } from "./errors.ts";
export { JiraErrorCode };
export type { JiraErrorCode as JiraErrorCodeType } from "./errors.ts";

export type InstallStartPayload = {
  config: {
    JIRA_CLIENT_ID: string;
    JIRA_CLIENT_SECRET: string;
    JIRA_REDIRECT_URI: string;
    JIRA_SCOPES: string[];
  };
  state: string;
};

export type InstallStartResult = {
  authorizationUrl: string;
};

export type InstallCompletePayload = {
  code: string;
  state: string;
};

export type WebhookHandlePayload = {
  headers: Record<string, string | undefined>;
  rawBody: string;
  body: Record<string, unknown>;
};

export type WebhookHandleResult = {
  accepted: boolean;
  event?: NormalisedEvent;
  reason?: string;
};

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

type InstallState = {
  oauthConfig: OAuthConfig;
  clientSecretCipher: { ciphertext: string; keyId: string };
  tokens: OAuthTokens | null;
  tokenCipher: { accessCt: string; refreshCt: string; keyId: string } | null;
};

let _state: InstallState | null = null;

// Re-exported for tests
export { normaliseWebhook, refreshTokens, extractSprintRow, extractProjectRow };

// ---------------------------------------------------------------------------
// Install: start
// ---------------------------------------------------------------------------

export async function installStart(
  payload: InstallStartPayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<InstallStartResult> {
  const {
    JIRA_CLIENT_ID: clientId,
    JIRA_CLIENT_SECRET: clientSecret,
    JIRA_REDIRECT_URI: redirectUri,
    JIRA_SCOPES: scopes,
  } = payload.config;

  if (!clientId) throw new Error("JIRA_CLIENT_ID is required.");
  if (!clientSecret) throw new Error("JIRA_CLIENT_SECRET is required.");
  if (!redirectUri) throw new Error("JIRA_REDIRECT_URI is required.");
  if (!scopes || scopes.length === 0) throw new Error("JIRA_SCOPES is required (at least one scope).");
  if (!payload.state) throw new Error("OAuth state parameter is required.");

  try { new URL(redirectUri); } catch {
    throw new Error(`JIRA_REDIRECT_URI is not a valid URL: ${redirectUri}`);
  }

  const { data: clientSecretEnc } = await k9o.kibo.encrypt(clientSecret, "jira-client-secret");

  const oauthConfig: OAuthConfig = {
    clientId,
    clientSecret,
    redirectUri,
    scopes,
  };

  _state = {
    oauthConfig,
    clientSecretCipher: { ciphertext: clientSecretEnc.ciphertext, keyId: clientSecretEnc.keyId },
    tokens: null,
    tokenCipher: null,
  };

  return {
    authorizationUrl: authorizationUrl(oauthConfig, payload.state),
  };
}

// ---------------------------------------------------------------------------
// Install: complete (OAuth callback handler)
// ---------------------------------------------------------------------------

export async function installComplete(
  payload: InstallCompletePayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ installed: true; scope: string; cloudId: string }> {
  if (!_state) throw new Error("k9o-jira: installStart must be called first.");
  const tokens = await exchangeCode(_state.oauthConfig, payload.code, k9o);

  const [{ data: accessEnc }, { data: refreshEnc }] = await Promise.all([
    k9o.kibo.encrypt(tokens.accessToken, "jira-access-token"),
    k9o.kibo.encrypt(tokens.refreshToken || "", "jira-refresh-token"),
  ]);

  _state.tokens = tokens;
  _state.tokenCipher = {
    accessCt: accessEnc.ciphertext,
    refreshCt: refreshEnc.ciphertext,
    keyId: accessEnc.keyId,
  };

  return { installed: true, scope: tokens.scope, cloudId: tokens.cloudId };
}

export function uninstall(): void {
  _state = null;
}

// ---------------------------------------------------------------------------
// Webhook receiver
// ---------------------------------------------------------------------------

/**
 * handleWebhook — parse + normalise an inbound Jira webhook the gateway has already verified.
 *
 * Returns { accepted: true, event } on success or { accepted: false, reason }
 * when the extension is not installed.
 */
export async function handleWebhook(
  payload: WebhookHandlePayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<WebhookHandleResult> {
  if (!_state) return { accepted: false, reason: "extension not installed" };

  const eventIdHeader =
    payload.headers["x-atlassian-webhook-identifier"] ??
    payload.headers["X-Atlassian-Webhook-Identifier"];

  // The gateway verified this delivery (`atlassian-jwt`) before dispatch; the
  // extension holds no webhook signing secret and checks no signature. Jira has no signed timestamp, so a
  // byte-identical replay reaches here again: the event identity below is the body hash, so it is idempotent.
  void k9o;

  // Dedupe on the signed bytes, not on the unsigned delivery header (see NormalisedEvent.eventId).
  const bodyKey = `sha256:${await sha256Hex(payload.rawBody)}`;
  const event: NormalisedEvent = {
    ...normaliseWebhook(bodyKey, payload.body),
    ...(eventIdHeader !== undefined && eventIdHeader !== "" ? { deliveryId: String(eventIdHeader) } : {}),
  };
  return { accepted: true, event };
}

/**
 * processEvent — extract entity rows for a normalised event.
 *
 * Returns the raw-event row plus sparse entity rows; only the entity matching
 * the event type is populated.
 */
export function processEvent(
  event: NormalisedEvent,
  cloudId = "",
): {
  rawRow: NormalisedEvent;
  issueRow: ReturnType<typeof extractIssueRow>;
  commentRow: ReturnType<typeof extractCommentRow>;
  sprintRow: ReturnType<typeof extractSprintRow>;
  projectRow: ReturnType<typeof extractProjectRow>;
} {
  return {
    rawRow: event,
    issueRow: extractIssueRow(event, cloudId),
    commentRow: extractCommentRow(event, cloudId),
    sprintRow: extractSprintRow(event, cloudId),
    projectRow: extractProjectRow(event, cloudId),
  };
}

// ---------------------------------------------------------------------------
// Feature flags (defaults)
// ---------------------------------------------------------------------------

export type JiraFeatureFlags = {
  /** Maximum issues fetched per project during post-install backfill. Default: 1000 */
  backfill_max_issues_per_project: number;
  /** Maximum results per JQL page request. Default: 50 */
  jql_max_results_per_page: number;
  /** Global outbound API kill switch. Default: true */
  outbound_enabled: boolean;
};

/** Code defaults (non-boolean) plus the manifest's boolean feature_flags default. */
export const JIRA_FEATURE_FLAG_DEFAULTS: Readonly<JiraFeatureFlags> = {
  ...FEATURE_FLAG_DEFAULTS,
  outbound_enabled: true,
};

// ---------------------------------------------------------------------------
// Token rotation tick (background WASM handler)
// ---------------------------------------------------------------------------

/**
 * tokenRotationTick — refresh Atlassian access token when near expiry.
 *
 * Checks if the stored access token will expire within REFRESH_THRESHOLD_SECONDS
 * (5 minutes). If so, calls refreshTokens(), re-encrypts both tokens via Kibo,
 * and updates _state. Safe to call on every background tick.
 *
 * Throws with code JIRA_TOKEN_REFRESH_FAILED if the Atlassian refresh call fails.
 * Returns { rotated: false } if the extension is not installed or token is fresh.
 */
const REFRESH_THRESHOLD_SECONDS = 5 * 60;

export async function tokenRotationTick(
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ rotated: boolean; reason?: string }> {
  if (!_state || !_state.tokenCipher || !_state.tokens) {
    return { rotated: false, reason: "not installed" };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    _state.tokens.expiresAt > 0 &&
    _state.tokens.expiresAt - nowSeconds > REFRESH_THRESHOLD_SECONDS
  ) {
    return { rotated: false, reason: "token not near expiry" };
  }

  // Decrypt stored refresh token
  const { data: refreshDec } = await k9o.kibo.decrypt(
    _state.tokenCipher.refreshCt,
    _state.tokenCipher.keyId,
  );

  let newTokens: OAuthTokens;
  try {
    newTokens = await refreshTokens(_state.oauthConfig, refreshDec.plaintext, k9o);
  } catch (err) {
    throw Object.assign(
      new Error(
        `Token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
      { code: JiraErrorCode.JIRA_TOKEN_REFRESH_FAILED },
    );
  }

  const [{ data: accessEnc }, { data: refreshEnc }] = await Promise.all([
    k9o.kibo.encrypt(newTokens.accessToken, "jira-access-token"),
    k9o.kibo.encrypt(newTokens.refreshToken || "", "jira-refresh-token"),
  ]);

  _state.tokens = newTokens;
  _state.tokenCipher = {
    accessCt: accessEnc.ciphertext,
    refreshCt: refreshEnc.ciphertext,
    keyId: accessEnc.keyId,
  };

  return { rotated: true };
}
