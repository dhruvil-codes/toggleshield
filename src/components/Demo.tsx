import { useCallback, useEffect, useRef, useState } from 'react';

type Path = 'v2_smart_checkout' | 'v1_legacy_checkout';
type Mode = 'live' | 'sandbox';

interface Breaker {
  threshold: number;
  failures: number;
  tripped: boolean;
  trippedAt: string | null;
  mitigationMs: number | null;
}

interface Order {
  id: number;
  ok: boolean;
  path: Path;
  at: number;
}

interface ApiBody {
  enabled?: boolean;
  feature?: string;
  mode?: Mode;
  liveAvailable?: boolean;
  path?: Path;
  error?: string;
  breaker?: Breaker;
  owner?: 'accepted' | 'rejected' | 'none';
}

const CALM_MS = 1600;
const BROKEN_MS = 650;
const FLAGSMITH_APP = 'https://app.flagsmith.com/';

function clock(t: number) {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// One id per tab: in sandbox mode the server gives each tab its own flag and failure count.
function sessionId(): string {
  try {
    let id = sessionStorage.getItem('toggleshield-session');
    if (!id) {
      id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem('toggleshield-session', id);
    }
    return id;
  } catch {
    return '';
  }
}

// The owner opens the page once as /app?owner=KEY (or enters it on the flag card). The key is kept
// in localStorage so new tabs keep it, and leaves the URL so it does not end up in screenshots or the video.
const OWNER_STORE = 'toggleshield-owner';
function ownerKey(): string {
  try {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get('owner')?.trim();
    if (fromUrl) {
      localStorage.setItem(OWNER_STORE, fromUrl);
      url.searchParams.delete('owner');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return localStorage.getItem(OWNER_STORE) ?? sessionStorage.getItem(OWNER_STORE) ?? '';
  } catch {
    return '';
  }
}

async function call(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const id = sessionId();
  if (id) headers.set('x-demo-session', id);
  const owner = ownerKey();
  if (owner) headers.set('x-toggleshield-owner', owner);
  const res = await fetch(url, { cache: 'no-store', ...init, headers });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

function Arrow() {
  return (
    <svg className="note__arrow" width="34" height="30" viewBox="0 0 34 30" fill="none" aria-hidden="true">
      <path d="M3 5c9-2 18 2 22 16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M18.5 16.5 25 22l3.5-7.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Handwritten explainer shown on /app, pointing at the part below it (or above it with `up`). */
function Note({ children, up = false }: { children: string; up?: boolean }) {
  return (
    <p className={`note${up ? ' note--up' : ''}`}>
      <span>{children}</span>
      <Arrow />
    </p>
  );
}

export default function Demo({ notes = false }: { notes?: boolean }) {
  const [enabled, setEnabled] = useState(true);
  const [feature, setFeature] = useState('v2_checkout');
  const [mode, setMode] = useState<Mode | null>(null);
  const [liveAvailable, setLiveAvailable] = useState(false);
  const [breaker, setBreaker] = useState<Breaker>({ threshold: 5, failures: 0, tripped: false, trippedAt: null, mitigationMs: null });
  const [broken, setBroken] = useState(false);
  const [orders, setOrders] = useState<Order[]>([]);
  const [savedOnV1, setSavedOnV1] = useState(0);
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);
  const [ownerRejected, setOwnerRejected] = useState(false);

  const root = useRef<HTMLDivElement>(null);
  const brokenRef = useRef(broken);
  const nextId = useRef(1041);
  const inFlight = useRef(false);
  const pausedRef = useRef(false);
  // Bumped on restore and reset so a checkout that was already in flight cannot paint the old state back.
  const epoch = useRef(0);
  brokenRef.current = broken;
  pausedRef.current = busy;

  const apply = useCallback((body: ApiBody) => {
    if (typeof body.enabled === 'boolean') setEnabled(body.enabled);
    if (body.path) setEnabled(body.path === 'v2_smart_checkout');
    if (body.feature) setFeature(body.feature);
    if (body.mode) setMode(body.mode);
    if (typeof body.liveAvailable === 'boolean') setLiveAvailable(body.liveAvailable);
    if (body.breaker) setBreaker(body.breaker);
  }, []);

  const loadStatus = useCallback(() => {
    call('/api/status')
      .then(({ status, body }) => {
        if (status >= 400) setProblem(body.error ?? `Status check failed (HTTP ${status})`);
        setOwnerRejected(body.owner === 'rejected');
        apply(body);
      })
      .catch(() => setProblem('Could not reach the ToggleShield server.'));
  }, [apply]);

  useEffect(loadStatus, [loadStatus]);

  const enterOwnerKey = () => {
    const key = window.prompt('Owner key (TOGGLESHIELD_OWNER_KEY)')?.trim();
    if (!key) return;
    try {
      localStorage.setItem(OWNER_STORE, key);
    } catch {
      return;
    }
    epoch.current += 1;
    setOrders([]);
    loadStatus();
  };

  // Shoppers only check out while the demo is on screen, so the page does not hammer Flagsmith.
  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { threshold: 0.15 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let stop = false;
    let timer: number | undefined;

    const tick = async () => {
      if (stop) return;
      if (!inFlight.current && !pausedRef.current && document.visibilityState === 'visible') {
        inFlight.current = true;
        const startedIn = epoch.current;
        try {
          const outage = brokenRef.current;
          const { status, body } = await call('/api/checkout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ simulate_outage: outage }),
          });
          if (startedIn !== epoch.current) {
            // stale: started before a restore or reset
          } else if (!body.path) {
            setProblem(body.error ?? `Checkout failed (HTTP ${status})`);
          } else {
            setProblem(null);
            apply(body);
            const order: Order = { id: nextId.current++, ok: status < 400, path: body.path, at: Date.now() };
            setOrders((list) => [order, ...list].slice(0, 4));
            if (order.ok && order.path === 'v1_legacy_checkout' && outage) setSavedOnV1((n) => n + 1);
          }
        } catch {
          setProblem('Could not reach the ToggleShield server.');
        } finally {
          inFlight.current = false;
        }
      }
      timer = window.setTimeout(tick, brokenRef.current ? BROKEN_MS : CALM_MS);
    };

    timer = window.setTimeout(tick, 300);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [visible, apply]);

  const restore = async (fix: boolean) => {
    setBusy(true);
    epoch.current += 1;
    try {
      if (fix) {
        setBroken(false);
        brokenRef.current = false;
      }
      // A JSON body keeps Astro's cross-site form check from rejecting the POST (HTTP 403 on Vercel).
      const { status, body } = await call('/api/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      epoch.current += 1;
      if (status >= 400) {
        setProblem(body.error ?? `Could not switch ${feature} back on (HTTP ${status})`);
        return;
      }
      apply(body);
      setEnabled(true);
      setSavedOnV1(0);
      setRestoredAt(Date.now());
    } catch {
      setProblem('Could not reach the ToggleShield server.');
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    epoch.current += 1;
    brokenRef.current = false;
    setBroken(false);
    setOrders([]);
    setRestoredAt(null);
    if (!enabled || breaker.tripped) await restore(false);
    setRestoredAt(null);
  };

  const tripped = breaker.tripped || !enabled;
  const failing = broken && !tripped;
  const phase: 'healthy' | 'failing' | 'tripped' = tripped ? 'tripped' : failing ? 'failing' : 'healthy';
  const last = orders[0];
  const v2 = enabled;
  const showError = v2 && last && !last.ok;
  const total = 31.32;

  const statusText =
    phase === 'healthy'
      ? 'All good. Customers are on the new checkout.'
      : phase === 'failing'
        ? `The new checkout is failing (${breaker.failures} of ${breaker.threshold} in a row).`
        : 'The agent switched the new checkout off. It needs you to switch it back on.';

  type Step = { state: 'done' | 'active' | 'wait'; label: string; detail: string };
  const steps: Step[] = [
    {
      state: 'done',
      label: 'Watch every checkout',
      detail: orders.length ? `Last order ${last?.ok ? 'went through' : 'failed'} on ${last?.path === 'v1_legacy_checkout' ? 'v1' : 'v2'}` : 'Waiting for the first shopper',
    },
    {
      state: tripped ? 'done' : breaker.failures > 0 ? 'active' : 'wait',
      label: `Spot ${breaker.threshold} failures in a row`,
      detail: tripped ? `${breaker.threshold} of ${breaker.threshold} failed` : `${breaker.failures} of ${breaker.threshold} so far`,
    },
    {
      state: tripped ? 'done' : 'wait',
      label: `Switch ${feature} off in Flagsmith`,
      detail: tripped
        ? breaker.mitigationMs !== null
          ? `Done in ${Math.round(breaker.mitigationMs)} ms. Nobody was paged.`
          : 'Done'
        : 'Not needed yet',
    },
    {
      state: tripped && savedOnV1 > 0 ? 'done' : tripped ? 'active' : 'wait',
      label: 'Move customers to the old checkout',
      detail: tripped ? `${savedOnV1} order${savedOnV1 === 1 ? '' : 's'} saved on v1` : 'Not needed yet',
    },
    {
      state: tripped ? 'active' : 'wait',
      label: 'Ask a person before switching back on',
      detail: tripped ? 'Waiting for you' : 'The agent never does this alone',
    },
  ];

  return (
    <div className="demo" data-phase={phase} ref={root}>
      <div className="demo__top">
        <p className="demo__status" role="status" aria-live="polite">
          <span className="dot" aria-hidden="true" />
          {statusText}
        </p>
        <div className="demo__actions">
          {phase === 'healthy' && (
            <button className="btn btn--primary" type="button" onClick={() => setBroken(true)} disabled={busy}>
              Break the new checkout
            </button>
          )}
          {phase === 'failing' && (
            <>
              <button className="btn btn--primary" type="button" disabled>
                <span className="spin" aria-hidden="true" /> Agent is watching
              </button>
              <button className="btn btn--ghost" type="button" onClick={() => setBroken(false)}>
                Undo
              </button>
            </>
          )}
          {phase === 'tripped' && (
            <button className="btn btn--primary" type="button" onClick={() => restore(true)} disabled={busy}>
              {busy ? 'Switching on...' : 'I fixed it, switch v2 back on'}
            </button>
          )}
          <button className="btn btn--ghost" type="button" onClick={reset} disabled={busy || (phase === 'healthy' && !orders.length)}>
            Reset
          </button>
        </div>
      </div>

      {notes && (
        <div className="demo__note">
          <Note up>
            {phase === 'healthy'
              ? '1. Click this to make the new checkout fail'
              : phase === 'failing'
                ? 'Nothing to click. The agent is counting failures'
                : '4. The agent never switches it back on. You do'}
          </Note>
        </div>
      )}

      {ownerRejected && (
        <p className="demo__problem">
          That owner key was not accepted, so this tab uses a private copy of the flag. Copy TOGGLESHIELD_OWNER_KEY exactly and open /app?owner=... again.
        </p>
      )}
      {problem && <p className="demo__problem">{problem}</p>}

      <div className="demo__body">
        <section className="pane" aria-label="What customers see">
          <p className="pane__label">What customers see</p>
          {notes && <Note>2. A pretend shop. A shopper pays every 1.6 seconds</Note>}
          <div className="browser">
            <div className="browser__bar">
              <span className="browser__dots" aria-hidden="true"><i /><i /><i /></span>
              <span className="browser__url">shop.example/checkout</span>
              <span className={`ver ${v2 ? 'ver--v2' : 'ver--v1'}`}>{v2 ? 'New checkout · v2' : 'Old checkout · v1'}</span>
            </div>
            {v2 ? (
              <div className="shop shop--v2" key="v2">
                <div className="shop__item">
                  <span className="shop__thumb" aria-hidden="true" />
                  <span>
                    <b>Trail runner, size 42</b>
                    <small>Free delivery tomorrow</small>
                  </span>
                  <b>${total}</b>
                </div>
                <div className="shop__express"><span>Apple Pay</span><span>Google Pay</span></div>
                <div className="shop__field">Card ending 4242</div>
                <div className="shop__pay">Pay ${total}</div>
                {showError && <p className="shop__error">Payment failed. Please try again.</p>}
              </div>
            ) : (
              <div className="shop shop--v1" key="v1">
                <table>
                  <tbody>
                    <tr><td>Trail runner, size 42</td><td>${total}</td></tr>
                    <tr><td>Delivery</td><td>Free</td></tr>
                  </tbody>
                </table>
                <div className="shop__row"><span className="shop__input">Name on card</span><span className="shop__input">Card number</span></div>
                <div className="shop__place">Place order</div>
                {last?.ok && <p className="shop__ok">Order #{last.id} placed.</p>}
              </div>
            )}
          </div>
          <ol className="orders" aria-label="Latest orders">
            {orders.length === 0 && <li className="orders__empty">Shoppers start checking out in a moment...</li>}
            {orders.map((o) => (
              <li key={o.id} className={o.ok ? 'is-ok' : 'is-bad'}>
                <span className="orders__mark" aria-hidden="true">{o.ok ? '✓' : '✕'}</span>
                <span>Order #{o.id}</span>
                <span className="orders__what">{o.ok ? 'paid' : 'payment failed'} on {o.path === 'v1_legacy_checkout' ? 'v1' : 'v2'}</span>
                <time>{clock(o.at)}</time>
              </li>
            ))}
          </ol>
        </section>

        <section className="pane" aria-label="In Flagsmith">
          <p className="pane__label">In Flagsmith</p>
          {notes && (
            <Note>{mode === 'live' ? '3. The real switch in Flagsmith. The agent flips it' : '3. Your own copy of the Flagsmith switch'}</Note>
          )}
          <div className="flag">
            <div className="flag__head">
              <span className="flag__env">{mode === 'sandbox' ? 'Demo copy' : mode === 'live' ? 'Real flag' : 'Flag'}</span>
              <span className={`tag ${mode === 'live' ? 'tag--live' : ''}`}>{mode === 'live' ? 'Live Flagsmith' : mode === 'sandbox' ? 'Sandbox' : '...'}</span>
            </div>
            <div className="flag__row">
              <span>
                <code>{feature}</code>
                <small>Serves the new checkout when on</small>
              </span>
              <span className={`switch ${enabled ? 'is-on' : ''}`} role="img" aria-label={enabled ? 'On' : 'Off'}>
                <i />
              </span>
            </div>
            <p className="flag__note">
              {enabled ? 'On' : 'Off'}
              {tripped && breaker.trippedAt ? `, switched off by ToggleShield at ${clock(Date.parse(breaker.trippedAt))}` : ''}
              {!tripped && restoredAt ? `, switched back on by you at ${clock(restoredAt)}` : ''}
            </p>
            {mode === 'live' && (
              <a className="link" href={FLAGSMITH_APP} target="_blank" rel="noreferrer">
                Open the Flagsmith dashboard
              </a>
            )}
            {mode === 'sandbox' && liveAvailable && (
              <button className="link flag__owner" type="button" onClick={enterOwnerKey}>
                Owner? Enter your key to switch the real flag
              </button>
            )}
            {mode === 'sandbox' && !notes && (
              <p className="flag__hint">
                {liveAvailable
                  ? 'This is your own copy of the flag, so you can break things freely. The real Flagsmith flag is only switched by the project owner.'
                  : 'Simulated flag. Add Flagsmith keys to the server to switch a real one.'}
              </p>
            )}
          </div>

          {notes && <Note>5 failures in a row and the agent acts</Note>}
          <div className="meter" aria-label={`${breaker.failures} of ${breaker.threshold} failures in a row`}>
            <span className="meter__label">Failed in a row <small>(off at {breaker.threshold})</small></span>
            <span className="meter__dots">
              {Array.from({ length: breaker.threshold }, (_, i) => (
                <i key={i} className={i < (tripped ? breaker.threshold : breaker.failures) ? 'is-hit' : ''} />
              ))}
            </span>
            <span className="meter__n">
              {tripped ? breaker.threshold : breaker.failures}/{breaker.threshold}
            </span>
          </div>
          {notes && <Note>What the agent did, step by step</Note>}
          <div className="session">
            <div className="session__head">
              <span className="browser__dots" aria-hidden="true"><i /><i /><i /></span>
              <span>Agent log</span>
            </div>
            <ol className="session__steps">
              {steps.map((s) => (
                <li key={s.label} className={`step step--${s.state}`}>
                  <span className="step__icon" aria-hidden="true">{s.state === 'done' ? '✓' : s.state === 'active' ? '' : ''}</span>
                  <span className="step__label">{s.label}</span>
                  <span className="step__detail">{s.detail}</span>
                </li>
              ))}
            </ol>
          </div>
        </section>
      </div>

    </div>
  );
}
