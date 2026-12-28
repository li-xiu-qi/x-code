<p align="center">
  <a href="./README.md">English</a> |
  <a href="../zh/quickstart.md">简体中文</a>
</p>

# Quick start

## 1. Install the current source

Use Git, Node.js 22+ and pnpm 11. Older downloads use legacy commands. Build the default branch to get the current X Code.

```bash
git clone https://github.com/li-xiu-qi/x-code.git
cd x-code
pnpm install --frozen-lockfile
pnpm build
node dist/main.js --help
pnpm link --global
```

Look for `Usage: x-code [options]`. This check needs no key. Global linking is optional. Without it, run `node dist/main.js` from the source directory instead of `x-code` below. See [installation](./installation.md) for upgrades and removal.

## 2. Configure the API key

Get an API key for the Step models from the [StepFun open platform](https://platform.stepfun.com). Choose either method:

```bash
# Option 1: environment variable
export STEP_CODE_API_KEY='your-key'

# Option 2: write it into ~/.step-code/config.toml
#   [providers.stepfun]
#   type = "stepfun"
#   api_key = "<your-key>"
```

## 3. First conversation

```bash
x-code
```

Once the interactive interface opens, type natural language directly, for example:

```
Look at the structure of the current directory and tell me what this project does
```

The model calls tools to read files and run commands, then returns its conclusions to you. Tool results are collapsed into a summary by default; press Ctrl+O to view the full output.

Before writing files or running commands, a confirmation prompt appears (this is the manual permission mode). Use ↑↓ to select and Enter to confirm. To try fully automatic operation, add `--yolo` at startup.

## 4. Common operations

```bash
x-code -p "find all TODOs under src"   # non-interactive: print the result and exit
x-code --continue                      # resume the previous session
x-code --resume                        # open the session picker
x-code --mode writing                  # start in writing mode (code / writing / general; default is code)
```

Inside the interactive interface:

- `/help` lists every command
- `/mode [code|writing|general]` shows or switches between code, writing, and general mode (applies from the next turn and is saved with the session)
- `/new` starts a new session
- `/compact` compacts the context manually
- `/exit` quits
- Esc interrupts the current generation

## Next steps

- To make the AI follow your project conventions: put an `AGENTS.md` in the project root, see [The AGENTS.md mechanism](./agents-md.md)
- To capture reusable workflows: write a SKILL.md, see [Skills, plugins, and MCP](./skills-and-mcp.md)
- To adjust the model, context, or default permission behavior: see [Configuration reference](./configuration.md)
