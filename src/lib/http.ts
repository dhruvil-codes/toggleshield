import { timingSafeEqual } from 'node:crypto';
import { FlagsmithError, isSandboxMode, readEnv, type FlagContext } from './flagsmith.ts';

const SCOPE_PATTERN = /^[a-z0-9-]{8,64}$/i;

/** Demo session id sent by the browser demo. Missing or malformed means the shared scope (''). */
function demoScope(request: Request): string {
  const value = request.headers.get('x-demo-session')?.trim() ?? '';
  return SCOPE_PATTERN.test(value) ? value : '';
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Whether this request may touch the real Flagsmith flag. With TOGGLESHIELD_OWNER_KEY set, only
 * requests carrying it (header x-toggleshield-owner) may. Without it, local runs may and a Vercel
 * deployment may not, so a public deployment never lets strangers switch your real flag.
 */
export function isOwner(request: Request): boolean {
  const ownerKey = readEnv('TOGGLESHIELD_OWNER_KEY');
  if (!ownerKey) return !readEnv('VERCEL');
  const sent = request.headers.get('x-toggleshield-owner')?.trim() ?? '';
  return sent !== '' && sameSecret(sent, ownerKey);
}

/** Lets the demo tell the owner their key was wrong instead of silently falling back to sandbox. */
export function ownerCheck(request: Request): 'accepted' | 'rejected' | 'none' {
  if (!request.headers.get('x-toggleshield-owner')?.trim()) return 'none';
  return isOwner(request) ? 'accepted' : 'rejected';
}

export interface RequestContext extends FlagContext {
  /** Real Flagsmith keys are configured on the server. */
  liveAvailable: boolean;
}

export function requestContext(request: Request): RequestContext {
  const liveAvailable = !isSandboxMode();
  const sandbox = !(liveAvailable && isOwner(request));
  return { sandbox, scope: sandbox ? demoScope(request) : '', liveAvailable };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function errorResponse(error: unknown, fallbackMessage: string): Response {
  if (error instanceof FlagsmithError) {
    return jsonResponse(
      {
        success: false,
        error: error.message,
      },
      error.statusCode,
    );
  }

  const message = error instanceof Error ? error.message : fallbackMessage;
  return jsonResponse(
    {
      success: false,
      error: message,
    },
    500,
  );
}
