English · **[简体中文](README.md)**

<p align="center"><img src="web/favicon.svg" width="96" alt="pi-shell"></p>

# pi-shell

> A thin, disposable browser shell for your local **pi coding agent** — no second engine, no copied data, uninstall = delete the folder.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node: ≥22.19](https://img.shields.io/badge/node-%E2%89%A522.19-green.svg)](https://nodejs.org)
[![Tests: 459/459](https://img.shields.io/badge/tests-459%2F459-brightgreen.svg)](bridge/test)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-success.svg)](bridge/package.json)
[![Platform: Windows 11](https://img.shields.io/badge/platform-Windows%2011-tested-informational.svg)](#faq)

![pi-shell: single-column conversation (light)](docs/screenshots/desktop-light.png)

## Screenshots

| Single column · light | Single column · dark |
|:---:|:---:|
| ![Single column, light](docs/screenshots/desktop-light.png) | ![Single column, dark](docs/screenshots/desktop-dark.png) |

| Command palette (26 built-ins) | Extension card (12 options) | Toast stack (3) |
|:---:|:---:|:---:|
| ![Command palette](docs/screenshots/command-palette.png) | ![Extension card](docs/screenshots/ext-select-12.png) | ![Toast stack](docs/screenshots/toasts.png) |

All are **real running-app screenshots** (generated with fixture sessions on the local machine — not mockups); visual spec lives in [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md).

## What problem does it solve

Working with pi in a terminal, you know these moments:

1. **You want to pick up the conversation from three days ago** — `pi --resume` finds it, but you scroll through a text list, enter one session at a time, and re-read context by scrolling back up. pi-shell: click the session in the sidebar; the whole conversation unfolds as a tree within 2 seconds; click "take over", and ~3 seconds later you're sending again.
2. **You walk away, and the task dies** — close the terminal window or lose the network, and the running turn is gone. pi-shell: switch away or close the tab, and **the running turn keeps executing**; unwritten output is replayed when you come back.
3. **You can only watch one thing at a time** — one terminal window, one task, everything else waits in line. pi-shell: single or dual columns per page plus more tabs; every session gets its own engine, all running without blocking each other.
4. **You're out, and you're blind** — you want to see how far the AI has gotten, but the computer isn't with you. pi-shell + Tailscale: your phone's browser connects straight to the machine at home (over the encrypted tailnet, never the public internet).
5. **Big sessions become a wall of text** — a session with thousands of messages is impossible to navigate in a terminal. pi-shell: the tree view jumps straight to any branch; each turn's changes panel shows which files that turn touched.

## Why it's worth a try

- **Clone and run** — the bridge is plain Node ESM (no `node_modules`, no framework, no build step); the frontend is a native-ESM web page (no bundler, no CDN, zero remote resources).
- **Localhost by default** — listens on `127.0.0.1` only; binding `0.0.0.0` is refused outright. Phone access goes through Tailscale dual-stack (the same port listens on both `127.0.0.1` and `100.x`, traffic stays on the encrypted tailnet).
- **Real parallel: columns + tabs**:
  - **Columns** — one or two per page (max 2), each an independent session with its own engine, all generating at the same time without interrupting each other;
  - **Tabs** — open more tabs, and **each page keeps its own layout, no interference**; 2 columns is a per-page limit, not a total;
  - **One shared engine pool** — every column across all tabs shares one engine pool, 4 concurrent engines by default; on a stronger machine, raise it — set `PI_SHELL_MAX_ENGINES=8` before starting;
  - **Alive while open, 60s detach reclaim** — engines stay alive while a tab is open; once all tabs close and idle for 60s (or 60s after a background turn finishes), they recycle cleanly and re-opening resumes immediately; when full (4/4), pi-shell asks you to release one from Engine Resources.
- **Stream survives disconnects** — one SSE event stream per column, automatic retry with sequence-number replay of the unwritten tail; after a bridge restart it re-attaches to your last session (model and thinking level included), and if it can't, it says so and blocks sending.
- **Uninstall = delete the folder** — it modifies nothing under `~/.pi/agent` (except what pi itself writes at runtime: `settings.json` / `models-store.json` / `state/` / `sessions/` / `logs/`).

## Meet pi first

pi-shell is a shell; pi comes first. **[pi](https://pi.dev)** (npm package [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), source at [earendil-works/pi](https://github.com/earendil-works/pi), MIT) is an AI coding agent that lives in your terminal: run `pi` in any project directory and the model reads code, edits files, and runs commands; it also supports extensions / skills / themes.

How pi-shell relates to pi — **one shared `~/.pi/agent`** (config, extensions, skills, models and sessions are all reused):

```
browser (http://127.0.0.1:7788)
   │  HTTP commands       GET /api/events (SSE stream)
   ▼
bridge (Node ESM, zero deps)
   │  stdin/stdout JSONL
   ▼
pi --mode rpc            ← uses your ~/.pi/agent (extensions/skills/models/sessions)
```

**Why pi must be installed first**: pi-shell is only a translation layer between the browser and pi. It does not bundle or install an engine. Without a working pi, pi-shell has nothing to drive.

## Install (from zero to a working browser UI, with a check at every step)

### Step 0 · Check Node.js

```bash
node -v
```

Anything ≥ **22.19** works. No Node? Install it from <https://nodejs.org> (pi's official installer can also bring Node along when needed).

> This repository ships only the runtime (`bridge/`, `web/`, launcher scripts) and unit tests. Development-time end-to-end suites and evidence scripts are not published — the unit tests under `bridge/test/` are included and can be re-run with `cd bridge && npm test`.

### Step 1 · Install pi

macOS / Linux:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

Windows (PowerShell):

```powershell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

Or any platform (with Node already installed):

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Upgrade later with `pi update`. See <https://pi.dev>.

✓ **Check**: run `pi` in any directory and the interactive UI opens.

### Step 2 · Configure a model

Inside pi, run `/login`: connect a built-in provider in one step, or paste your own API key.

✓ **Check**: send a message in pi (say hello) and get a model reply.

### Step 3 · Start pi-shell

```bash
git clone https://github.com/NNurphy/pi-shell
cd pi-shell
node bridge/src/index.mjs
```

Open <http://127.0.0.1:7788>.

✓ **Check**: the page loads and the sidebar lists your pi sessions (grouped by project).

**Windows one-click (recommended)**: from the clone directory, run the launcher:

```powershell
scripts\start-pi-shell.cmd
```

- Keeps one launcher window open with live logs and the Tailscale hint; **closing the window stops everything**;
- Opens the browser about 3 seconds after start;
- Restarts the bridge after a crash (1s / 2s / 4s backoff, at most 3 times per 5 minutes);
- If the port is taken, set `PI_SHELL_PORT` (e.g. `7790`) before starting.

**Restart**: close the launcher window / press `Ctrl+C`, then start again; on Windows you can also run `scripts\restart-pi-shell.cmd` (it replaces the supervisor window too).

## Phone access (Tailscale)

Prerequisite: install [Tailscale](https://tailscale.com) on both the computer and the phone, signed in with the **same account**.

- **Path A (recommended)**: start with `scripts\start-pi-shell.cmd` — if the machine is on a tailnet, the script enables dual-stack listening automatically (`127.0.0.1` + `100.x` on the same port). Open the `mobile over Tailscale:` address printed in the launcher window on your phone.
- **Path B (any platform / troubleshooting)**: run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tailscale-setup.ps1` — read-only by default (dry-run), printing the tailnet address and a checklist; add `-Apply` only when you deliberately want an inbound firewall rule (limited to `100.64.0.0/10` → bridge port, reversible).

**Security boundary**: phone traffic stays on the encrypted tailnet, never the public internet; pi-shell binds `127.0.0.1` by default and refuses `0.0.0.0` unless `PI_SHELL_ALLOW_LAN=1` is set explicitly.

## What's new in 1.5.1

- **Top-bar "Engines N/4" popover & full-pool guidance**: click the top-bar Engines N/4 pill to manage engines inline (closed-tab idle engines sort to the top with one-click cleanup); hitting the 4/4 pool limit opens a modal offering "Release & continue", with instant re-claim across tabs.
- **Clean ile:/// links (preview in workspace, copy outside)**: decodes %20 and preserves #L... line anchors as short file-name pills (full local path in tooltip); clicking a file inside the current workspace previews it in the right drawer, while files outside copy their local path to the clipboard.
- **Windows wake-lock while running tasks (screen-off & lock still allowed)**: while any engine is streaming, starting, or busy, Windows prevents system sleep without blocking display off or lock screen; releases cleanly after idle debounce or bridge exit (PI_SHELL_WAKE_LOCK=0 disables it). Status shows in the top-bar tooltip and Windows tray.
- **/reload result card dismiss & auto-hide**: all command result cards now have a × close button, and /reload cards auto-dismiss after ~6 seconds (pausing on hover).

### Core highlights from 1.5.0

- **26 native pi commands work in the browser**: type `/` and the top group is "built-in commands", tagged "direct / in-shell / restart required / external / not ported" — 25/26 executable; `/llama` is not ported and points you to the terminal.
- **Toast v2**: toasts sit above the composer and close via `×` / clicking the card / `Esc`; they no longer cover the send button; at most 3 on screen, the rest queue.
- **Extension UI v2**: select / confirm / input / editor render as in-column cards; more than 6 options get a filter box and `1–9` quick-select; two concurrent requests queue instead of overwriting each other.
- **Resend / edit your messages**: two buttons appear on hover; editing an earlier message forks from that point (the old branch stays in the tree).
- **Engines are no longer auto-recycled**: a full pool (4/4) does not evict anyone; the app tells you to free one from the Resources panel. **`⟳` only re-reads the disk, it never restarts the engine**; it asks once only when you actually use a model marked "not loaded".
- **New-session failures are visible**: missing directory / no permission / busy / engine starting are reported separately, with "Retry" and "Copy diagnostics".

## Things to know (avoid the sharp edges)

- **Columns and background**: click "dual" in the top bar (max 2 columns, 4 engines by default). **Switching away or closing the tab does not abort** the running turn — come back and unwritten output is replayed.
- **Multiple tabs are supported**: 2 columns is a per-page layout limit — another (or a duplicated) tab is an independent layout. Need more concurrent engines? Set `PI_SHELL_MAX_ENGINES=<n>` before starting (default 4).
- **Read ≠ send**: opening a session first renders from the file (≤2s, no side effects); click "take over" to send (~3s, because pi restarts MCP on every session switch).
- **Don't open the same session in a terminal and the web UI**: pi has no session lock and pi-shell cannot detect it; it can only warn and back up (see `docs/03-design.md` §9).
- **Ignore stdio when starting from a script**: bridge logs are mirrored to stderr only on a TTY; piping stdio without consuming it will block (H-15).

## Common commands

```bash
cd bridge && npm test                  # unit tests: 459/459 (fixtures + temp dirs only)
node scripts/rotate-logs.mjs --dry-run # inspect log usage (drop --dry-run to apply)
```

## FAQ

<details>
<summary><b>Port 7788 is taken</b></summary>

Set the <code>PI_SHELL_PORT</code> environment variable (e.g. 7790) before starting; <code>scripts\start-pi-shell.cmd</code> honors it too.

</details>

<details>
<summary><b>Max 2 columns per page, but 4 engines by default — does that add up?</b></summary>

Yes — dual columns × multiple tabs means several active sessions at once; the engine pool limit (default 4, tunable via <code>PI_SHELL_MAX_ENGINES</code>) governs that. Engines stay alive by default; if memory bothers you, open <code>⋯</code> → Resources and release them.

</details>

<details>
<summary><b>A huge historical session stays on "taking over" and eventually times out</b></summary>

Since v1.2.0, open / take-over / reconnect read the session file directly, so session size does not slow takeover (even 10+ MB sessions attach in milliseconds). If it still hangs, check the bridge log for <code>pi_line_skipped reason=overlong</code>: the only remaining cause is a single line over 32 MiB — set <code>PI_SHELL_MAX_LINE_BYTES</code> (bytes, e.g. <code>67108864</code> = 64 MiB) before starting.

</details>

<details>
<summary><b>Why doesn't selecting a slash command send the message?</b></summary>

By design: selecting only inserts <code>/command </code> into the composer (cursor after the name) so you can add arguments and confirm. Send with <code>Ctrl+Enter</code>; press <code>Esc</code> to close the palette without losing what you typed.

</details>

<details>
<summary><b>Does ⟳ interrupt a running answer?</b></summary>

No. `⟳` only re-reads the model list from disk and **does not restart the engine**, so a running turn is unaffected. It asks once whether to restart this column only when you actually use a model marked "not loaded" and the engine answers `model not found`.

</details>

<details>
<summary><b>How do I update pi-shell</b></summary>

<code>git pull</code> in the clone directory, restart the bridge (close the launcher window / <code>Ctrl+C</code>, then start again), and refresh the browser. The bridge is stateless.

</details>

<details>
<summary><b>How do I uninstall</b></summary>

Stop the bridge (close the window / <code>Ctrl+C</code> / end the node process), then delete the clone directory. <code>~/.pi/agent</code> belongs to pi and is untouched.

</details>

<details>
<summary><b>What platforms are supported</b></summary>

Developed and tested on Windows 11 + Node 24; the bridge and frontend are plain cross-platform Node / browser code. Phone access and the native folder picker are mainly Windows conveniences.

</details>

## Documentation map

| I want to… | Go to |
|---|---|
| **Use it** (UI / shortcuts / FAQ) | [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md) |
| **Understand the design** (layers / endpoints / invariants) | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| **Troubleshoot / release / roll back** | [`docs/RUNBOOK.md`](docs/RUNBOOK.md) |
| **See what changed** | [`CHANGELOG.md`](CHANGELOG.md), [`RELEASE-NOTES.md`](RELEASE-NOTES.md), [`docs/WHATS-NEW.md`](docs/WHATS-NEW.md) |
| **Visual system** | [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md) |
| **Contracts and measured facts** | [`docs/03-design.md`](docs/03-design.md) |
| **Verify it really ran** | [`bridge/test/`](bridge/test) (`cd bridge && npm test` → **459/459**) |
| **Roll back if broken** | stop processes → delete the clone → `git clone` again → `cd bridge && npm test` (459/459) |

## Feedback

- pi-shell itself (UI, bridge, docs): open an Issue → <https://github.com/NNurphy/pi-shell/issues>
- pi engine issues (model behavior, RPC protocol, installation): go upstream → <https://github.com/earendil-works/pi>

## License

MIT · Copyright (c) 2026 NNurphy · see [LICENSE](LICENSE)
