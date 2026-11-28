import type { APIRoute } from 'astro';
import { getBreakerSnapshot, markRestored } from '../../lib/breaker';
import { getFeatureName, updateFeatureState } from '../../lib/flagsmith';
import { errorResponse, jsonResponse, requestContext } from '../../lib/http';

/** The human approval step: the only way ToggleShield switches the flag back on. */
export const POST: APIRoute = async ({ request }) => {
  try {
    const ctx = requestContext(request);
    const feature = getFeatureName();
    const result = await updateFeatureState(true, ctx);
    await markRestored(ctx, result.durationMs);

    console.info(
      JSON.stringify({
        event: 'ROLLOUT_RESTORED_BY_OPERATOR',
        feature,
        mode: result.mode,
        newState: result.newState,
        durationMs: result.durationMs,
        timestamp: new Date().toISOString(),
      }),
    );

    return jsonResponse(
      {
        success: result.success,
        action: 'ROLLOUT_RESTORED_BY_OPERATOR',
        feature,
        mode: result.mode,
        newState: result.newState,
        durationMs: result.durationMs,
        breaker: await getBreakerSnapshot(ctx),
      },
      200,
    );
  } catch (error) {
    return errorResponse(error, 'Failed to restore feature rollout');
  }
};
