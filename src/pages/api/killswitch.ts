import type { APIRoute } from 'astro';
import { getBreakerSnapshot, markManualOff } from '../../lib/breaker';
import { getFeatureName, updateFeatureState } from '../../lib/flagsmith';
import { errorResponse, jsonResponse, requestContext } from '../../lib/http';

/** Manual kill switch. The breaker in /api/checkout calls Flagsmith on its own; this is for people and scripts. */
export const POST: APIRoute = async ({ request }) => {
  try {
    const ctx = requestContext(request);
    const feature = getFeatureName();
    const result = await updateFeatureState(false, ctx);
    await markManualOff(ctx, result.durationMs);

    console.warn(
      JSON.stringify({
        event: 'KILL_SWITCH_ENGAGED',
        feature,
        mode: result.mode,
        newState: result.newState,
        mitigationTimeMs: result.durationMs,
        reason: 'Switched off by hand',
        timestamp: new Date().toISOString(),
      }),
    );

    return jsonResponse(
      {
        success: result.success,
        action: 'KILL_SWITCH_ENGAGED',
        feature,
        mode: result.mode,
        newState: result.newState,
        mitigationTimeMs: result.durationMs,
        breaker: await getBreakerSnapshot(ctx),
      },
      200,
    );
  } catch (error) {
    return errorResponse(error, 'Failed to engage kill switch');
  }
};
