/**
 * Code defaults for the non-boolean feature flags. The gateway's manifest
 * schema only carries boolean `feature_flags`, so numeric tunables live here.
 */
export type FeatureFlagDefaults = {
  /** Maximum issues fetched per project during post-install backfill. */
  readonly backfill_max_issues_per_project: number;
  /** Issues per page for JQL pagination (max 100 per Jira API limits). */
  readonly jql_max_results_per_page: number;
};

export const FEATURE_FLAG_DEFAULTS: FeatureFlagDefaults = {
  backfill_max_issues_per_project: 1000,
  jql_max_results_per_page: 50,
};

/**
 * Read a non-boolean flag from a runtime config's `featureFlags` bag, falling
 * back to FEATURE_FLAG_DEFAULTS when absent or of the wrong type.
 */
export function getFeatureFlagNumber(
  config: { readonly featureFlags?: Readonly<Record<string, unknown>> } | undefined,
  key: keyof FeatureFlagDefaults,
): number {
  const v = config?.featureFlags?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : FEATURE_FLAG_DEFAULTS[key];
}
