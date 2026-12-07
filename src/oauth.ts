/**
 * k9o-jira — Atlassian OAuth 2.0 3LO helpers.
 *
 * Atlassian OAuth 2.0 for Jira Cloud uses the Three-legged OAuth (3LO) flow
 * against auth.atlassian.com. Unlike GitHub/Slack, the token exchange body
 * is JSON (Content-Type: application/json) not form-urlencoded.
 *
 * After token exchange, cloudId is discovered via the accessible-resources
 * endpoint — returns the list of Atlassian sites the user has access to.
 * We use the first site's id and url.
 *
 * Atlassian error shape on token exchange:
 *   - HTTP 4xx with body { message } or { error, error_description }
 *
 * Endpoints:
 *   GET  https://auth.atlassian.com/authorize           (browser redirect)
 *   POST https://auth.atlassian.com/oauth/token         (code exchange + refresh)
 *   GET  https://api.atlassian.com/oauth/token/accessible-resources (cloudId discovery)
 */

import type { ExtensionClient } from "@k9o/extension-runtime";

const AUTHORIZE_URL = "https://auth.atlassian.com/authorize";
const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ACCESSIBLE_RESOURCES_URL =
  "https://api.atlassian.com/oauth/token/accessible-resources";

export type OAuthConfig = {
  /** Atlassian OAuth 2.0 client_id from developer.atlassian.com */
  clientId: string;
  /** Atlassian OAuth 2.0 client_secret */
  clientSecret: string;
  /** K9O-side callback URL registered as the redirect URI */
  redirectUri: string;
  /** Scope list, e.g. ["read:jira-work", "write:jira-work", "offline_access"]; space-separated on wire */
  scopes: string[];
};

export type OAuthTokens = {
  /** Atlassian access token */
  accessToken: string;
  /** Refresh token (requires offline_access scope) */
  refreshToken: string;
  /** Token type — "Bearer" */
  tokenType: string;
  /** Granted scopes (space-separated string as returned by Atlassian) */
  scope: string;
  /** Unix seconds when access_token expires; derived from expires_in */
  expiresAt: number;
  /** Atlassian cloud site ID — discovered via accessible-resources after token exchange */
  cloudId: string;
  /** Atlassian cloud site URL — e.g. "https://your-domain.atlassian.net" */
  cloudUrl: string;
};

/**
 * authorizationUrl — build the Atlassian OAuth 2.0 3LO authorize redirect URL.
 *
 * Includes `audience=api.atlassian.com` and `prompt=consent` as required for
 * Atlassian cloud-only flows. `state` is caller-supplied for CSRF protection.
 */
export function authorizationUrl(config: OAuthConfig, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: config.scopes.join(" "),
    state,
    audience: "api.atlassian.com",
    prompt: "consent",
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * exchangeCode — exchange authorization code for tokens + discover cloudId.
 *
 * Atlassian expects a JSON body (not form-urlencoded). After token exchange,
 * calls discoverCloudId to resolve the first accessible site's id + url.
 */
export async function exchangeCode(
  config: Pick<OAuthConfig, "clientId" | "clientSecret" | "redirectUri">,
  code: string,
  k9o: ExtensionClient,
): Promise<OAuthTokens> {
  const body = {
    grant_type: "authorization_code",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    redirect_uri: config.redirectUri,
  };

  const response = await k9o.fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "(unreadable)");
    let message = text;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      message = String(
        parsed["message"] ?? parsed["error_description"] ?? parsed["error"] ?? text,
      );
    } catch {
      // use raw text
    }
    throw new Error(
      `Atlassian OAuth token exchange HTTP failed (${response.status}): ${message}`,
    );
  }

  const raw = (await response.json()) as Record<string, unknown>;
  const tokens = parseTokenResponse(raw);

  // Discover cloudId after successful token exchange
  const site = await discoverCloudId(tokens.accessToken, k9o);
  return { ...tokens, cloudId: site.id, cloudUrl: site.url };
}

/**
 * refreshTokens — exchange a refresh_token for a new access_token.
 *
 * Requires the `offline_access` scope to have been granted at install time.
 * Atlassian uses JSON body (not form-urlencoded).
 */
export async function refreshTokens(
  config: Pick<OAuthConfig, "clientId" | "clientSecret">,
  refreshToken: string,
  k9o: ExtensionClient,
): Promise<OAuthTokens> {
  const body = {
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
  };

  const response = await k9o.fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "(unreadable)");
    let message = text;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      message = String(
        parsed["message"] ?? parsed["error_description"] ?? parsed["error"] ?? text,
      );
    } catch {
      // use raw text
    }
    throw new Error(
      `Atlassian OAuth refresh HTTP failed (${response.status}): ${message}`,
    );
  }

  const raw = (await response.json()) as Record<string, unknown>;
  const tokens = parseTokenResponse(raw);

  // After refresh, rediscover cloudId (token is still for the same site)
  const site = await discoverCloudId(tokens.accessToken, k9o);
  return { ...tokens, cloudId: site.id, cloudUrl: site.url };
}

/**
 * discoverCloudId — GET accessible-resources with Bearer token.
 *
 * Returns the first site's { id, url, name }. Throws if the list is empty
 * (user has no accessible Jira Cloud sites).
 */
export async function discoverCloudId(
  accessToken: string,
  k9o: ExtensionClient,
): Promise<{ id: string; url: string; name: string }> {
  const response = await k9o.fetch(ACCESSIBLE_RESOURCES_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "(unreadable)");
    throw new Error(
      `Atlassian accessible-resources HTTP failed (${response.status}): ${text}`,
    );
  }

  const raw = (await response.json()) as unknown[];
  const first = raw[0] as Record<string, unknown> | undefined;
  if (!first) {
    throw new Error("Atlassian accessible-resources returned empty list; no Jira Cloud site found.");
  }

  return {
    id: String(first["id"] ?? ""),
    url: String(first["url"] ?? ""),
    name: String(first["name"] ?? ""),
  };
}

function parseTokenResponse(raw: Record<string, unknown>): Omit<OAuthTokens, "cloudId" | "cloudUrl"> {
  if (raw["error"] !== undefined) {
    const err = String(raw["error"]);
    const desc = String(raw["error_description"] ?? raw["message"] ?? "");
    throw new Error(`Atlassian OAuth returned error: ${err}${desc ? ` (${desc})` : ""}`);
  }
  const accessToken = String(raw["access_token"] ?? "");
  const refreshToken = String(raw["refresh_token"] ?? "");
  const expiresIn = Number(raw["expires_in"] ?? 0);
  if (!accessToken) {
    throw new Error("Atlassian OAuth response missing access_token.");
  }
  return {
    accessToken,
    refreshToken,
    scope: String(raw["scope"] ?? ""),
    tokenType: String(raw["token_type"] ?? "Bearer"),
    expiresAt: expiresIn > 0 ? Math.floor(Date.now() / 1000) + expiresIn : 0,
  };
}
