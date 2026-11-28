import type { APIRoute } from 'astro';
import { recordFailure, recordSuccess } from '../../lib/breaker';
import { getFeatureState, resolveCheckoutPath } from '../../lib/flagsmith';
import { errorResponse, jsonResponse, requestContext } from '../../lib/http';

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
  }
  return undefined;
}

async function resolveSimulateOutage(request: Request, url: URL): Promise<boolean> {
  const queryValue = parseBooleanFlag(url.searchParams.get('simulate_outage'));
  if (queryValue !== undefined) {
    return queryValue;
  }

  if (request.method === 'POST') {
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';

    if (contentType.includes('application/json')) {
      try {
        const body = (await request.json()) as Record<string, unknown> | null;
        const bodyValue = parseBooleanFlag(body?.simulate_outage);
        if (bodyValue !== undefined) {
          return bodyValue;
        }
      } catch {
        // Ignore empty or malformed JSON bodies and default to false.
      }
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      try {
        const text = await request.text();
        const params = new URLSearchParams(text);
        const formValue = parseBooleanFlag(params.get('simulate_outage'));
        if (formValue !== undefined) {
          return formValue;
        }
      } catch {
        // Ignore malformed form bodies and default to false.
      }
    }
  }

  return false;
}

async function handleCheckout(request: Request, url: URL): Promise<Response> {
  try {
    const ctx = requestContext(request);
    const readStartedAt = Date.now();
    const [flagState, simulateOutage] = await Promise.all([
      getFeatureState(ctx),
      resolveSimulateOutage(request, url),
    ]);

    const path = resolveCheckoutPath(flagState.enabled);

    if (flagState.enabled && simulateOutage) {
      const breaker = await recordFailure(ctx, path, readStartedAt);
      return jsonResponse(
        {
          error: 'Payment provider timed out on the new checkout (v2)',
          path,
          breaker,
        },
        500,
      );
    }

    const breaker = await recordSuccess(ctx, path, readStartedAt);

    if (flagState.enabled) {
      return jsonResponse(
        { success: true, message: 'Order placed on the new checkout (v2)', path, breaker },
        200,
      );
    }

    return jsonResponse(
      {
        success: true,
        message: 'Order placed on the old checkout (v1)',
        path,
        fallback: true,
        breaker,
      },
      200,
    );
  } catch (error) {
    return errorResponse(error, 'Failed to process checkout request');
  }
}

export const GET: APIRoute = async ({ request, url }) => handleCheckout(request, url);

export const POST: APIRoute = async ({ request, url }) => handleCheckout(request, url);
