<div align="center">

<img src="page/q-short-tail.png" width="96" alt="Magpie 质量运维">

# Magpie Quality Ops

### Detect drops in ChatGPT response quality and update account routing in Magpie.

Run a probe, a reasoning puzzle or a model fingerprint check on a Codex account.<br>
When a check fails, the plugin pauses routing and schedules a retest. Recovery also depends on quota, sign-in status and account hours.

[![Release](https://img.shields.io/github/v/release/ssincxv/magpie-quality-ops?label=release&color=111111)](https://github.com/ssincxv/magpie-quality-ops/releases/latest) [![Stars](https://img.shields.io/github/stars/ssincxv/magpie-quality-ops?style=flat&color=111111)](https://github.com/ssincxv/magpie-quality-ops/stargazers) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

[中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

</div>

## Get started

1. In [Magpie](https://github.com/yetone/magpie), open **Plugins → Discover** and install `github:ssincxv/magpie-quality-ops`. For offline installation, extract the `.tgz` from the [latest release](https://github.com/ssincxv/magpie-quality-ops/releases/latest) and select the `package` folder. Source archives require a separate dependency install.
2. Open the plugin and connect with a gateway key that has local management access.
3. **Checks consume quota.** Automatic quality checks and scheduled HTML tests are both on by default. For manual testing only, turn off the main quality switch and disable scheduled tests under **Settings → HTML**.
4. In **Accounts**, run **Candy** on an eligible Codex OAuth account and review the result in test history. Manual checks can change routing. API key accounts support manual routing and concurrency controls but skip automatic, import and batch checks.

## Quality checks

| Check | Requests per run | What it measures |
| --- | --- | --- |
| Probe | Up to 2 | Compares turn state across two requests. Check header forwarding in Settings → Quality checks first. Configuring it backs up and edits the provider configuration. |
| Candy | 1 | Scores the answer to a fixed reasoning puzzle. |
| Fingerprint | Up to 3 | Compares samples with the local [Dubias](https://github.com/Ikaleio/dubias) library. Enable it per group under Settings → Quality checks → Regular mode. The default confidence threshold is 95%. |
| HTML | 1 streamed request | Renders the completed response in a local Chromium browser for visual comparison. It does not change the quality verdict. |

An explicit failure takes priority. Otherwise, one passed quality check is enough for a healthy verdict unless the account is rate-limited. Inconclusive results alone cannot establish recovery. These checks cannot prove model identity.

If either ticket is missing, the ticket changes, or the probe fails or returns an incomplete response, the plugin uses the other formal checks in the same round. If still inconclusive, it tries unused checks once each, even for a probe-only request. Candy costs one request. Fingerprinting requires the setting to be on and uses up to three samples. It runs first if Candy is off and fingerprinting is on. Rate limits and cancellation stop further checks.

A pending account that passes a standalone formal check becomes healthy and is enabled when eligible. In single-account mode it joins standby if the group already has a usable account. Inconclusive follow-ups to missing or changed tickets preserve a healthy verdict.

### Probe monitoring

Click a Codex OAuth quality badge for the last 200 short probes, hourly scores for seven days and manual checks. Choose Regular mode (default) or Short probe mode in **Settings → Quality checks → Automatic check mode**. Short probes replace routine checks on active healthy accounts. Initial checks, recovery and candidate selection still use formal tests. Active accounts follow the main switch, groups and schedule. Set separate intervals of 60–86400 seconds for Dog and Ciallo (defaults of 60 and 3600 seconds). The first Dog probe starts both timers. When both are due, only one runs. Ciallo takes priority unless the previous collision skipped Dog and no automatic Dog probe has run since. Manual checks leave the timers unchanged. Up to four accounts run concurrently. Each request uses quota. These results never change quality or routing.

The last 20 valid Dog replies contribute 60 points, response rate and latency 10 each, and the latest valid Ciallo 20. Without Ciallo the other 80 points scale to 100. A deep check asks 20 locally generated questions sequentially at the profile’s effort (high without a profile), for up to 12 minutes. It compares JSON values and only grades complete runs. You can cancel it. Model replies are not stored.

## Routing and recovery

### Checks by subscription

In Settings → Quality checks → Checks by subscription, select all groups or one group, choose or type a plan name, set the model, reasoning effort and checks, then save. Names ignore case. Pro 100, Pro-100 and Pro100 match the same profile. Use inherited settings removes only the selected override.

The first match wins in this order — group subscription, global subscription, group defaults, global defaults. Groups, queue order and schedules stay in place. Manual checks keep the selected method. Batch and automatic runs use the profile methods. Ticket follow-ups, HTML, fingerprints, short probes and deep checks use the selected model. Fingerprints expect that same model. Unsupported models or effort levels are reported without switching models. Hover over a plan badge for details. New history entries show the plan, model and effort used.

Conflicts trigger quota and catalog checks. A Free catalog entry takes precedence, and a fresh Free report can correct an old Plus entry. Unresolved conflicts and missing data are flagged for review. The last known plan is retained when unavailable. A detected plan change discards in-flight results and can consume extra quota for a new check.

In **Settings → Account routing → Account mode**, choose multi-account mode (default) for periodic checks by group or single-account mode for one serving account per group. Set each group’s model, reasoning effort and checks under Quality checks → Regular mode.

- A new OAuth account waits for its first check. A manual pass can satisfy that requirement. If the active account is still eligible, the newcomer waits in the queue.
- Failed accounts enter observation and may progress to longer cooldowns. A pass clears quality holds. Other protections still apply. The retest interval alone never expires a healthy verdict.
- When the active account runs out of quota, eligible healthy accounts take priority. The plugin verifies availability before switching. A fallback connection may stay open until a replacement is confirmed.

<details>
<summary>Queue requests from a trusted local client</summary>

Enable automatic quality checks and single-account mode. The default base URL is `http://127.0.0.1:3468/v1`. Send the configured gateway key as a Bearer token and a stable, distinct `X-Magpie-Session` per conversation. Never share this management key with third-party services. The local endpoint accepts POST requests to `/responses` and `/chat/completions`, including streaming. It respects account concurrency limits. A full queue (128 waiting requests) returns 429. The plugin waits while replacement accounts are being checked. It forwards the original request once an account is ready and returns 503 when no eligible candidates remain. Waiting only for concurrency still times out after two minutes. On supported Magpie hosts, opening the plugin automatically sets missing or 30-second gateway timeouts to one minute. Other custom values are preserved. Waiting ends early when the scheduler confirms no candidates remain. The hook reserves about half a second to return and client timeouts still apply. Responses already in progress cannot be resumed.

</details>

## Quota and data

The account list shows available usage windows, reset times and gateway concurrency. Click the five-hour cap or concurrency limit to edit it. Reset cards require confirmation. For five-hour and weekly windows, the estimated cost at 100% divides successful local gateway costs by the fraction used. Other devices can cause underestimates. A dotted underline marks usage below 5%. The last valid estimate can persist within the same window when billing data is incomplete.

The local service reads account, quota and routing data and can change routing. The key is stored in the OS credential store. History, screenshots and recordings stay in the local plugin data directory. Stop the plugin and back up this directory before upgrading. Restore the matching backup when rolling back. Credentials are separate.

## Build from source

Install Bun and npm, then run these commands in the project root.

```powershell
bun install --frozen-lockfile --production
bun scripts/package-check.mjs
bun scripts/pack-local.mjs
```

[Routing safeguards (Chinese)](STABILITY.md) · [Performance (Chinese)](PERFORMANCE.md) · [Third-party notices](THIRD-PARTY-NOTICES.md) · [MIT license](LICENSE)
