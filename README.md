# MetaRelay

A lightweight, local-first workspace for people who use multiple AI agent harnesses — **Codex**, **Claude Code**, **OpenClaw**, and **Antigravity** — so you can switch agents and keep the same tools, memory, skills, and conversation continuity.

## Monorepo Architecture

```text
metarelay/
├── config.yml         # Shipped default ports, paths, and harness sync settings
├── harnesses/         # Harness adapters and shared process/error handling
├── cli/               # Cross-platform CLI (Linux/macOS/Windows) + tab completion
│   └── docs/          # Detailed CLI documentation
├── mcp/               # Shared MCP Proxy daemon, OAuth 2.1, harness auto-sync
│   └── docs/          # Detailed MCP Proxy documentation
├── console/           # Web Console (Vite + React + TypeScript, Light/Dark/System)
│   └── docs/          # Detailed Web Console documentation
├── memory/            # 2-tier shared Markdown memory (short-term + fixed long-term templates)
│   └── docs/          # Detailed Memory documentation
├── relay/             # Cross-harness native session extraction & AI compaction
│   └── docs/          # Detailed Session Relay documentation
└── skills/            # Native harness skill (SKILL.md + global snippet)
    └── docs/          # Detailed Skills documentation
```

User-authored configuration, secrets, and runtime state live under `~/.metarelay/` so they survive repo upgrades.

## Quickstart

```bash
npm install
npm run build:all
npm run start
```

- **Web Console**: `http://127.0.0.1:3847`
- **Unified MCP Endpoint**: `http://127.0.0.1:3847/mcp`
- **Dev mode (Vite HMR)**: run `npm run dev` and `npm run dev:console` (`http://127.0.0.1:5173`)
- **Tests**: `npm test`

## Configuration

Defaults live in [`config.yml`](./config.yml). Override per-user without touching tracked files by creating `~/.metarelay/config.yml` or setting `METARELAY_PORT`, `METARELAY_HOST`, or `METARELAY_HOME`. The daemon serves the console on its own port; `console.port` / `METARELAY_CONSOLE_PORT` only move the Vite dev server (`npm run dev:console`).

Run `metarelay setup` once to connect your harnesses: it adds the `metarelay` MCP entry, writes the MetaRelay snippet into each harness's global instructions, installs the `metarelay` skill, and registers a background service that starts the daemon when you log in and restarts it if it crashes (a systemd user unit on Linux, a LaunchAgent on macOS; not yet on Windows). Daemon output goes to `~/.metarelay/logs/daemon.log`. After upgrading (`npm i -g metarelay@latest`), run `metarelay setup` again: it restarts the service when the running daemon is an older version. Use `--dry-run` to preview, `--no-service` to run `metarelay start` yourself instead, and `--remove` to undo all of it. When `harnesses.autoSyncOnStart` is enabled, starting MetaRelay keeps those MCP entries pointed at the active port.

## Feature Documentation

- [Harness execution (`harnesses/docs/README.md`)](./harnesses/docs/README.md)
- [CLI (`cli/docs/README.md`)](./cli/docs/README.md)
- [MCP Proxy (`mcp/docs/README.md`)](./mcp/docs/README.md)
- [Shared Memory (`memory/docs/README.md`)](./memory/docs/README.md)
- [Native Harness Skills (`skills/docs/README.md`)](./skills/docs/README.md)
- [Session Relay (`relay/docs/README.md`)](./relay/docs/README.md)
- [Web Console (`console/docs/README.md`)](./console/docs/README.md)
