# 🛡️ ToggleShield

> **Autonomous incident containment and circuit breaker for Flagsmith feature flags**

When a new feature breaks in production, ToggleShield switches its Flagsmith flag off so customers get the old version that still works. Switching it back on always waits for a person.

- **Live site:** https://toggleshield.vercel.app
- **Full-screen demo:** https://toggleshield.vercel.app/app
- **Agent Skill:** [`skills/put-out-the-fire/SKILL.md`](skills/put-out-the-fire/SKILL.md)

Built for [Flagsmith Toggle Wars 2026](https://www.wemakedevs.org/hackathons/flagsmith). One project, entered in two tracks:

| Track | What is judged | Where it lives |
| :--- | :--- | :--- |
| 🏆 **Track 02: AI Agents and Feature Flags** | A server-side agent that watches checkouts and switches a Flagsmith flag off on its own | `src/` (Astro web app and API) |
| 🏆 **Track 04: Flagsmith Agent Skills** | An Agent Skill that walks a coding agent through a full incident with the Flagsmith CLI | `skills/put-out-the-fire/` |

## Contents

1. [How it works](#how-it-works)
2. [Quick start](#quick-start-sandbox-no-keys)
3. [Live mode with real Flagsmith](#live-mode-with-real-flagsmith)
4. [Track 02: the web app](#track-02-the-web-app)
5. [Track 04: the put-out-the-fire Agent Skill](#track-04-the-put-out-the-fire-agent-skill)
6. [How Flagsmith is used](#how-flagsmith-is-used)
7. [API](#api)
8. [Deploying to Vercel](#deploying-to-vercel)
9. [Project structure](#project-structure)
10. [Checks](#checks)
11. [Limits](#limits)

## How it works

A shop ships a new checkout (v2) behind the Flagsmith flag `v2_checkout`. The old checkout (v1) still works.

1. **It watches.** Every checkout reads `v2_checkout` from the Flagsmith Edge API. On means v2 (`v2_smart_checkout`), off means v1 (`v1_legacy_checkout`). The server counts failed v2 checkouts in a row, and any v2 success resets the count.
2. **It switches the flag off.** On the 5th failure in a row, the server sends one request to the Flagsmith Management API that switches the flag off. The next customer gets v1. Nobody has to be paged.
3. **It asks you.** The agent never switches the flag back on. A person fixes the problem and clicks **I fixed it, switch v2 back on**, which calls `POST /api/restore`.

The breaker runs on the server, inside `POST /api/checkout`. It works for any traffic, including `curl`, with no browser open.

## Quick start (sandbox, no keys)

You need Node.js 20 or newer.

```bash
npm install
cp .env.example .env   # leave the placeholders as they are for sandbox mode
npm run dev
```

Open http://localhost:4321/app. The page shows a **Sandbox** tag: the flag lives inside the app instead of Flagsmith, and everything else behaves the same.

1. Shoppers check out on their own, and each order shows up under the store.
2. Click **Break the new checkout**. Orders start failing on v2 and the "Failed in a row" counter fills up.
3. At 5 of 5, the store switches to the old checkout, the `v2_checkout` switch turns off, and the agent log shows how long the switch took.
4. Orders go through again on v1.
5. Click **I fixed it, switch v2 back on**. The new checkout comes back.

## Live mode with real Flagsmith

1. Create a free account at [app.flagsmith.com](https://app.flagsmith.com/).
2. In your project, create a feature named `v2_checkout`. Leave it as a plain on/off flag and switch it on in the environment you will use.
3. Put two keys in `.env`:
   - `FLAGSMITH_ENV_KEY`: the environment's **client-side SDK key** (Environment settings > SDK keys). It reads the flag.
   - `FLAGSMITH_SERVER_KEY`: an **Organisation API key** (Organisation settings > API keys). It switches the flag. SDK keys cannot do this.
4. Set `TOGGLESHIELD_OWNER_KEY` to a long random string (see [Who can switch the real flag](#who-can-switch-the-real-flag)).
5. Run `npm run dev` and open `/app?owner=<your owner key>`. The page shows a **Live Flagsmith** tag and a link to your Flagsmith dashboard.

Now when the breaker trips, refresh the Flagsmith dashboard: `v2_checkout` is off there too.

### Environment variables

| Variable | Required | What it does |
| :--- | :--- | :--- |
| `FLAGSMITH_ENV_KEY` | Live mode | Client-side SDK key. Reads the flag from the Edge API. |
| `FLAGSMITH_SERVER_KEY` | Live mode | Organisation API key. Switches the flag through the Management API. |
| `FLAGSMITH_FEATURE_NAME` | No | Flag to read and switch. Default `v2_checkout`. |
| `TOGGLESHIELD_OWNER_KEY` | Recommended | Only requests carrying this key may touch the real flag. |
| `FLAGSMITH_DEMO_MODE` | No | `true` forces sandbox mode even when keys are set. |
| `FLAGSMITH_FEATURE_ID` | No | Only for Flagsmith servers without the `__future__` update endpoint. Looked up by name when empty. |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | On Vercel | Shared store for the failure count. `KV_REST_API_URL` / `KV_REST_API_TOKEN` work too. |

### Who can switch the real flag

Only the owner. Open the demo once as `/app?owner=<key>`. The page keeps the key for that browser tab and removes it from the address bar. Scripts send it as the `x-toggleshield-owner` header.

Everyone else, judges included, gets a private sandbox copy of the flag that behaves the same way. They can try the full demo without touching your Flagsmith project. If `TOGGLESHIELD_OWNER_KEY` is not set, local runs may switch the real flag and a Vercel deployment may not.

### Sandbox mode

Sandbox mode is used when the keys are placeholders, when `FLAGSMITH_DEMO_MODE=true`, or for any visitor who is not the owner. The flag lives in the app's store and the demo shows a **Sandbox** tag. Each browser tab gets its own flag and failure count (sent as the `x-demo-session` header). Requests without that header share one sandbox flag.

## Track 02: the web app

The agent is the circuit breaker in `src/lib/breaker.ts`. It is not a chat bot: it watches real traffic, decides on its own when to act, and acts through Flagsmith.

- **Fast containment.** The 5th consecutive v2 failure trips the breaker and switches `v2_checkout` off with one Management API call. The agent log records how long the Flagsmith call took.
- **No downtime.** The next checkout reads the flag as off and runs `v1_legacy_checkout`, so customers keep paying.
- **One switch, not five.** A lock makes sure only one Flagsmith call is sent, even when failures arrive at the same time.
- **Human-in-the-loop restore.** The agent can only switch the flag off. Switching it back on needs a person to click the restore button.
- **Safe to share.** The owner key and sandbox copies mean a public demo can never switch your real flag.

The payment failure is simulated; the flag switch is a real Flagsmith Management API call.

### Demo video script

1. Open `/app?owner=<TOGGLESHIELD_OWNER_KEY>` next to the Flagsmith Features page. The tag says **Live Flagsmith**. Handwritten notes explain each part (**Hide notes** removes them).
2. Click **Break the new checkout** and let the counter reach 5 of 5.
3. Show the store switching to the old checkout, the agent log with the Flagsmith call time, and the flag off in the Flagsmith dashboard.
4. Click **I fixed it, switch v2 back on** and show the flag on again in Flagsmith.
5. Show the Agent Skill (below) doing the same job from a coding agent with the Flagsmith CLI.

## Track 04: the put-out-the-fire Agent Skill

[`skills/put-out-the-fire/`](skills/put-out-the-fire/) is an [Agent Skill](https://agentskills.io): a `SKILL.md` file with YAML frontmatter that a coding agent (Claude Code, Droid, Kiro, and others) loads when it sees an incident. It takes the agent through the whole job with the [Flagsmith CLI v2](https://github.com/Flagsmith/flagsmith-cli), not just one command.

### The workflow

| Stage | What the agent does | Command |
| :--- | :--- | :--- |
| 0. Pre-flight | Checks the CLI is installed and logged in, and pins the environment | `flagsmith auth status` |
| 1. Trace | Finds the flag that controls the failing code, and checks a fallback path exists | `git grep` |
| 2. Inspect | Reads the flag's state and override counts in one short line | `flagsmith flag get v2_checkout --jq '{feature, enabled, ...}'` |
| 3. Trip the breaker | Switches the flag off, times it, then reads it back to prove it changed | `flagsmith flag disable v2_checkout --yes` |
| 4. Verify fallback | Confirms traffic moved to the old path and checkouts return HTTP 200 | `curl /api/status`, `curl /api/checkout` |
| 5. Audit trail | Appends an incident report to `INCIDENT_LOG.md` and asks a human to restore | `cat >> INCIDENT_LOG.md` |

### Safety rules built into the skill

- The agent may only switch a flag **off**. That returns users to code that already worked.
- The agent never switches a flag back **on**. That needs a person who has fixed the cause.
- Unknown is never treated as safe. If a flag, environment or credential is missing, the agent stops and asks.
- It changes only the environment default. Segment and identity overrides are reported, not touched.
- A successful command is not proof. The agent reads the flag back after switching it.
- No secrets go into the incident log.

### Token efficiency

Every CLI read uses `--jq` to keep only the fields the agent needs, so a flag check is one short line of JSON instead of the full API response. `FLAGSMITH_NO_INPUT=true` stops the CLI from prompting or opening a browser.

### Install and use the skill

1. Install the Flagsmith CLI and log in:
   ```bash
   npm install -g @flagsmith/cli
   flagsmith login                     # or set FLAGSMITH_API_KEY to an Organisation API key
   export FLAGSMITH_ENVIRONMENT="<client-side SDK key>"
   flagsmith flag get v2_checkout --json   # should print the flag
   ```
2. Copy the skill into your agent's skills folder:
   ```bash
   cp -r skills/put-out-the-fire ~/.claude/skills/    # Claude Code
   cp -r skills/put-out-the-fire ~/.factory/skills/   # Droid
   ```
3. Start the app (`npm run dev`), open your agent in this repo, and tell it something like:
   > Checkout is throwing 500s in production. Put out the fire.

The agent finds `v2_checkout`, switches it off with the CLI, checks the fallback, writes `INCIDENT_LOG.md`, and asks you to restore the flag when the bug is fixed.

### Fire drill

`scripts/fire-drill.sh` rehearses the loop against the running app, without an agent. On Windows, run it in Git Bash.

```bash
npm run dev                                          # terminal 1
bash skills/put-out-the-fire/scripts/fire-drill.sh   # terminal 2
```

It checks the flag, switches it off through `POST /api/killswitch`, then confirms `activePath` is `v1_legacy_checkout` and a test checkout returns HTTP 200. Set `TOGGLESHIELD_OWNER_KEY` first to switch the real flag; without it, the drill uses the sandbox copy. `APP_URL` points it at another server. `jq` is optional and makes the output shorter.

Switch the flag back on afterwards with the restore button or:

```bash
curl -X POST http://localhost:4321/api/restore -H "Content-Type: application/json" -d '{}'
```

## How Flagsmith is used

Flagsmith is the switch the whole project turns on.

- **Reading the flag:** every checkout reads `v2_checkout` from the Flagsmith Edge API with the client-side SDK key.
- **Switching the flag:** the breaker, the kill switch and the restore button all call the Flagsmith Management API with the Organisation API key. They use `PATCH /api/__future__/environments/{env}/features/{id}/`, which works whether or not the environment uses Feature Versioning v2 (on by default for new projects; the older feature-state endpoint returns HTTP 400 there). The feature ID comes from the Edge API read, so there is nothing to configure. On a Flagsmith server without `__future__` endpoints, the app falls back to the older endpoint.
- **CDN delay:** the Edge API is served from a CDN and can return the old value for a few seconds after a switch. The server trusts its own last write for 20 seconds, so checkouts follow the switch right away.
- **The CLI:** the Agent Skill drives the same flag through `flagsmith flag get` and `flagsmith flag disable`.

## API

| Route | Method | What it does |
| :--- | :--- | :--- |
| `/api/status` | GET | Flag value, active checkout path, mode (`live` or `sandbox`) and breaker state |
| `/api/checkout` | POST/GET | Reads the flag and runs v2 or v1. `{"simulate_outage": true}` makes v2 fail with HTTP 500. The 5th failure in a row switches the flag off |
| `/api/killswitch` | POST | Manual off switch, for people and scripts |
| `/api/restore` | POST | The human approval: switches the flag back on and resets the breaker |

```bash
# five of these switch v2_checkout off
curl -X POST http://localhost:4321/api/checkout -H "Content-Type: application/json" -d '{"simulate_outage":true}'
curl http://localhost:4321/api/status
curl -X POST http://localhost:4321/api/restore -H "Content-Type: application/json" -d '{}'
```

Add `-H "x-toggleshield-owner: <key>"` to act on the real flag.

## Deploying to Vercel

Serverless functions do not share memory, so the failure count needs a small shared store.

1. Import the GitHub repo in Vercel (framework: Astro, everything else default).
2. In the Vercel project, open **Storage** and add **Upstash for Redis** (free plan). It sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`, which ToggleShield reads.
3. Add `FLAGSMITH_ENV_KEY`, `FLAGSMITH_SERVER_KEY`, `FLAGSMITH_FEATURE_NAME` and `TOGGLESHIELD_OWNER_KEY` as environment variables, then redeploy.
4. Open `/api/status`: it should say `"storage":"redis"` and `"liveAvailable":true`.

## Project structure

```text
src/
  components/Demo.tsx       the interactive demo (one React island)
  layouts/Layout.astro      page shell
  pages/index.astro         landing page
  pages/app.astro           full-screen demo
  pages/api/                status, checkout, killswitch, restore
  lib/breaker.ts            the circuit breaker agent
  lib/flagsmith.ts          Flagsmith Edge and Management API calls
  lib/kv.ts                 shared state (Upstash Redis or memory)
  lib/http.ts               owner and sandbox rules
skills/put-out-the-fire/
  SKILL.md                  the Agent Skill
  scripts/fire-drill.sh     rehearsal script
tests/verify-phase1.mjs     unit and end-to-end API tests
public/site.css             styles
```

Stack: Astro 5 (server output, Vercel adapter), React 19, plain CSS, and the Flagsmith Edge API, Management API and CLI.

## Checks

```bash
npm run check     # Astro + TypeScript diagnostics
npm run build     # Vercel SSR build
npm run test:api  # flagsmith.ts unit tests + end-to-end API tests against a mock Flagsmith server
```

## Limits

- Without Redis, the failure count lives in server memory, so each server instance counts on its own. That is fine for one server, not for serverless.
- A burst of failures on several instances at once can push the count past 5 before the switch lands. The lock still makes sure only one Flagsmith call is sent.
- Flagsmith plans have a monthly API request limit, and every Edge API read counts. The demo's shoppers check out every 1.6 seconds while the page is visible, and only the owner's checkouts reach Flagsmith, so close the owner tab when you are not recording.
- The Agent Skill's ToggleShield-specific checks (`/api/status`, `v1_legacy_checkout`) need adapting for other apps. The Flagsmith CLI steps work for any flag.
