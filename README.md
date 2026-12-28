<p align="center">
  <img src="./docs/assets/x-code.svg" width="88" height="88" alt="X Code">
</p>
<h1 align="center">X Code</h1>
<p align="center"><strong>Fix the code. Explain the change. Stay in one terminal.</strong></p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README_CN.md">简体中文</a>
</p>
<p align="center">
  <a href="https://github.com/li-xiu-qi/x-code/actions/workflows/test.yml"><img src="https://github.com/li-xiu-qi/x-code/actions/workflows/test.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-54e4ba" alt="MIT"></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-374151" alt="Node.js 22+">
</p>

X Code is an AI assistant for your terminal or ACP client. It can read project files, edit code, run tests and write documentation from the same evidence. Choose a model, control approvals and resume work later.

## From a bug report to a release note

A customer reports that an exported spreadsheet turns the identifier 0012 into 12. Here is one way to split the work.

| Mode | Example prompt | What to check |
| --- | --- | --- |
| Code · `code` | Reproduce the export with 0012. Write a failing test before fixing it. | The test goes from red to green. Amounts still export as numbers. |
| Writing · `writing` | Use those tests to write a release note. Tell customers what to export again. | Name the affected column. Avoid promising that downloaded files will repair themselves. |

In ACP clients with a mode picker, switch between turns to keep the conversation and permissions. You can also launch either mode separately in a terminal. Start a new session for a clean history.

## Run the current version

Use Git, Node.js 22+ and pnpm 11. Build from source for the features on this page. Older [releases](https://github.com/li-xiu-qi/x-code/releases) use legacy commands and may lack these features.

```bash
git clone https://github.com/li-xiu-qi/x-code.git
cd x-code
pnpm install --frozen-lockfile
pnpm build
node dist/main.js --help
```

If you see `Usage: x-code [options]`, the CLI is ready. Help runs without a key. Conversations require a configured provider and may incur charges. Follow the [quick start](./docs/en/quickstart.md) or [configure another provider](./docs/en/configuration.md).

```bash
node dist/main.js --mode code
node dist/main.js --mode writing
node dist/main.js --mode general
```

Run `pnpm link --global` in the source directory to use `x-code` from your own project. Code mode is the default. Use `x-code --resume` to pick a conversation or `x-code --fork <id>` to try another approach in a copy.

## Connect an ACP client

Use `x-code` as the command and `["--acp", "--acp-manual", "--mode", "code"]` as arguments. Manual mode requires client approval for writes and shell commands. Without a global link, use `node` and prepend the absolute path to `dist/main.js` to the arguments.

| Send as a separate message | Effect |
| --- | --- |
| `X Code tasks` | Read saved tasks and dependencies locally without a model call. |
| `X Code depth high` | Ask for a more thorough check through prompt instructions only. |
| `X Code effort high` | Request high reasoning effort on providers that advertise support. |

Clients can also set `work_mode`, `work_depth` and `thought_level` via `session/set_config_option`. Available controls vary by client.

## Data and permissions

- **Local storage** — Settings and sessions still live under `~/.step-code/`. ACP task lists persist across restarts and are independent in forks.
- **Model requests** — Prompts, history and tool results may reach the selected provider. Switching models can carry history over. Resume blocks sending if a saved route no longer matches. Older sessions may lack a saved route.
- **Delegation** — `spawn_agent` delegates work. External assistants use their own CLI accounts and services. Review the material before approving. Background tracking requires the `stepCodeHostWork` client extension.

## Documentation

| Document | Contents |
|----------|----------|
| [Quick start](./docs/en/quickstart.md) | Install, set the API key, first conversation |
| [Installation](./docs/en/installation.md) | Requirements, building from source, global command, upgrade and uninstall |
| [Configuration](./docs/en/configuration.md) | Every config.toml field, multi-protocol providers and model aliases, environment variables, data directories |
| [Interactive use](./docs/en/interactive.md) | TUI layout, slash commands, keybindings, the three permission tiers, plan mode, switching model and provider |
| [Tools](./docs/en/tools.md) | Parameters and behavioral limits of every built-in tool, parallel execution and result feedback |
| [Sub-agents and automation](./docs/en/agents.md) | spawn_agent, dynamic_workflow, autonomous goals, scheduled tasks, background tasks |
| [Session management](./docs/en/sessions.md) | Persistence, resuming, forking, context compaction, review, non-interactive output |
| [Skills, plugins, and MCP](./docs/en/skills-and-mcp.md) | SKILL.md format, loading precedence, plugins, MCP integration |
| [Hooks](./docs/en/hooks.md) | Running shell commands at five lifecycle events |
| [AGENTS.md](./docs/en/agents-md.md) | How project conventions are loaded, overridden, and sourced |

## Contributing

Run `pnpm typecheck` and `pnpm test`. See the [contribution guide](./CONTRIBUTING.md) and [engineering conventions](./AGENTS.md).

## Credits and license

X Code is independently maintained, based on the `step-code-explore` branch of [Step Code](https://github.com/stepfun-ai/Step-Code). The terminal UI uses pi-tui. This project is unaffiliated with Apple Xcode. [MIT license](./LICENSE).
