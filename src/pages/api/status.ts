import type { APIRoute } from 'astro';
import { getBreakerSnapshot } from '../../lib/breaker';
import { getFeatureState, resolveCheckoutPath } from '../../lib/flagsmith';
import { errorResponse, jsonResponse, ownerCheck, requestContext } from '../../lib/http';
import { kv } from '../../lib/kv';

export const GET: APIRoute = async ({ request }) => {
  try {
    const ctx = requestContext(request);
    const [state, breaker] = await Promise.all([getFeatureState(ctx), getBreakerSnapshot(ctx)]);

    return jsonResponse(
      {
        enabled: state.enabled,
        feature: state.featureName,
        activePath: resolveCheckoutPath(state.enabled),
        latencyMs: state.latencyMs,
        mode: state.mode,
        liveAvailable: ctx.liveAvailable,
        owner: ownerCheck(request),
        storage: kv().kind,
        breaker,
        timestamp: new Date().toISOString(),
      },
      200,
    );
  } catch (error) {
    return errorResponse(error, 'Failed to fetch Flagsmith status');
  }
};
