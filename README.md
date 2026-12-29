<div align="center">

<img src="web/public/icon.svg" width="96" alt="Hapimatic logo" />

# Hapimatic

<!-- Claim trace: the tagline is Matt's ruled line (2026-11-21), byte for byte, all lowercase, no period; the opening line is from the copy deck Matt approved on 2026-11-28 (#7043), section 3; docs/public-site/ia.md §C rows F4 and F1 -->

**the harness for intelligence**

Hapimatic runs dozens of AI coding agents at the same time, across all of your projects and machines, and lets you direct them from one app on any device.

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-5ae6ab?style=flat-square)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/SolidPD/hapimatic-core?style=flat-square&color=5ae6ab)](https://github.com/SolidPD/hapimatic-core/releases/latest)
![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-black?style=flat-square&logo=bun)
![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61dafb?style=flat-square&logo=react&logoColor=black)
![Platform: 64-bit Linux (x86-64 and ARM64)](<https://img.shields.io/badge/platform-64--bit%20Linux%20(x86--64%20%C2%B7%20ARM64)-2c2c2e?style=flat-square>)

[Website](https://hapimatic.com) · [Docs](https://hapimatic.com/docs/) · [Install](https://hapimatic.com/install) · [Install guide](https://hapimatic.com/docs/guide/installation) · [Releases](https://github.com/SolidPD/hapimatic-core/releases) · [Watch the talk](https://youtu.be/FA4J1-CL8w4)

</div>

---

## What is Hapimatic?

<!-- Claim trace: the copy deck Matt approved on 2026-11-28 (#7043), section 3; docs/public-site/ia.md §C rows F6, F2, F4 and F1 (the first paragraph) and P6 (the count) -->

Most AI coding tools help you work with one agent at a time. Hapimatic is built for directing many of them. It gives each task its own agent and its own copy of the code, and it keeps every session running through restarts, outages, and rate limits. Any session can read, message, or start any other session on any of your machines. You follow all of it from one app on your phone, tablet, or desktop.

Hapimatic is also how Hapimatic is built. One engineer has directed its agents through 2,730 merged pull requests since January 2026.

This repository is the open-source core, and it is free under the AGPL-3.0 license.

<div align="center">

**Sessions, grouped by project**

<picture>
  <source media="(max-width: 600px)" srcset="docs/readme-assets/desktop-sessions-mobile.png" />
  <img src="docs/readme-assets/desktop-sessions.png" alt="The session list, with two demo projects and three sessions" width="860" />
</picture>

**A live session, mid-task**

<picture>
  <source media="(max-width: 600px)" srcset="docs/readme-assets/desktop-chat-mobile.png" />
  <img src="docs/readme-assets/desktop-chat.png" alt="A session chat showing the agent's messages, tool calls, and edits" width="860" />
</picture>

**The same session on a phone**

<img src="docs/readme-assets/mobile-chat.png" alt="The same session in the installed web app on a phone" width="250" />

</div>

---

## What is free, and what is paid

<!-- Claim trace: the copy deck Matt approved on 2026-11-28 (#7043), section 2 (the same two lists as the Home page) and section 3 (the sentence after them); docs/public-site/ia.md §C rows FL and PL, which map each item to the rows it restates -->

The open-source core is free, and it includes everything on this list.

- You can run many agent sessions at once, and each one works in its own copy of the code.
- Every machine you run joins one network, and any session can read, message, or start any other session.
- One app works on your phone, your tablet, and your desktop.
- Sessions survive restarts, outages, and rate limits, and you can search Claude Code transcripts for as long as Claude Code keeps them, 30 days by default.
- A scheduler starts work for you, notifications tell you when you are needed, and one tab collects the decisions that are waiting for you.
- Hapimatic works with Claude Code, Codex, Gemini CLI, and OpenCode, and each of them runs on your own account.

Gemini CLI and OpenCode sessions do not persist through a restart of the Hapimatic background service.

The paid hosted service gives you your own VM, with Hapimatic installed; we prepare each new version, and you choose when to install it.

The hosted service is in pilot. These are its paid add-ons:

- The Issue Workflow turns your GitHub issues into the work queue and moves each task through fixed stages, with the evidence attached.
- The Project Manager is an agent that assigns the work, watches its progress, clears whatever blocks it, and brings you only the decisions that are yours.
- The Hardware Bench gives your agents lab instruments, a bench camera, and PCB design tools.

Everything in the first list is in this repository, and it runs without a payment and without an account with us. The add-ons are separate products for the hosted service, and they are not in this repository.

---

## Watch the talk

<!-- Claim trace: docs/public-site/ia.md §C row TK1 (the talk); the bench work it shows is add-on A3, named with its paywall before the capabilities -->

<div align="center">

<a href="https://youtu.be/FA4J1-CL8w4"><img src="docs/readme-assets/talk-closing-the-loop.jpg" alt="Closing the Loop: Hardware Development with Advanced Agentic AI, by Matt Starfield, the Senior Electrical Engineer at Solid Product Design. Select it to watch on YouTube" width="760" /></a>

</div>

**[Closing the Loop: Hardware Development with Advanced Agentic AI](https://youtu.be/FA4J1-CL8w4)** · 29 minutes · 15th Philly Hardware Meetup, Drexel University, October 21, 2026

Matt Starfield, the Senior Electrical Engineer at Solid Product Design, shows how he built Hapimatic one bottleneck at a time, then closes the loop on real hardware with the Hardware Bench, a paid add-on of the hosted service that is not part of this repository: agents that flash firmware onto live boards, drive bench instruments, and prove every fix with a measurement. Every slide and link from the talk is at [hapimatic.com/talks/closing-the-loop](https://hapimatic.com/talks/closing-the-loop/).

---

## Highlights

<!-- Claim trace: docs/public-site/ia.md §C rows F1, F2, F3, F4, F6 (first sentence), F7, F8, F9 (push and Telegram), H2; H1 is the platform sentence under Architecture -->

### ♾️ Sessions that survive restarts

Restarting the Hapimatic server or its background service (the daemon) does not end a running Claude
Code session: it keeps running and stays connected to the web app. With tmux persistence on
(`HAPI_TMUX_PERSISTENCE=true`), the sessions the daemon starts run inside tmux, and a restarted daemon
takes them back. Gemini CLI and OpenCode sessions do not persist through a restart of the Hapimatic
background service. One known issue: after a server restart, a Claude Code session started from a
terminal runs its earlier prompts again; the
[install guide](https://hapimatic.com/docs/guide/installation) describes it and the workaround.

### 📱 One app on every device

The same responsive app on your phone, tablet, and desktop, installable as a PWA. There is no separate
desktop app, phone app, and website with different features.

### 🧩 Every harness, one layer up

Hapimatic runs above the agent CLI you choose instead of replacing it. Claude Code, Codex, Gemini CLI,
and OpenCode are supported at launch, and the
[install guide](https://hapimatic.com/docs/guide/installation#supported-agent-clis) lists each one's
status and how it signs in.

### 🌳 Parallel work in isolated worktrees

Each session can get its own git worktree, so several agents can work on the same repository, on the
same machine, at the same time.

### 🕸️ Sessions that work together

Every session is a full peer, with its own context, tools, and lifecycle. A session can start another
session, on this machine or another machine you run, hand it work, and read its results, and the web app
lists them all.

### ⏰ Scheduling that runs while you sleep

Recurring and scheduled events start sessions on a timetable, with controls for overlap, active hours,
jitter, and backoff.

### 🔎 Session transcripts, searchable

The chat of a session stays on your machine. Its Claude Code transcript stays for as long as Claude
Code keeps it, 30 days by default. Search it, and recover the session to continue the work, by hand or
from another agent.

### 🔔 Notifications when an agent needs you

When an agent needs a judgment or an authorization, Hapimatic tells you by push notification on your
phone, or by Telegram with your own bot.

---

## Architecture

<div align="center">
<picture>
  <source media="(max-width: 600px)" srcset="docs/readme-assets/architecture-mobile.png" />
  <img src="docs/readme-assets/architecture.png" alt="Architecture: the web app and the hapi CLI reach one machine you run, where a single binary holds the server and the daemon, and the daemon starts Claude Code, Codex, Gemini CLI, and OpenCode sessions" width="760" />
</picture>
</div>

<div align="center">
<picture>
  <source media="(max-width: 600px)" srcset="docs/readme-assets/session-lifecycle-mobile.png" />
  <img src="docs/readme-assets/session-lifecycle.png" alt="One session in five steps: start it, watch it work, restart the server, walk away, and come back to it" width="760" />
</picture>
</div>

The monorepo has four packages that develop and test independently:

| Package   | Role                                                 | Stack                                                 |
| --------- | ---------------------------------------------------- | ----------------------------------------------------- |
| `cli/`    | The `hapi` CLI, daemon, launchers, and agent runners | Bun executable, Vitest                                |
| `server/` | HTTP and WebSocket backend                           | Hono 4, SQLite (`bun:sqlite`), Socket.IO, SSE         |
| `web/`    | Installable PWA                                      | React 19, Vite, Tailwind CSS 4, TanStack Router/Query |
| `shared/` | `@hapi/protocol`, the Zod schemas they share         | Zod 4                                                 |

Everything compiles into one executable with the web assets embedded. There are no containers, no ORM,
and no cloud dependency. The supported platform is 64-bit Linux (x86-64 or ARM64) with systemd; macOS
is planned.

---

## Install and first session

Install your agent CLI first. For Claude Code, you sign your Claude account in once Hapimatic is
running, under Settings → Provider Accounts: in Anthropic, choose Add, then Sign in to Claude Code.
Then install Hapimatic with one command:

```bash
curl -fsSL https://github.com/SolidPD/hapimatic-core/releases/latest/download/install-hapimatic-v1.sh | bash
```

For a step-by-step walkthrough, see [hapimatic.com/install](https://hapimatic.com/install) and the
[installation guide](https://hapimatic.com/docs/guide/installation). The documentation lives on
hapimatic.com; this repository does not ship the docs site.

Open a new shell so that `hapi` is on your `PATH`, then start the server:

```bash
hapi server
```

On first run it prints an access token and saves it to `~/.hapi/settings.json`. In another terminal, in
your project folder, start a session:

```bash
hapi            # Claude Code
hapi codex      # Codex
hapi gemini     # Gemini CLI
hapi opencode   # OpenCode
```

Open `http://localhost:3006` in your browser and enter the access token.

The installer takes a mode after `bash -s --`, for example
`curl -fsSL https://github.com/SolidPD/hapimatic-core/releases/latest/download/install-hapimatic-v1.sh | bash -s -- doctor`:

- **`doctor`** checks your machine, one line per check, and names anything missing
- **`--dry-run`** shows the install plan without changing anything
- **`uninstall`** removes what the installer wrote (add `--purge` to also remove the access token and
  the session database)
- **Upgrade** by running the installer again; it is idempotent, so a second run changes nothing that is
  already current

The [installation guide](https://hapimatic.com/docs/guide/installation) covers the prerequisites,
machine requirements, remote access from your phone, installing the PWA, and starting new sessions from
the web app with the daemon. The [quick start](https://hapimatic.com/docs/guide/quick-start) is the
short version.

---

## Development

Hapimatic builds from this repository alone, with no private dependency, token, or network credential.
You need Bun, Node 20 or later, and at least one agent CLI.

```bash
bun install --frozen-lockfile
bun run dev                   # web and server dev servers, live reload
bun run build:single-exe      # the single-file hapi executable, under cli/dist-exe/
bun run typecheck:cli         # also typecheck:server, typecheck:web, typecheck:shared
```

---

## What is in this repository, and what is not

This repository is the AGPL-3.0 open core: the `hapi` CLI, the session server, and the web and PWA
client. Everything you need to build and run Hapimatic yourself from source is here.

The one-command installer also installs a small core toolkit of hooks and guidance from
[SolidPD/hapimatic-toolkit](https://github.com/SolidPD/hapimatic-toolkit), a separate MIT-licensed
repository.

The hosted onboarding gateway, managed hosting, single sign-on, and add-ons are separate
products and are not part of this repository.

---

## Further reading

| Where                                                               | What is in it                                        |
| ------------------------------------------------------------------- | ---------------------------------------------------- |
| [hapimatic.com](https://hapimatic.com)                              | The project site                                     |
| [Docs](https://hapimatic.com/docs/)                                 | The full documentation                               |
| [How it works](https://hapimatic.com/docs/guide/how-it-works)       | The moving parts, in more detail                     |
| [Install the app](https://hapimatic.com/docs/guide/pwa)             | Adding the PWA to your phone's home screen           |
| [FAQ](https://hapimatic.com/docs/guide/faq)                         | Common questions                                     |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) | How to contribute, and how to report a vulnerability |

---

## Acknowledgements

Hapimatic builds on [HAPI](https://hapi.run/), the open-source project by tiann
([tiann/hapi](https://github.com/tiann/hapi)), which credits [Happy Coder](https://happy.engineering/)
([slopus/happy](https://github.com/slopus/happy)) as its original project; the `cli` package also
carries code from Happy's MIT-licensed [happy-cli](https://github.com/slopus/happy-cli). We're grateful
to the people behind both projects for their work.

Hapimatic is an independent project, with thanks and appreciation to [HAPI](https://hapi.run/) |
[tiann/hapi](https://github.com/tiann/hapi) and [Happy Coder](https://happy.engineering/) |
[slopus/happy](https://github.com/slopus/happy), whose work made it possible. It is not officially
affiliated with tiann/hapi, slopus/happy, or hapi.dev.

---

## License

Hapimatic is licensed under the **GNU Affero General Public License v3.0**; see [`LICENSE`](LICENSE). It
is a fork of [tiann/hapi](https://github.com/tiann/hapi), which is itself AGPL-3.0. The `cli` package
additionally contains code derived from the MIT-licensed [happy-cli](https://github.com/slopus/happy-cli)
(© 2024 Kirill Dubovitskiy); that attribution is carried in [`cli/NOTICE`](cli/NOTICE). Project-level
attribution is in [`NOTICE`](NOTICE).

Under AGPL-3.0 §13, the complete, corresponding source for every released build is published here and
tagged `v<VERSION>` before or with that build.

## Contributing

Contributions are welcome under a Contributor License Agreement; see [`CONTRIBUTING.md`](CONTRIBUTING.md).
The CLA-signing process is not live yet, so outside pull requests cannot be merged until it is.
This repository is a generated export: changes are reviewed here and then integrated into the canonical
source tree, so they appear in the next release export.

## Security

To report a vulnerability, see [`SECURITY.md`](SECURITY.md). Please do not open a public issue for
security reports.

---

<div align="center">
<sub>AGPL-3.0 · Built by Matt Starfield at Solid Product Design</sub>
</div>
