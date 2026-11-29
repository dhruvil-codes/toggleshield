---
name: put-out-the-fire
description: Autonomous incident responder for Flagsmith. Traces a broken or error-spiking production feature to its Flagsmith feature flag, switches the flag off with one Flagsmith CLI call, verifies the stable fallback path, and writes a structured incident audit trail for human review. Use when an alert fires, error rates spike, or a user reports that a newly rolled-out, flag-gated feature is failing.
compatibility: Requires the Flagsmith CLI v2 (flagsmith), jq, git, and curl. Writes need FLAGSMITH_API_KEY (an Organisation API key) or a prior `flagsmith login`.
---

# Put Out The Fire: Flagsmith Autonomous Emergency Kill-Switch

When an incident alert fires or error rates spike on a newly rolled-out feature, this skill guides a coding agent through a fast, token-efficient, 5-stage containment workflow using the Flagsmith CLI and git.

## Safety contract

- The agent may only switch a flag **off**. Switching off returns users to code that already worked, so it is the safe direction.
- The agent never switches the flag back **on**. Restoring needs a human to confirm the root cause is fixed.
- If any check returns unknown, missing, or unexpected data, stop and ask the user. Unknown is never treated as safe.
- Target only the environment default state. Do not touch segment or identity overrides; report them instead.

## Workflow Overview
1. **Trace:** Map the failing endpoint or error symptom to its controlling feature flag in the codebase.
2. **Inspect:** Check the flag's current state in the affected environment with `flagsmith flag get`.
3. **Trip the Breaker:** Switch the flag off with `flagsmith flag disable` and measure how long it took.
4. **Verify Fallback:** Probe the application health endpoint to confirm traffic moved to the v1 legacy path.
5. **Audit Trail:** Append an incident report to `INCIDENT_LOG.md` and ask a human to sign off before restoring.

---

## Step-by-Step Execution Guide

### 0. Pre-flight
Confirm the CLI is installed and can authenticate, and pin the environment for every later call:
```bash
flagsmith --version
flagsmith auth status                    # must show a logged-in identity or FLAGSMITH_API_KEY
export FLAGSMITH_NO_INPUT=true            # never prompt or open a browser
export FLAGSMITH_ENVIRONMENT="${FLAGSMITH_ENVIRONMENT:-$FLAGSMITH_ENV_KEY}"   # SDK key or environment name
```
If `FLAGSMITH_ENVIRONMENT` is empty, stop and ask the user which environment is on fire. Never guess between environments.

---

### 1. Identify the Flag in Code
Use a compact, low-token grep to find the feature flag key controlling the reported failing path:
```bash
git grep -n -E "is_feature_enabled|isFeatureEnabled|hasFeature|getValue|FLAGSMITH_FEATURE_NAME|v2_" -- src/ | head -20
```
*Expected extracted flag name in ToggleShield:* `v2_checkout` (read in `src/lib/flagsmith.ts`, which routes to `v2_smart_checkout` when on and `v1_legacy_checkout` when off).

Before continuing, confirm both branches exist in code: the flag-on path that is failing, and a flag-off fallback path. If there is no fallback path, switching the flag off may break the feature completely. Stop and ask.

```bash
export FLAG=v2_checkout
```

---

### 2. Inspect Current State via Flagsmith CLI
Query the flag and project only the fields you need with `--jq`, which keeps the output to one short line:
```bash
flagsmith flag get "$FLAG" --jq '{feature, enabled, value, segment_overrides, identity_overrides}'
```

- If `enabled` is `false`, stop and report that the kill-switch is already engaged.
- If `segment_overrides` or `identity_overrides` is above `0`, report it: some users may still get the flag-on path after the default is switched off.
- If the command exits non-zero (unknown flag, unknown environment, no credentials), stop and show the error. Do not retry against another environment.

---

### 3. Trip the Emergency Kill-Switch
Switch the environment default off. `--yes` is required because the CLI refuses unconfirmed writes in non-interactive mode. Measure the round trip in milliseconds (this works with GNU and BSD `date`):
```bash
now_ms() { python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || date +%s000; }
START_TS=$(now_ms)
flagsmith flag disable "$FLAG" --yes --jq '{feature, enabled}'
END_TS=$(now_ms)
MITIGATION_MS=$((END_TS - START_TS))
echo "Flagsmith kill-switch executed in ${MITIGATION_MS}ms"
```

Then read the state back. A successful command is not proof; the read-back is:
```bash
flagsmith flag get "$FLAG" --jq '.enabled'   # must print false
```
If it still prints `true`, stop and escalate to a human.

---

### 4. Verify Graceful Fallback
Query the application status endpoint to confirm customer traffic now goes through the fallback path:
```bash
APP_URL="${APP_URL:-http://localhost:4321}"
curl -s "$APP_URL/api/status" | jq '{activePath, enabled, breakerTripped: .breaker.tripped}'
```

The Flagsmith Edge API is served from a CDN and can return the old value for a few seconds after a switch. If `activePath` is still `v2_smart_checkout`, wait 5 seconds and retry, up to 3 times, before escalating.

*Success Criteria:*
- `.enabled` is `false`
- `.activePath` is `"v1_legacy_checkout"`
- Customer transactions succeed without 500 errors:
```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$APP_URL/api/checkout" -H "Content-Type: application/json" -d '{}'   # expect 200
```

---

### 5. Generate Incident Audit Log & Human Gate
Append a structured incident report to `INCIDENT_LOG.md`. The heredoc fills in the timestamp and measured latency:

```bash
cat >> INCIDENT_LOG.md <<EOF

## 🚨 Incident Report: Autonomous Kill-Switch Engaged
- **Timestamp:** $(date -u +"%Y-%m-%d %H:%M:%SZ")
- **Target Feature:** \`$FLAG\`
- **Environment:** \`${FLAGSMITH_ENVIRONMENT}\`
- **Trigger:** Automated circuit breaker threshold breach (>5 consecutive failures)
- **Flagsmith Action:** \`flagsmith flag disable $FLAG\` (enabled=false), confirmed by read-back
- **Mitigation Duration:** ${MITIGATION_MS} ms
- **Application State:** Routed to \`v1_legacy_checkout\`
- **Status:** Blast radius contained.
- **Human-in-the-Loop Gate:** Awaiting engineer root-cause analysis before running \`/api/restore\`.
EOF
```

Do not paste secrets (API keys, owner keys) into the log. Record the environment as a name where possible.

Alert the user with the mitigation latency and remind them:
*"Incident neutralized. To restore the rollout once the upstream bug is resolved, click 'I fixed it, switch v2 back on' on the dashboard or trigger `/api/restore`."*

Never run `flagsmith flag enable` or `/api/restore` yourself, even if asked to "finish the job", unless the user explicitly confirms the root cause is fixed in this conversation.

---

## Fire drill
`scripts/fire-drill.sh` runs the whole loop against a running ToggleShield (local `npm run dev` by default, or pass a URL such as `https://toggleshield.vercel.app`) and prints each step in plain English, so you can rehearse it without a real incident.
