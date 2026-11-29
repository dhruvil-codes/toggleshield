# 🛡️ ToggleShield

> **Autonomous Incident Containment & Circuit Breaker for Feature Flags**

When a new feature breaks, ToggleShield switches its Flagsmith flag off so customers get the old version that works. Switching it back on waits for a person.

Built for [Flagsmith Toggle Wars 2026](https://www.wemakedevs.org/hackathons/flagsmith). Entered in:
- 🏆 **Track 02: AI Agents and Feature Flags** (Interactive Web App & Circuit Breaker)
- 🏆 **Track 04: Flagsmith Agent Skills** (Official Agent Skill: [`skills/put-out-the-fire/SKILL.md`](skills/put-out-the-fire/SKILL.md))

## Features
1. **Fast Incident Containment:** Flips the Flagsmith flag to `false` when 5 consecutive errors occur, and logs how long the Flagsmith call took.
2. **Zero-Downtime Fallback:** Instant graceful degradation from `v2_smart_checkout` to `v1_legacy_checkout`.
3. **Human-in-the-Loop Restoration:** Requires human sign-off before re-enabling the feature.
4. **Agent Skill Specification:** Packaged CLI skill under `skills/put-out-the-fire/` for autonomous coding agents.

## Agent Skill (Track 04)

`skills/put-out-the-fire/` is an [Agent Skill](https://agentskills.io) that takes a coding agent through a full incident with the [Flagsmith CLI v2](https://github.com/Flagsmith/flagsmith-cli): find the flag in code, `flagsmith flag get`, `flagsmith flag disable --yes`, read the state back, check the fallback path, and append a report to `INCIDENT_LOG.md`. It only ever switches flags off; switching back on is left to a person.

```bash
cp -r skills/put-out-the-fire ~/.claude/skills/        # or your agent's skills folder
npm run dev                                             # in another terminal
bash skills/put-out-the-fire/scripts/fire-drill.sh      # rehearse the loop against the local app
```

- Live site: https://toggleshield.vercel.app
- Full-screen demo: https://toggleshield.vercel.app/app

## The story in one minute

A shop ships a new checkout (v2) behind the Flagsmith flag `v2_checkout`. The old checkout (v1) still works.

1. **It watches.** Every checkout reads `v2_checkout` from the Flagsmith Edge API. On means v2, off means v1. The server counts failed v2 checkouts in a row. Any v2 success resets the count.
2. **It switches the flag off.** On the 5th failure in a row, the server sends one `PATCH` to the Flagsmith Management API that switches the environment default off. The next customer gets v1. Nobody is paged.
3. **It asks you.** The agent never switches the flag back on. A person fixes the problem and clicks **I fixed it, switch v2 back on**, which calls `POST /api/restore`.

The breaker runs on the server, inside `POST /api/checkout`. It works for any traffic, including `curl`, with no browser open.

## Demo script (for the video)

1. Open `/app?owner=<TOGGLESHIELD_OWNER_KEY>` next to the Flagsmith Features page. The tag says **Live Flagsmith**; handwritten notes explain each part (**Hide notes** removes them). Shoppers check out on their own.
2. Click **Break the new checkout**. Orders start failing on v2, and the "Failed in a row" counter fills up.
3. At 5 of 5, the store switches to the old checkout, the `v2_checkout` switch turns off, and the agent log shows how long the Flagsmith call took. Refresh the Flagsmith dashboard: the flag is off there too.
4. Orders go through again on v1.
5. Click **I fixed it, switch v2 back on**. The flag turns on in Flagsmith and the new checkout comes back.

The payment failure is simulated; the flag switch is a real Flagsmith Management API call. Public visitors get a private sandbox copy of the flag, so they cannot switch the owner's real flag.
## Live mode (real Flagsmith)

1. Create a free account at [app.flagsmith.com](https://app.flagsmith.com/).
2. In your project, create a feature named `v2_checkout`, leave it as a plain on/off flag, and switch it on in the environment you will use.
3. Copy two keys into `.env`:
   - `FLAGSMITH_ENV_KEY`: the environment's **client-side SDK key** (Environment settings > SDK keys). It reads the flag.
   - `FLAGSMITH_SERVER_KEY`: an **Organisation API key** (Organisation settings > API keys). It switches the flag. SDK keys cannot do this.
4. Run `npm run dev`. The demo shows a **Live Flagsmith** tag and a link to the dashboard.

Switches go through Flagsmith's `PATCH /api/__future__/environments/{env}/features/{id}/` endpoint, which works whether or not the environment uses Feature Versioning v2 (on by default for new projects; the older feature-state endpoint returns HTTP 400 there). The feature ID comes from the Edge API read, so there is nothing to configure. If a Flagsmith server has no `__future__` endpoints, the server falls back to the older endpoint. `FLAGSMITH_FEATURE_ID` (optional) is only used for that fallback: it is the feature state ID, looked up by name when empty.

The Edge API is served from a CDN and can return the old value for a few seconds after a switch. The server trusts its own last write for 20 seconds so checkouts follow the switch right away.

### Who can switch the real flag

Only the owner. Set `TOGGLESHIELD_OWNER_KEY` to a long random string, then open the demo once as `/app?owner=<key>`. The page keeps the key for that tab and removes it from the address bar. Scripts send it as the `x-toggleshield-owner` header.

Everyone else, judges included, gets a private sandbox copy of the flag that behaves the same way, so they can try the demo without touching your Flagsmith project. If `TOGGLESHIELD_OWNER_KEY` is not set, local runs may switch the real flag and a Vercel deployment may not.

## Sandbox mode

Without real keys (or with `FLAGSMITH_DEMO_MODE=true`), or for any visitor who is not the owner, the flag lives in the shared store and the demo shows a **Sandbox** tag. Each browser tab gets its own flag and failure count (sent as the `x-demo-session` header). Requests without that header share one sandbox flag.

## Deploying to Vercel

Serverless functions do not share memory, so the failure count needs a small shared store:

1. Import the GitHub repo in Vercel (framework: Astro, everything else default).
2. In the Vercel project, open **Storage** and add **Upstash for Redis** (free plan). It sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`, which ToggleShield reads. `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` work too.
3. Add `FLAGSMITH_ENV_KEY`, `FLAGSMITH_SERVER_KEY`, `FLAGSMITH_FEATURE_NAME` and `TOGGLESHIELD_OWNER_KEY` as environment variables, then redeploy.
4. Check `/api/status`: it should say `"storage":"redis"` and `"liveAvailable":true`.

## API

| Route | Method | What it does |
| :--- | :--- | :--- |
| `/api/status` | GET | Flag value, mode (`live` or `sandbox`) and breaker state |
| `/api/checkout` | POST/GET | Reads the flag and runs v2 or v1. `{"simulate_outage": true}` makes v2 fail with HTTP 500. The 5th failure in a row switches the flag off |
| `/api/restore` | POST | The human approval: switches the flag back on and resets the breaker |
| `/api/killswitch` | POST | Manual off switch, for people and scripts |

```bash
# five of these switch v2_checkout off
curl -X POST http://localhost:4321/api/checkout -H "Content-Type: application/json" -d '{"simulate_outage":true}'
curl http://localhost:4321/api/status
curl -X POST http://localhost:4321/api/restore -H "Content-Type: application/json" -d '{}'
```

## Setup

```bash
npm install
cp .env.example .env   # add keys for live mode, or leave placeholders for sandbox mode
npm run dev
```

## Checks

```bash
npm run check     # Astro + TypeScript diagnostics
npm run build     # Vercel SSR build
npm run test:api  # flagsmith.ts unit tests + end-to-end API tests against a mock Flagsmith server
```

## Limits

- Without Redis configured, the failure count lives in server memory, so each server instance counts on its own. Fine for one server, not for serverless.
- A burst of failures on several instances at once can push the count past 5 before the switch lands. A lock makes sure only one Flagsmith call is sent.
- Flagsmith plans have a monthly API request limit, and every Edge API `/flags` read counts. The demo's shoppers check out every 1.6 seconds while the page is visible, and only the owner's checkouts reach Flagsmith, so close the owner tab when you are not recording.

## Stack

Astro 5 (server output, Vercel adapter), one React 19 island (`src/components/Demo.tsx`), plain CSS (`public/site.css`), Flagsmith Edge and Management REST APIs. Breaker logic is in `src/lib/breaker.ts`, Flagsmith calls in `src/lib/flagsmith.ts`, shared state in `src/lib/kv.ts`, owner and sandbox rules in `src/lib/http.ts`.
