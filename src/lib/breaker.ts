import { getFeatureName, updateFeatureState, type CheckoutPath, type FlagContext } from './flagsmith.ts';
import { kv } from './kv.ts';

export const FAILURE_THRESHOLD = 5;
const MAX_EVENTS = 30;
const SANDBOX_TTL_MS = 24 * 60 * 60 * 1000;
// Long enough for one Flagsmith write; a crashed instance cannot hold the lock for ever.
const TRIP_LOCK_MS = 15_000;

export type BreakerEventKind = 'tripped' | 'trip_failed' | 'restored' | 'manual_off';

export interface BreakerEvent {
  at: string;
  kind: BreakerEventKind;
  message: string;
  ms?: number;
}

export interface BreakerSnapshot {
  threshold: number;
  /** Consecutive failed checkouts on v2. */
  failures: number;
  /** The agent switched the flag off and is waiting for a person to switch it back on. */
  tripped: boolean;
  trippedAt: string | null;
  /** How long the Flagsmith write took when the agent switched the flag off. */
  mitigationMs: number | null;
  events: BreakerEvent[];
}

interface TripState {
  tripped: boolean;
  trippedAt: string | null;
  mitigationMs: number | null;
}

const IDLE: TripState = { tripped: false, trippedAt: null, mitigationMs: null };

/**
 * State lives in the shared store (Redis on Vercel), so every server instance sees the same count.
 * Live traffic shares one breaker; each sandbox demo tab has its own, which expires after a day.
 */
function keys(ctx: FlagContext) {
  const base = ctx.sandbox ? `ts:sb:${ctx.scope || 'shared'}` : 'ts:live';
  return {
    failures: `${base}:failures`,
    trip: `${base}:trip`,
    lock: `${base}:lock`,
    events: `${base}:events`,
    ttl: ctx.sandbox && ctx.scope ? SANDBOX_TTL_MS : undefined,
  };
}

async function readTrip(ctx: FlagContext): Promise<TripState> {
  const raw = await kv().get(keys(ctx).trip);
  if (!raw) return IDLE;
  try {
    return { ...IDLE, ...(JSON.parse(raw) as Partial<TripState>) };
  } catch {
    return IDLE;
  }
}

async function writeTrip(ctx: FlagContext, state: TripState): Promise<void> {
  await kv().set(keys(ctx).trip, JSON.stringify(state), { px: keys(ctx).ttl });
}

async function setFailures(ctx: FlagContext, n: number): Promise<void> {
  await kv().set(keys(ctx).failures, String(n), { px: keys(ctx).ttl });
}

async function log(ctx: FlagContext, kind: BreakerEventKind, message: string, ms?: number): Promise<void> {
  const event: BreakerEvent = { at: new Date().toISOString(), kind, message, ms };
  await kv().pushCapped(keys(ctx).events, JSON.stringify(event), MAX_EVENTS, keys(ctx).ttl);
}

export async function getBreakerSnapshot(ctx: FlagContext): Promise<BreakerSnapshot> {
  const k = keys(ctx);
  const [failures, trip, events] = await Promise.all([kv().get(k.failures), readTrip(ctx), kv().list(k.events, MAX_EVENTS)]);
  return {
    threshold: FAILURE_THRESHOLD,
    failures: Number(failures ?? 0),
    ...trip,
    events: events.flatMap((e) => {
      try {
        return [JSON.parse(e) as BreakerEvent];
      } catch {
        return [];
      }
    }),
  };
}

/**
 * Called for every checkout. A v2 read that started after the trip means someone switched the flag
 * back on outside ToggleShield (for example in the Flagsmith dashboard), so the breaker stops waiting.
 * Reads that started before the trip are requests that were already in flight.
 */
async function noteRequest(ctx: FlagContext, path: CheckoutPath, readStartedAt: number): Promise<void> {
  if (path !== 'v2_smart_checkout') return;
  const trip = await readTrip(ctx);
  const trippedAtMs = trip.trippedAt ? Date.parse(trip.trippedAt) : Infinity;
  if (trip.tripped && readStartedAt > trippedAtMs) {
    await Promise.all([writeTrip(ctx, IDLE), setFailures(ctx, 0), kv().set(keys(ctx).lock, '0', { px: 1 })]);
    await log(ctx, 'restored', `${getFeatureName()} was switched back on outside ToggleShield`);
  }
}

export async function recordSuccess(ctx: FlagContext, path: CheckoutPath, readStartedAt: number): Promise<BreakerSnapshot> {
  await noteRequest(ctx, path, readStartedAt);
  if (path === 'v2_smart_checkout') await setFailures(ctx, 0);
  return getBreakerSnapshot(ctx);
}

export async function recordFailure(ctx: FlagContext, path: CheckoutPath, readStartedAt: number): Promise<BreakerSnapshot> {
  await noteRequest(ctx, path, readStartedAt);
  const k = keys(ctx);
  const failures = await kv().incr(k.failures, k.ttl);

  if (failures >= FAILURE_THRESHOLD && !(await readTrip(ctx)).tripped) {
    // Concurrent failures, possibly on other instances, must not send several PATCHes.
    if (await kv().set(k.lock, '1', { px: TRIP_LOCK_MS, nx: true })) {
      await trip(ctx, failures);
    }
  }
  return getBreakerSnapshot(ctx);
}

async function trip(ctx: FlagContext, failures: number): Promise<void> {
  const feature = getFeatureName();
  try {
    const result = await updateFeatureState(false, ctx);
    const trippedAt = new Date().toISOString();
    await writeTrip(ctx, { tripped: true, trippedAt, mitigationMs: result.durationMs });
    await log(ctx, 'tripped', `${failures} checkouts failed in a row, so ${feature} was switched off`, result.durationMs);
    console.warn(
      JSON.stringify({
        event: 'KILL_SWITCH_ENGAGED',
        feature,
        mode: ctx.sandbox ? 'sandbox' : 'live',
        newState: false,
        mitigationTimeMs: result.durationMs,
        reason: `${failures} consecutive HTTP 500s on v2_smart_checkout`,
        timestamp: trippedAt,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    await log(ctx, 'trip_failed', `Could not switch ${feature} off: ${message}`);
    console.error(JSON.stringify({ event: 'KILL_SWITCH_FAILED', feature, error: message }));
  }
}

export async function markManualOff(ctx: FlagContext, durationMs: number): Promise<void> {
  await writeTrip(ctx, { tripped: true, trippedAt: new Date().toISOString(), mitigationMs: durationMs });
  await log(ctx, 'manual_off', `${getFeatureName()} was switched off by hand`, durationMs);
}

export async function markRestored(ctx: FlagContext, durationMs: number): Promise<void> {
  await Promise.all([writeTrip(ctx, IDLE), setFailures(ctx, 0)]);
  await kv().set(keys(ctx).lock, '0', { px: 1 });
  await log(ctx, 'restored', `A person approved it and ${getFeatureName()} was switched back on`, durationMs);
}
