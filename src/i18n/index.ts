/**
 * Message catalog for every string the API returns to a caller.
 *
 * One entry per message, keyed by a stable id, so adding a locale is adding one
 * object and a typo in a key is a compile error rather than a missing string at
 * runtime. Locales are complete by type: a catalog cannot omit a key.
 */

export type Locale = "en-US";

export const DEFAULT_LOCALE: Locale = "en-US";

export const LOCALES: readonly Locale[] = ["en-US"];

const enUS = {
  // --- configuration / startup ---------------------------------------------
  "config.apiKeyMissing": "API_KEY must be configured",
  "config.apiKeyInvalid": "API_KEY must be a valid Bearer token without whitespace or commas",
  "config.baseUrlInvalid": "Invalid ANTIGRAVITY_BASE_URL: {value}",
  "config.baseUrlNotHttps": "ANTIGRAVITY_BASE_URL must use https (got {protocol})",
  "config.baseUrlHasCredentials": "ANTIGRAVITY_BASE_URL must not include credentials",
  "config.baseUrlHostNotAllowed":
    'ANTIGRAVITY_BASE_URL host "{host}" is not allowed; use a *.googleapis.com endpoint',
  "config.clientCredentialsMissing":
    "ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET are required: no secret is embedded in the code.",

  // --- account pool --------------------------------------------------------
  "account.notFound": "account not found",
  "account.notFoundAfterUpsert": "account {id} not found after upsert",
  "account.vanishedDuringRefresh": "account {id} vanished during refresh",
  "account.refreshFailed": "failed to renew the access token",
  "account.validationRequired":
    "Account requires browser verification (VALIDATION_REQUIRED). Open the validation link, then POST /admin/accounts/{id}/onboard to retry.",
  "account.validationPending": "Browser verification required: {url}",
  "account.onboardingFailed":
    "Onboarding did not finish: {detail}. Retry with POST /admin/accounts/{id}/onboard.",
  "account.notOnboarded":
    "Account has no projectId yet: POST /admin/accounts/{id}/onboard continues onboarding.",
  "account.disabledByOperator": "disabled by operator",
  "account.tosBlocked":
    "Upstream blocked this account for a Terms of Service violation (403 TOS_VIOLATION). Appeal: {appeal}. It stays out of the pool until Google reinstates it and the account is re-onboarded.",
  "account.tosBlockedNoAppeal":
    "Upstream blocked this account for a Terms of Service violation (403 TOS_VIOLATION). It stays out of the pool until Google reinstates it and the account is re-onboarded.",
  "account.noEligible":
    "No eligible account in the pool: register or re-enable one under /admin/accounts.",
  "account.allFailed": "All accounts failed: {failures}",

  // --- quota summary -------------------------------------------------------
  "quota.summaryNeedsSubscription":
    "The quota summary requires a paid subscription (403 SUBSCRIPTION_REQUIRED). This account reports no quota groups and is scheduled after accounts whose quota can be measured; it still serves requests normally. Raise its priority to use it first. Upstream said: {detail}",
  "quota.summaryUnavailable": "Could not read the quota summary: {detail}",

  // --- admin login flow ----------------------------------------------------
  "admin.callbackUrlRequired": "callbackUrl is required",
  "admin.callbackUrlInvalid": "callbackUrl is not a valid URL",
  "admin.callbackUrlMissingParams": "callbackUrl is missing code or state",
  "admin.stateUnknown": "state is unknown or expired; restart the login",

  // --- ingress authentication ----------------------------------------------
  "auth.invalidCredentials": "Invalid authentication credentials",

  // --- chat route ----------------------------------------------------------
  "chat.modelNotFound": "Model '{model}' not found",
  "chat.modelRejected": "Model '{model}' was rejected upstream: {detail}",
  "chat.poolEmpty":
    "Model '{model}' is unavailable: the account pool is out of quota for it. It clears in ~{reset}. Try another model.",
  "chat.poolEmptyNoReset":
    "Model '{model}' is unavailable: no account in the pool can serve it. Try another model.",
  "chat.requestRefused":
    "The upstream refused this request on {accounts} accounts with the same answer: {detail} The request itself is what it rejects; retrying it unchanged fails the same way.",
  "chat.poolAllBlocked":
    "All {accounts} account(s) in the pool are blocked upstream for a Terms of Service violation (403 TOS_VIOLATION). Appeal at {appeal}, then re-onboard the account or register a new one under /admin/accounts.",
  "chat.poolAllBlockedNoAppeal":
    "All {accounts} account(s) in the pool are blocked upstream for a Terms of Service violation (403 TOS_VIOLATION). Register a new account under /admin/accounts.",
  "chat.messagesEmpty": "toContents expects a non-empty list of messages",
  "chat.externalImageUrlUnsupported":
    "External image URLs are not supported ({field}); provide a base64 data URI (data:image/...;base64,...)",
  "chat.invalidImageDataUri":
    "Invalid image data URI ({field}); expected data:image/<type>;base64,<data>",
  "chat.accountWithoutProjectId": "account has no projectId",
  "chat.streamWithoutFinishReason": "stream ended without finishReason",
  "chat.clientDisconnected": "client disconnected",

  "warn.systemInstructionRelocated":
    "The system instruction was moved, verbatim, to the first user turn: the upstream refuses this text in the system role (measured upstream defect), and the same text in the user role is accepted.",

  "warn.contentMasked":
    "A measured upstream-refused phrase was rewritten in place: the upstream answers a false 429 RESOURCE_EXHAUSTED for this literal (measured defect), and the rewritten text is accepted.",

  // --- search grounding ----------------------------------------------------
  "search.sources": "Fontes consultadas",

  // --- upstream transport --------------------------------------------------
  "upstream.cancelledByClient": "stream request cancelled by the client",
  "upstream.readAborted": "stream read aborted",
  "upstream.noHeaders": "upstream did not send headers within {ms}ms",
  "upstream.stalled": "stream produced no data for {ms}ms",
  "upstream.emptyBody": "response has no body",
  "upstream.noEndpoint": "no endpoint responded",

  // --- OAuth ---------------------------------------------------------------
  "oauth.tokenExchangeFailed": "Token exchange failed ({status}): {detail}",
  "oauth.tokenResponseNotJson": "Token response was not valid JSON: {detail}",
  "oauth.missingAccessToken": "Token response has no access_token",
  "oauth.missingRefreshToken":
    "No refresh_token: sign in again ensuring access_type=offline and prompt=consent",
  "oauth.refreshMissingAccessToken": "Refresh response has no access_token",
  "oauth.loadCodeAssistFailed": "loadCodeAssist responded {status}",
  "oauth.loadCodeAssistNoProject": "loadCodeAssist returned no projectId",
  "oauth.projectIdDiscoveryFailed": "Could not discover the projectId: {detail}",

  // --- diagnostic warnings -------------------------------------------------
  "warn.ignoredField": "Field '{field}' is not supported upstream and was ignored",
  "warn.unrecognizedField": "Field '{field}' is not recognized and was ignored",
  "warn.droppedMedia": "Media block '{type}' is not supported and was omitted",
  "warn.ignoredImageDetail": "Field '{field}' ('{detail}') is not supported upstream and was ignored",
  "warn.invalidToolArgs": "Tool call arguments were not valid JSON and were sent empty",
  "warn.droppedSchemaKeywords": "Unsupported schema keywords were dropped: {keywords}",
  "warn.unverifiedStop":
    "Stop requested; upstream honoring is unverified -- the delimiter may appear in content",
  "warn.disabledGenConfig": "generationConfig mapping is disabled by kill-switch",
  "warn.unknownFinishReason": "Unknown finish reason '{reason}' reported as 'stop'",
  "warn.promptBlocked": "Prompt blocked by upstream safety filters: {reason}",
  "warn.toolOmittedRef": "Tool '{name}' was omitted: unresolvable $ref",
  "warn.ignoredFieldN":
    "Field 'n' is not supported upstream and was ignored (only one choice is returned)",
  "warn.invalidStop": "Field 'stop' must be a string or array of strings and was ignored",
  "warn.searchUnsupportedModel":
    "Field 'web_search' is only supported on Gemini models and was ignored",
} as const;

export type MessageKey = keyof typeof enUS;

/** Every key the default catalog defines, for completeness checks. */
export const MESSAGE_KEYS = Object.keys(enUS) as MessageKey[];

const CATALOGS: Record<Locale, Record<MessageKey, string>> = {
  "en-US": enUS,
};

export type MessageParams = Record<string, string | number>;

/** Leaves `{param}` in place when the value is absent, so a gap is visible, never silent. */
function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (placeholder, key: string) => {
    const value = params[key];
    return value === undefined ? placeholder : String(value);
  });
}

let activeLocale: Locale = DEFAULT_LOCALE;

/**
 * Reads the configured locale. An unknown or absent value falls back to the
 * default rather than failing: a bad locale must not stop the service.
 */
export function resolveLocale(env: NodeJS.ProcessEnv = process.env): Locale {
  const raw = env.APP_LOCALE?.trim();
  if (!raw) return DEFAULT_LOCALE;
  const match = LOCALES.find((locale) => locale.toLowerCase() === raw.toLowerCase());
  return match ?? DEFAULT_LOCALE;
}

export function setLocale(locale: Locale): void {
  activeLocale = locale;
}

export function getLocale(): Locale {
  return activeLocale;
}

export function resetLocaleForTests(): void {
  activeLocale = DEFAULT_LOCALE;
}

/** Renders a catalog entry in the active locale. */
export function t(key: MessageKey, params?: MessageParams): string {
  return interpolate(CATALOGS[activeLocale][key], params);
}
