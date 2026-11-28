import { kv } from './kv.ts';

const DEFAULT_EDGE_API_URL = 'https://edge.api.flagsmith.com/api/v1/flags/';
const DEFAULT_ADMIN_API_BASE = 'https://api.flagsmith.com/api/v1';
const DEFAULT_FEATURE_NAME = 'v2_checkout';
const REQUEST_TIMEOUT_MS = 10_000;
const PLACEHOLDER_MARKER = 'your_flagsmith_';
// The Edge API is served from a CDN and can lag a write by a few seconds. Trust our own
// successful write for this long so the checkout path does not flip back mid-incident.
const WRITE_THROUGH_TTL_MS = 20_000;

// A sandbox scope that nobody has touched for a day is dropped.
const SANDBOX_SCOPE_TTL_MS = 24 * 60 * 60 * 1000;
const WRITE_THROUGH_KEY = 'ts:live:write-through';

const store = globalThis as typeof globalThis & {
  __toggleshieldFeatureStateId?: string;
  __toggleshieldFeatureId?: string;
};

export type CheckoutPath = 'v2_smart_checkout' | 'v1_legacy_checkout';
export type FlagsmithMode = 'live' | 'sandbox';

/**
 * Which flag a request works on. Live means the real Flagsmith flag. Sandbox means a flag kept in
 * the shared store; `scope` gives each demo tab its own copy ('' is the shared sandbox flag).
 */
export interface FlagContext {
  sandbox: boolean;
  scope: string;
}

export function defaultContext(): FlagContext {
  return { sandbox: isSandboxMode(), scope: '' };
}

export interface FeatureStateResult {
  enabled: boolean;
  featureName: string;
  latencyMs: number;
  mode: FlagsmithMode;
}

export interface UpdateFeatureStateResult {
  success: boolean;
  durationMs: number;
  newState: boolean;
  mode: FlagsmithMode;
}

interface FlagsmithEdgeFlag {
  id?: number | string;
  enabled?: boolean;
  feature_state_value?: unknown;
  feature?: {
    id?: number | string;
    name?: string;
    type?: string;
  };
}

interface FlagsmithFeatureStateRecord {
  id?: number | string;
  enabled?: boolean;
  identity?: unknown;
  feature_segment?: unknown;
}

interface FlagsmithPatchResponse {
  enabled?: boolean;
  environment_default?: { enabled?: boolean };
}

export class FlagsmithError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'FlagsmithError';
    this.statusCode = statusCode;
  }
}

export function readEnv(key: string): string | undefined {
  const processVal = typeof process !== 'undefined' ? process.env[key] : undefined;
  if (processVal !== undefined && processVal.trim() !== '') {
    return processVal.trim();
  }

  const metaEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  const metaVal = metaEnv?.[key];
  if (metaVal !== undefined && metaVal.trim() !== '') {
    return metaVal.trim();
  }

  return undefined;
}

/** Returns the value only when it is set and is not a `.env.example` placeholder. */
function readConfigured(key: string): string | undefined {
  const value = readEnv(key);
  return value && !value.includes(PLACEHOLDER_MARKER) ? value : undefined;
}

function requireEnv(key: string): string {
  const value = readConfigured(key);
  if (!value) {
    throw new FlagsmithError(`Missing required environment variable: ${key}`, 500);
  }
  return value;
}

function roundMs(durationMs: number): number {
  return Number(durationMs.toFixed(2));
}

function adminApiBase(): string {
  return (readEnv('FLAGSMITH_ADMIN_API_URL') ?? DEFAULT_ADMIN_API_BASE).replace(/\/+$/, '');
}

function futureApiBase(): string {
  return adminApiBase().replace(/\/v1$/, '/__future__');
}

export function getFeatureName(): string {
  return readEnv('FLAGSMITH_FEATURE_NAME') ?? DEFAULT_FEATURE_NAME;
}

export function resolveCheckoutPath(enabled: boolean): CheckoutPath {
  return enabled ? 'v2_smart_checkout' : 'v1_legacy_checkout';
}

/**
 * Sandbox mode keeps the demo usable when no Flagsmith environment is configured
 * (fresh clone, or a deploy without env vars). The flag then lives in server memory.
 */
export function isSandboxMode(): boolean {
  if (readEnv('FLAGSMITH_DEMO_MODE')?.toLowerCase() === 'true') {
    return true;
  }
  return !readConfigured('FLAGSMITH_ENV_KEY');
}

function sandboxKey(scope: string): string {
  return `ts:sb:${scope || 'shared'}:flag`;
}

async function getSandboxEnabled(scope: string): Promise<boolean> {
  return (await kv().get(sandboxKey(scope))) !== '0';
}

async function setSandboxEnabled(enabled: boolean, scope: string): Promise<void> {
  await kv().set(sandboxKey(scope), enabled ? '1' : '0', { px: scope ? SANDBOX_SCOPE_TTL_MS : undefined });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readErrorBody(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  return body ? `: ${body.slice(0, 200)}` : '';
}

/**
 * Queries the Flagsmith Edge API to determine whether the target feature flag is enabled.
 */
export async function getFeatureState(ctx: FlagContext = defaultContext()): Promise<FeatureStateResult> {
  const featureName = getFeatureName();

  if (ctx.sandbox) {
    const startedAt = performance.now();
    await delay(18);
    return {
      enabled: await getSandboxEnabled(ctx.scope),
      featureName,
      latencyMs: roundMs(performance.now() - startedAt),
      mode: 'sandbox',
    };
  }

  const envKey = requireEnv('FLAGSMITH_ENV_KEY');
  const edgeApiUrl = readEnv('FLAGSMITH_EDGE_API_URL') ?? DEFAULT_EDGE_API_URL;

  const startedAt = performance.now();
  let response: Response;

  try {
    response = await fetch(edgeApiUrl, {
      method: 'GET',
      headers: {
        'X-Environment-Key': envKey,
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown network error';
    throw new FlagsmithError(`Failed to reach Flagsmith Edge API: ${message}`, 502);
  }

  const latencyMs = roundMs(performance.now() - startedAt);

  if (!response.ok) {
    throw new FlagsmithError(
      `Flagsmith Edge API returned HTTP ${response.status}${await readErrorBody(response)}`,
      502,
    );
  }

  let flags: unknown;
  try {
    flags = await response.json();
  } catch {
    throw new FlagsmithError('Flagsmith Edge API returned invalid JSON', 502);
  }

  if (!Array.isArray(flags)) {
    throw new FlagsmithError('Unexpected Flagsmith Edge API response: expected flag array', 502);
  }

  const matchedFlag = (flags as FlagsmithEdgeFlag[]).find(
    (item) => item?.feature?.name === featureName,
  );
  let enabled = Boolean(matchedFlag?.enabled);
  if (matchedFlag?.feature?.id !== undefined) store.__toggleshieldFeatureId = String(matchedFlag.feature.id);

  // Kept in the shared store so every server instance follows the last write, not only the one that made it.
  const pending = await kv().get(WRITE_THROUGH_KEY);
  if (pending === '1' || pending === '0') enabled = pending === '1';

  return { enabled, featureName, latencyMs, mode: 'live' };
}

/**
 * Finds the environment-level feature state ID for the flag. The Management API addresses
 * feature states, not features, so this saves users from digging the ID out by hand.
 */
async function resolveFeatureStateId(serverKey: string, envKey: string): Promise<string> {
  const configured = readConfigured('FLAGSMITH_FEATURE_ID');
  if (configured) return configured;
  if (store.__toggleshieldFeatureStateId) return store.__toggleshieldFeatureStateId;

  const featureName = getFeatureName();
  const url = `${adminApiBase()}/environments/${encodeURIComponent(envKey)}/featurestates/?feature_name=${encodeURIComponent(featureName)}`;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Api-Key ${serverKey}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown network error';
    throw new FlagsmithError(`Failed to reach Flagsmith Management API: ${message}`, 502);
  }

  if (!response.ok) {
    throw new FlagsmithError(
      `Could not look up the feature state for '${featureName}' (HTTP ${response.status})${await readErrorBody(response)}`,
      502,
    );
  }

  const data = (await response.json().catch(() => null)) as
    | { results?: FlagsmithFeatureStateRecord[] }
    | FlagsmithFeatureStateRecord[]
    | null;
  const records = Array.isArray(data) ? data : (data?.results ?? []);
  const environmentDefault = records.find((r) => !r.identity && !r.feature_segment);

  if (environmentDefault?.id === undefined || environmentDefault.id === null) {
    throw new FlagsmithError(
      `Feature '${featureName}' was not found in this Flagsmith environment. Create it, or set FLAGSMITH_FEATURE_ID.`,
      502,
    );
  }

  store.__toggleshieldFeatureStateId = String(environmentDefault.id);
  return store.__toggleshieldFeatureStateId;
}

/** The Edge API read already carries the feature ID; read once more only if nothing has read it yet. */
async function resolveFeatureId(): Promise<string> {
  if (!store.__toggleshieldFeatureId) await getFeatureState({ sandbox: false, scope: '' });
  if (!store.__toggleshieldFeatureId) {
    throw new FlagsmithError(
      `Feature '${getFeatureName()}' was not found in this Flagsmith environment. Create it first.`,
      502,
    );
  }
  return store.__toggleshieldFeatureId;
}

async function managementPatch(url: string, serverKey: string, body: unknown): Promise<Response> {
  try {
    return await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Api-Key ${serverKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown network error';
    throw new FlagsmithError(`Failed to reach Flagsmith Management API: ${message}`, 502);
  }
}

/**
 * Updates the target feature state via the Flagsmith Management API (PATCH).
 */
export async function updateFeatureState(
  enabled: boolean,
  ctx: FlagContext = defaultContext(),
): Promise<UpdateFeatureStateResult> {
  if (ctx.sandbox) {
    const startedAt = performance.now();
    await delay(42);
    await setSandboxEnabled(enabled, ctx.scope);
    return {
      success: true,
      durationMs: roundMs(performance.now() - startedAt),
      newState: enabled,
      mode: 'sandbox',
    };
  }

  const serverKey = requireEnv('FLAGSMITH_SERVER_KEY');
  const envKey = requireEnv('FLAGSMITH_ENV_KEY');
  const featureId = await resolveFeatureId();

  const startedAt = performance.now();
  // The __future__ endpoint works whether or not the environment uses Feature Versioning v2;
  // the classic feature-state PATCH is rejected with HTTP 400 on v2 environments.
  let response = await managementPatch(
    `${futureApiBase()}/environments/${encodeURIComponent(envKey)}/features/${encodeURIComponent(featureId)}/`,
    serverKey,
    { environment_default: { enabled } },
  );

  if (response.status === 404 || response.status === 405) {
    // Older or self-hosted Flagsmith without the __future__ endpoints.
    await response.body?.cancel();
    const featureStateId = await resolveFeatureStateId(serverKey, envKey);
    response = await managementPatch(
      `${adminApiBase()}/environments/${encodeURIComponent(envKey)}/featurestates/${encodeURIComponent(featureStateId)}/`,
      serverKey,
      { enabled },
    );
  }

  const durationMs = roundMs(performance.now() - startedAt);

  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? ' (FLAGSMITH_SERVER_KEY must be an Organisation API key, not an SDK key)'
        : '';
    throw new FlagsmithError(
      `Flagsmith Management API returned HTTP ${response.status}${hint}${await readErrorBody(response)}`,
      502,
    );
  }

  let data: FlagsmithPatchResponse | null = null;
  try {
    data = (await response.json()) as FlagsmithPatchResponse;
  } catch {
    // An empty body on success still means the write was accepted.
  }

  const reported = data?.environment_default?.enabled ?? data?.enabled;
  const newState = typeof reported === 'boolean' ? reported : enabled;
  await kv().set(WRITE_THROUGH_KEY, newState ? '1' : '0', { px: WRITE_THROUGH_TTL_MS });

  return {
    success: true,
    durationMs,
    newState,
    mode: 'live',
  };
}
