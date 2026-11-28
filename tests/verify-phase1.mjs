import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const MOCK_ENV_KEY = 'mock_env_key_123';
const MOCK_SERVER_KEY = 'ser.mock_server_key_456';
const MOCK_FEATURE_ID = '98765';
const MOCK_FEATURE_NAME = 'v2_checkout';

function logStep(label) {
  console.log(`\n[VERIFY] ${label}`);
}

/**
 * Part 1: Direct unit tests for src/lib/flagsmith.ts verifying exact production URLs & headers.
 */
async function verifyFlagsmithClientUnit() {
  logStep('Unit-testing src/lib/flagsmith.ts with mocked fetch & default Flagsmith URLs');

  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  const recordedRequests = [];

  try {
    process.env.FLAGSMITH_ENV_KEY = MOCK_ENV_KEY;
    process.env.FLAGSMITH_SERVER_KEY = MOCK_SERVER_KEY;
    process.env.FLAGSMITH_FEATURE_ID = MOCK_FEATURE_ID;
    process.env.FLAGSMITH_FEATURE_NAME = MOCK_FEATURE_NAME;
    delete process.env.FLAGSMITH_EDGE_API_URL;
    delete process.env.FLAGSMITH_ADMIN_API_URL;

    let remoteEnabled = true;
    let edgeStale = false;
    let futureMissing = false;

    globalThis.fetch = async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const headers = init.headers ?? {};
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      recordedRequests.push({ url: String(url), method, headers, body });

      if (method === 'GET' && String(url).includes('/featurestates/?feature_name=')) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 556, enabled: true, identity: 42, feature_segment: null },
              { id: 555, enabled: remoteEnabled, identity: null, feature_segment: null },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'GET') {
        return new Response(
          JSON.stringify([
            {
              id: Number(MOCK_FEATURE_ID),
              enabled: edgeStale ? !remoteEnabled : remoteEnabled,
              feature: { id: 1, name: MOCK_FEATURE_NAME },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'PATCH' && String(url).includes('/__future__/')) {
        if (futureMissing) {
          return new Response(JSON.stringify({ detail: 'Not found.' }), { status: 404 });
        }
        remoteEnabled = Boolean(body?.environment_default?.enabled);
        return new Response(
          JSON.stringify({ environment_default: { enabled: remoteEnabled }, segment_overrides: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'PATCH') {
        remoteEnabled = Boolean(body?.enabled);
        return new Response(
          JSON.stringify({ id: Number(MOCK_FEATURE_ID), enabled: remoteEnabled }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Method not allowed', { status: 405 });
    };

    const moduleUrl = pathToFileURL(path.join(projectRoot, 'src', 'lib', 'flagsmith.ts')).href;
    const { getFeatureState, updateFeatureState } = await import(moduleUrl);

    const state = await getFeatureState();
    assert.equal(state.enabled, true);
    assert.equal(state.featureName, MOCK_FEATURE_NAME);
    assert.equal(typeof state.latencyMs, 'number');
    assert.ok(state.latencyMs >= 0);

    assert.equal(recordedRequests[0].url, 'https://edge.api.flagsmith.com/api/v1/flags/');
    assert.equal(recordedRequests[0].method, 'GET');
    assert.equal(recordedRequests[0].headers['X-Environment-Key'], MOCK_ENV_KEY);

    const updateDisable = await updateFeatureState(false);
    assert.equal(updateDisable.success, true);
    assert.equal(updateDisable.newState, false);
    assert.equal(typeof updateDisable.durationMs, 'number');
    assert.ok(updateDisable.durationMs >= 0);

    // Feature ID 1 comes from the Edge API read above; the __future__ endpoint works with Feature Versioning v2.
    assert.equal(
      recordedRequests[1].url,
      `https://api.flagsmith.com/api/__future__/environments/${MOCK_ENV_KEY}/features/1/`,
    );
    assert.equal(recordedRequests[1].method, 'PATCH');
    assert.equal(recordedRequests[1].headers['Authorization'], `Api-Key ${MOCK_SERVER_KEY}`);
    assert.equal(recordedRequests[1].headers['Content-Type'], 'application/json');
    assert.deepEqual(recordedRequests[1].body, { environment_default: { enabled: false } });

    const stateAfterDisable = await getFeatureState();
    assert.equal(stateAfterDisable.enabled, false);

    // Edge CDN lag: a stale read right after our own write must not flip the path back.
    await updateFeatureState(true);
    edgeStale = true;
    assert.equal((await getFeatureState()).enabled, true, 'write-through should mask stale Edge read');
    edgeStale = false;

    // Flagsmith without the __future__ endpoints: fall back to the classic feature-state PATCH.
    // Without FLAGSMITH_FEATURE_ID, the environment-level feature state ID is looked up by name.
    delete process.env.FLAGSMITH_FEATURE_ID;
    futureMissing = true;
    recordedRequests.length = 0;
    const fallbackWrite = await updateFeatureState(false);
    assert.equal(fallbackWrite.newState, false);
    assert.match(recordedRequests[0].url, /\/api\/__future__\/environments\//);
    assert.equal(
      recordedRequests[1].url,
      `https://api.flagsmith.com/api/v1/environments/${MOCK_ENV_KEY}/featurestates/?feature_name=${MOCK_FEATURE_NAME}`,
    );
    assert.equal(recordedRequests[1].headers['Authorization'], `Api-Key ${MOCK_SERVER_KEY}`);
    assert.equal(
      recordedRequests[2].url,
      `https://api.flagsmith.com/api/v1/environments/${MOCK_ENV_KEY}/featurestates/555/`,
    );
    assert.deepEqual(recordedRequests[2].body, { enabled: false });
    assert.equal(remoteEnabled, false);

    console.log('  PASS: Default Flagsmith Edge & Management URLs, headers, payloads, and timing verified.');
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  }
}

/**
 * Starts a local mock Flagsmith server simulating both Edge API and Management API.
 */
function startMockFlagsmithServer() {
  let flagEnabled = true;
  const patchHistory = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    // Edge API: GET /api/v1/flags/
    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/flags/') {
      if (req.headers['x-environment-key'] !== MOCK_ENV_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Invalid X-Environment-Key' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: Number(MOCK_FEATURE_ID),
            enabled: flagEnabled,
            feature_state_value: null,
            feature: {
              id: 1,
              name: MOCK_FEATURE_NAME,
              type: 'STANDARD',
            },
          },
        ]),
      );
      return;
    }

    // Management API (works with Feature Versioning v2): PATCH /api/__future__/environments/:envKey/features/:featureId/
    if (req.method === 'PATCH' && reqUrl.pathname === `/api/__future__/environments/${MOCK_ENV_KEY}/features/1/`) {
      if (req.headers['authorization'] !== `Api-Key ${MOCK_SERVER_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Invalid Authorization Api-Key' }));
        return;
      }
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(rawBody || '{}');
        flagEnabled = Boolean(parsed.environment_default?.enabled);
        patchHistory.push({ enabled: flagEnabled });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ environment_default: { enabled: flagEnabled }, segment_overrides: [] }));
      });
      return;
    }

    // Management API: PATCH /api/v1/environments/:envKey/featurestates/:featureId/
    const expectedPatchPath = `/api/v1/environments/${MOCK_ENV_KEY}/featurestates/${MOCK_FEATURE_ID}/`;
    if (req.method === 'PATCH' && reqUrl.pathname === expectedPatchPath) {
      if (req.headers['authorization'] !== `Api-Key ${MOCK_SERVER_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Invalid Authorization Api-Key' }));
        return;
      }

      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(rawBody || '{}');
        flagEnabled = Boolean(parsed.enabled);
        patchHistory.push({ enabled: flagEnabled });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: Number(MOCK_FEATURE_ID),
            enabled: flagEnabled,
          }),
        );
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: `Not found: ${req.method} ${reqUrl.pathname}` }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        server,
        port,
        getState: () => flagEnabled,
        patchHistory,
      });
    });
  });
}

async function waitForServerReady(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Astro server at ${baseUrl}`);
}

function stopChildProcess(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }

    child.once('exit', () => resolve());

    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
      killer.once('exit', () => resolve());
    } else {
      child.kill('SIGTERM');
    }
  });
}

/**
 * Part 2: End-to-end HTTP verification against running Astro dev server.
 */
async function verifyEndpointsEndToEnd() {
  logStep('Starting mock Flagsmith server and Astro dev server for end-to-end API tests');

  const mock = await startMockFlagsmithServer();
  const astroPort = 4329;
  const baseUrl = `http://127.0.0.1:${astroPort}`;
  const OWNER_KEY = 'owner-secret-123';
  const ownerFetch = (url, init = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'x-toggleshield-owner': OWNER_KEY } });

  const astroBin = path.join(projectRoot, 'node_modules', 'astro', 'astro.js');
  const child = spawn(process.execPath, [astroBin, 'dev', '--host', '127.0.0.1', '--port', String(astroPort)], {
    cwd: projectRoot,
    env: {
      ...process.env,
      FLAGSMITH_ENV_KEY: MOCK_ENV_KEY,
      FLAGSMITH_SERVER_KEY: MOCK_SERVER_KEY,
      FLAGSMITH_FEATURE_ID: MOCK_FEATURE_ID,
      FLAGSMITH_FEATURE_NAME: MOCK_FEATURE_NAME,
      FLAGSMITH_EDGE_API_URL: `http://127.0.0.1:${mock.port}/api/v1/flags/`,
      FLAGSMITH_ADMIN_API_URL: `http://127.0.0.1:${mock.port}/api/v1`,
      TOGGLESHIELD_OWNER_KEY: OWNER_KEY,
      ASTRO_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  child.stdout.on('data', (d) => {
    serverLogs += d.toString();
  });
  child.stderr.on('data', (d) => {
    serverLogs += d.toString();
  });

  try {
    await waitForServerReady(baseUrl);

    // 1. GET /api/status (initial enabled = true)
    logStep('1. GET /api/status (initial v2_checkout enabled)');
    const statusInitialRes = await ownerFetch(`${baseUrl}/api/status`);
    assert.equal(statusInitialRes.status, 200);
    const statusInitial = await statusInitialRes.json();
    assert.equal(statusInitial.enabled, true);
    assert.equal(statusInitial.activePath, 'v2_smart_checkout');
    assert.equal(statusInitial.feature, MOCK_FEATURE_NAME);
    assert.equal(typeof statusInitial.latencyMs, 'number');
    console.log('  PASS:', statusInitial);

    // 2. Healthy v2 checkout
    logStep('2. GET & POST /api/checkout (v2 healthy)');
    const checkoutHealthyGet = await ownerFetch(`${baseUrl}/api/checkout`);
    assert.equal(checkoutHealthyGet.status, 200);
    const healthyGet = await checkoutHealthyGet.json();
    assert.equal(healthyGet.success, true);
    assert.equal(healthyGet.message, 'Order placed on the new checkout (v2)');
    assert.equal(healthyGet.path, 'v2_smart_checkout');
    assert.equal(healthyGet.breaker.failures, 0);
    assert.equal(healthyGet.breaker.tripped, false);

    const checkoutHealthyPost = await ownerFetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ simulate_outage: false }),
    });
    assert.equal(checkoutHealthyPost.status, 200);
    assert.equal((await checkoutHealthyPost.json()).path, 'v2_smart_checkout');
    console.log('  PASS: Healthy v2 checkout returned HTTP 200 for GET and POST.');

    // 3. A v2 success in the middle resets the count
    logStep('3. A v2 success resets the consecutive failure count');
    for (let i = 0; i < 3; i++) {
      const res = await ownerFetch(`${baseUrl}/api/checkout?simulate_outage=true`);
      assert.equal(res.status, 500);
      assert.equal((await res.json()).breaker.failures, i + 1);
    }
    const reset = await (await ownerFetch(`${baseUrl}/api/checkout`)).json();
    assert.equal(reset.breaker.failures, 0);
    assert.equal(mock.getState(), true);
    assert.deepEqual(mock.patchHistory, []);
    console.log('  PASS: 3 failures then a success left the flag on and the count at 0.');

    // 3b. Without the owner key: own sandbox per tab, the real flag is never touched
    logStep('3b. Requests without the owner key get a private sandbox and cannot touch the real flag');
    const A = { 'x-demo-session': 'aaaaaaaa-1111' };
    const B = { 'x-demo-session': 'bbbbbbbb-2222' };
    const aStatus0 = await (await fetch(`${baseUrl}/api/status`, { headers: A })).json();
    assert.equal(aStatus0.mode, 'sandbox');
    assert.equal(aStatus0.liveAvailable, true);
    const wrongKey = await (await fetch(`${baseUrl}/api/status`, { headers: { ...A, 'x-toggleshield-owner': 'nope' } })).json();
    assert.equal(wrongKey.mode, 'sandbox');
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${baseUrl}/api/checkout?simulate_outage=true`, { headers: A });
      assert.equal(res.status, 500);
    }
    const aTripped = await (await fetch(`${baseUrl}/api/status`, { headers: A })).json();
    assert.equal(aTripped.enabled, false);
    assert.equal(aTripped.breaker.tripped, true);
    const bStatus = await (await fetch(`${baseUrl}/api/status`, { headers: B })).json();
    assert.equal(bStatus.enabled, true);
    assert.equal(bStatus.breaker.failures, 0);
    await fetch(`${baseUrl}/api/killswitch`, { method: 'POST', headers: B });
    await fetch(`${baseUrl}/api/restore`, { method: 'POST', headers: A });
    assert.equal(mock.getState(), true);
    assert.deepEqual(mock.patchHistory, []);
    const live = await (await ownerFetch(`${baseUrl}/api/status`)).json();
    assert.equal(live.mode, 'live');
    assert.equal(live.breaker.failures, 0);
    console.log('  PASS: Sandbox tabs tripped and restored on their own; zero PATCHes reached Flagsmith.');

    // 4. Five failures in a row: the server switches the flag off on its own
    logStep('4. 5 failing checkouts in a row trip the breaker server-side (no killswitch call)');
    let last;
    for (let i = 0; i < 5; i++) {
      const res =
        i % 2 === 0
          ? await ownerFetch(`${baseUrl}/api/checkout?simulate_outage=true`)
          : await ownerFetch(`${baseUrl}/api/checkout`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ simulate_outage: true }),
            });
      assert.equal(res.status, 500);
      last = await res.json();
      assert.equal(last.error, 'Payment provider timed out on the new checkout (v2)');
      assert.equal(last.path, 'v2_smart_checkout');
      assert.equal(last.breaker.tripped, i === 4);
    }
    assert.equal(typeof last.breaker.mitigationMs, 'number');
    assert.equal(last.breaker.events[0].kind, 'tripped');
    assert.equal(mock.getState(), false);
    assert.deepEqual(mock.patchHistory, [{ enabled: false }]);
    console.log('  PASS: 5th failure sent one PATCH enabled:false to Flagsmith.', last.breaker.events[0]);

    // 5. Customers fall back to v1, even while the outage continues
    logStep('5. Verify v1 fallback after the breaker trips');
    const statusFallback = await (await ownerFetch(`${baseUrl}/api/status`)).json();
    assert.equal(statusFallback.enabled, false);
    assert.equal(statusFallback.activePath, 'v1_legacy_checkout');
    assert.equal(statusFallback.breaker.tripped, true);

    const checkoutFallbackRes = await ownerFetch(`${baseUrl}/api/checkout?simulate_outage=true`);
    assert.equal(checkoutFallbackRes.status, 200);
    const fallback = await checkoutFallbackRes.json();
    assert.equal(fallback.message, 'Order placed on the old checkout (v1)');
    assert.equal(fallback.path, 'v1_legacy_checkout');
    assert.equal(fallback.fallback, true);
    assert.equal(fallback.breaker.tripped, true);
    assert.deepEqual(mock.patchHistory, [{ enabled: false }]);
    console.log('  PASS: v1 returned HTTP 200 with simulate_outage=true; no extra PATCH sent.');

    // 6. Human approval switches it back on
    logStep('6. POST /api/restore (a person approves)');
    const restoreRes = await ownerFetch(`${baseUrl}/api/restore`, { method: 'POST' });
    assert.equal(restoreRes.status, 200);
    const restoreData = await restoreRes.json();
    assert.equal(restoreData.success, true);
    assert.equal(restoreData.action, 'ROLLOUT_RESTORED_BY_OPERATOR');
    assert.equal(restoreData.feature, MOCK_FEATURE_NAME);
    assert.equal(restoreData.newState, true);
    assert.equal(restoreData.breaker.tripped, false);
    assert.equal(restoreData.breaker.failures, 0);
    assert.equal(mock.getState(), true);
    console.log('  PASS:', { action: restoreData.action, newState: restoreData.newState });

    // 7. v2 is back; the manual kill switch still works
    logStep('7. Confirm v2 restored, then check the manual kill switch');
    const statusRestored = await (await ownerFetch(`${baseUrl}/api/status`)).json();
    assert.equal(statusRestored.enabled, true);
    assert.equal(statusRestored.activePath, 'v2_smart_checkout');
    const checkoutRestored = await (await ownerFetch(`${baseUrl}/api/checkout`)).json();
    assert.equal(checkoutRestored.path, 'v2_smart_checkout');

    const killRes = await ownerFetch(`${baseUrl}/api/killswitch`, { method: 'POST' });
    assert.equal(killRes.status, 200);
    const killData = await killRes.json();
    assert.equal(killData.action, 'KILL_SWITCH_ENGAGED');
    assert.equal(killData.newState, false);
    assert.equal(killData.breaker.tripped, true);
    assert.equal(mock.getState(), false);
    await ownerFetch(`${baseUrl}/api/restore`, { method: 'POST' });

    assert.deepEqual(mock.patchHistory, [{ enabled: false }, { enabled: true }, { enabled: false }, { enabled: true }]);
    console.log('  PASS: Full circuit-breaker incident lifecycle verified end-to-end!');
  } catch (error) {
    console.error('\n--- Astro Server Logs ---\n' + serverLogs);
    throw error;
  } finally {
    await stopChildProcess(child);
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

await verifyFlagsmithClientUnit();
await verifyEndpointsEndToEnd();
console.log('\nALL PHASE 1 CHECKS PASSED.');
