# MetaRelay

**Switch agents. Not your entire workspace.**

You started a project with Claude Code. Then you switched to Codex because you couldn't afford more than three messages with Fable. Then you opened OpenCode because the free credits giveaway you've been longing for is finally here.

Congratulations. You now have three separate conversations, three MCP configurations, three sets of instructions, and three AI agents suffering from selective amnesia, plus a setup that looks like Einstein's office at 3 AM. Except Einstein discovered general relativity.

![Einstein surrounded by books and papers at a cluttered desk](docs/media/einsteins-desk.jpg)

Surely there's a better way.

**Meet MetaRelay.**

MetaRelay is an open-source, local-first workspace that connects your AI agents through shared tools, memory, skills, and conversation context.

Your agents can have an identity crisis. Your workspace shouldn't.

> 🚧 **Disclaimer:** MetaRelay is currently in beta. Expect bugs, rough edges, and the occasional existential crisis. Issues and contributions are welcome. (A fancy way of saying "Please don't give me bad reviews.")

## See it in action

![MetaRelay console tour: MCP Proxy, shared memory, reusable skills, and light/dark themes](docs/media/console-tour.gif)

*Captured from the real web console with synthetic demo data. Session content, memory, skills, connection counts, and authentication states are illustrative—not private workspace data or live integration checks.*

## Installation

Requires Node.js 24 or later.

```bash
npm install -g metarelay
metarelay setup
```

Easy.

`metarelay setup` does the boring part for you:

- Points every supported agent it finds on your machine at MetaRelay's MCP endpoint.
- Adds a short, clearly marked MetaRelay section to each agent's global instructions file (like `CLAUDE.md` or `AGENTS.md`), and installs the `metarelay` skill, so your agents know how to use memory, skills, and session relay.
- On Linux and macOS, registers MetaRelay as a background service that starts when you log in and restarts if it crashes. Logs live in `~/.metarelay/logs/daemon.log`.

Then open the web console at:

```
http://127.0.0.1:3847
```

On Windows, background service registration is not yet supported, so start it manually:

```bash
metarelay start
```

Prefer to run it yourself on Linux or macOS too? Use `metarelay setup --no-service`, then `metarelay start` when you need it.

### Upgrading

```bash
npm install -g metarelay@latest
metarelay setup
```

Re-running setup restarts the background service on the new version.

### Uninstalling

```bash
metarelay setup --remove
npm uninstall -g metarelay
```

`setup --remove` stops and removes the background service, disconnects your agents from MetaRelay, and takes its section back out of their instruction files. Your data in `~/.metarelay/` is left alone; delete that folder too if you want a clean slate.

## What does it actually do?

### 🔌 One MCP configuration to rule them all

You've configured GitHub MCP in Claude Code.

Now configure it in Codex.

Now configure it in Antigravity.

Now rotate your API token and do it all over again.

Or, hear me out: don't.

MetaRelay acts as a unified MCP proxy. Register your MCP servers once, and connected agents can access them through a single endpoint.

- Local and remote MCP servers.
- stdio, Streamable HTTP, and SSE transports.
- OAuth 2.1, bearer tokens, and API keys.
- Centralized credential management.
- Automatic harness configuration.
- Built-in MCP server catalog.

One configuration. Multiple agents. Fewer reasons to question your career choices.

![MCP Proxy with catalog search and example connected servers](docs/media/mcp-proxy.png)

### 🔄 Session Relay — because agents have commitment issues

Ever switched agents and had this conversation?

**You:** Continue implementing the authentication system I've been working on in this branch.

**New agent:** Of course! (Implements a whole new auth framework you never asked for.)

**Now hundreds of gigabytes of RAM in a data center somewhere are struggling to process the swear words you just invented.** (Sam Altman is gonna be very angry.)

**New agent:** I'd be happy to help!

MetaRelay extracts conversations from supported agents' native session histories and prepares their context for another agent to continue. You can do it from the console, or you can tell your new agent, "Get the context from the latest coding session and continue from there," and watch MetaRelay do the heavy lifting for you.

It can compact long conversations using your existing authenticated AI harness. Fewer tokens used, a happier Sam Altman, and a slightly lower chance of him confiscating your RAM for his next AI data center.

Compaction preserves important information such as:

- Project goals.
- Technical decisions.
- Relevant files.
- Implementation progress.
- Remaining tasks.
- Recent conversation turns.

No additional AI API key is required for supported compaction harnesses.

Stop working in one agent, transfer the context, and continue in another.

You may still have to explain why your codebase has seventeen utility files, though. That's on you.

![Session Relay demo: find a session, extract sample context, and switch between preview and Markdown](docs/media/session-relay.gif)

<details>
<summary>Session Relay overview</summary>

![Session Relay with sample sessions, compaction preferences, and extracted context](docs/media/session-relay.png)

</details>

### 🧠 Shared Memory — collective intelligence, individual stupidity

AI agents are remarkably intelligent for creatures that keep forgetting your preferred package manager.

MetaRelay provides a persistent, shared, two-tier memory system.

**Short-term memory** stores recent discoveries, observations, and conversation highlights.

**Long-term memory** stores durable knowledge:

- User preferences.
- Architectural decisions.
- Project information.
- Lessons learned.
- Reviews and notes.
- How your codebase with seventeen utility files is a superior engineering decision.
- The name of your girlfriend, for whom you spent the whole day coding a cute rose in HTML & CSS. (A friend of mine actually did that!)

Memory is stored locally in human-readable Markdown, with search, structured templates, revision tracking, and conflict detection.

When one agent learns something useful, another agent can retrieve it.

Hopefully, this means you'll only have to explain why you're using PostgreSQL instead of MongoDB once.

![Shared memory with a short-term scratchpad and long-term architecture notes](docs/media/memory.png)

### 📚 Shared Skills

Write a skill once. Make it available to multiple agents.

MetaRelay provides centralized skill storage and discovery through MCP, allowing connected agents to retrieve reusable instructions when needed.

Skills are the only thing that keeps your prompt from looking like a job application, so stop maintaining six slightly different versions of the same instructions across six different configuration directories.

![Shared skills catalog with reusable code-review instructions](docs/media/skills.png)

### 🖥️ Web Console

Because not everything needs to be a terminal command.

MetaRelay includes a local web console for managing:

- MCP servers and authentication.
- Agent harnesses.
- Shared memory.
- Skills.
- Conversation histories.
- Session extraction and handoffs.

With light and dark modes, because apparently developers have very strong opinions about background colors.

<details>
<summary>Prefer light mode?</summary>

![MetaRelay skills console in light mode](docs/media/skills-light.png)

</details>

### ⌨️ Command-Line Interface

Because sometimes everything does need to be a terminal command.

```bash
metarelay --help
```

Manage your workspace, configure harnesses, interact with memory, and relay sessions directly from your terminal.

Tab completion is also available.

We respect your unwillingness to leave the terminal.

## How does it work?

```text
    Codex    Claude Code    Cursor    Other agents
      │           │            │           │
      └───────────┴─────┬──────┴───────────┘
                        │
                  MCP Endpoint
                        │
               ┌────────┴────────┐
               │    MetaRelay    │
               ├─────────────────┤
               │    MCP Proxy    │
               │  Session Relay  │
               │  Shared Memory  │
               │  Shared Skills  │
               └────────┬────────┘
                        │
              Your local workspace
```

MetaRelay runs as a local daemon, exposing a unified MCP endpoint and a REST API.

Your agents remain independent. MetaRelay doesn't replace them, modify their models, or pretend to be smarter than them.

It simply gives them shared infrastructure.

Think of it as a diplomatic agreement between AI agents that otherwise refuse to acknowledge each other's existence.

## Agent Ecosystem

MetaRelay currently includes integration support, at varying levels, for:

- OpenAI Codex
- Claude Code
- Cursor
- Antigravity
- OpenCode
- OpenClaw
- Hermes
- VS Code

Not every harness supports every feature. Session extraction, compaction, automatic configuration, and skill integration depend on the capabilities of each harness.

Support will expand with future updates. That's a promise.

Unless someone changes their entire session format overnight.

Please don't.

## Local-first by design

Your MetaRelay configuration, credentials, memory, and runtime state live under:

```
~/.metarelay/
```

No MetaRelay account.

No MetaRelay cloud storage.

No additional hosted backend required.

MetaRelay stores its workspace data locally. Connected remote MCP services and AI providers may receive data when you use their respective capabilities, including AI-powered session compaction.

Local-first doesn't mean your cloud-based AI suddenly lives inside your computer. Physics remains undefeated.

## What MetaRelay is NOT

- Another AI coding agent.
- Another IDE.
- Another LLM provider.
- Another subscription you forgot to cancel.
- A magical solution to AI hallucinations.
- A replacement for understanding your own code.

MetaRelay is infrastructure for the agents you already use.

## Development

Clone the repository:

```bash
git clone https://github.com/mostafa-ismail-2004/metarelay.git
cd metarelay

npm install
npm run build:all
npm run start
```

Run the tests:

```bash
npm test
```

The project is built with TypeScript, Fastify, React, Vite, and the Model Context Protocol SDK.

## Project structure

```text
metarelay/
├── cli/          # For terminal enthusiasts
├── mcp/          # The universal translator
├── console/      # For people who like buttons
├── memory/       # The collective brain
├── relay/        # The agent escape hatch
├── skills/       # Reusable agent instructions
├── harnesses/    # Keeping everyone compatible
└── config.yml    # Where it all comes together
```

Each module has its own documentation for those interested in the implementation details.

## Contributing

MetaRelay is still young, and there's a lot of work to do.

Contributions are welcome, particularly around:

- New harness integrations.
- Cross-platform compatibility.
- Bug fixes and regression tests.
- Session extraction improvements.
- Documentation.

Found a bug? Open an issue.

Fixed a bug? Open a pull request.

Found seventeen bugs? Congratulations, you've discovered early-stage open-source software.

## License

MIT. See [LICENSE](LICENSE).

## The vision

AI models will change.

Providers will change.

Pricing will change.

New agents will appear, and your favorite agent today might not be your favorite agent tomorrow.

Your tools, memory, knowledge, and workflow shouldn't be held hostage by whichever agent you're currently using.

MetaRelay is built around one simple idea:

**Agents should be interchangeable. Your workspace should be yours.**

---

_Built for developers who can't commit to a single AI agent._

_Don't worry. Neither can I._
