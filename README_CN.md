<p align="center">
  <img src="./docs/assets/x-code.svg" width="88" height="88" alt="X Code">
</p>
<h1 align="center">X Code</h1>
<p align="center"><strong>在终端里改代码，也把改动写给人看。</strong></p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README_CN.md">简体中文</a>
</p>
<p align="center">
  <a href="https://github.com/li-xiu-qi/x-code/actions/workflows/test.yml"><img src="https://github.com/li-xiu-qi/x-code/actions/workflows/test.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-54e4ba" alt="MIT"></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-374151" alt="Node.js 22+">
</p>

X Code 是一个可在终端或 ACP 客户端中使用的 AI 助手。它能读项目文件、修改代码、运行测试，也能根据同一份材料写文档。你可以指定模型，决定哪些操作需要批准，并在下次打开项目时继续工作。

## 从一次修复到一条更新说明

假设一位用户反馈，导出的表格里，编号 0012 变成了 12。你可以这样安排工作。

| 阶段 | 给 X Code 的指令示例 | 你要检查的结果 |
| --- | --- | --- |
| 编程 · `code` | 用 0012 复现导出问题。先写一个会失败的测试，再修复。 | 测试确实从失败变为通过，金额列仍按数字导出。 |
| 写作 · `writing` | 根据刚才的测试写一条更新说明。告诉用户哪些文件要重新导出。 | 说清受影响的列，别承诺自动修复已经下载的文件。 |

在支持模式切换的 ACP 客户端里，两轮之间可以直接切换，保留上下文和权限。终端也可以单独启动任一模式。要隔离已有对话，请新建会话。

## 运行当前版本

准备 Git、Node.js 22 或更高版本和 pnpm 11。以下步骤从源码启动。旧版 [Releases](https://github.com/li-xiu-qi/x-code/releases) 使用原命令，可能缺少本页的功能。

```bash
git clone https://github.com/li-xiu-qi/x-code.git
cd x-code
pnpm install --frozen-lockfile
pnpm build
node dist/main.js --help
```

看到 `Usage: x-code [options]` 就说明命令行可以启动。这一步无需模型密钥。实际对话需要配置模型服务，可能产生费用。先按[快速开始](./docs/zh/quickstart.md)配置密钥，或在[配置参考](./docs/zh/configuration.md)中选择其他渠道。

```bash
node dist/main.js --mode code
node dist/main.js --mode writing
node dist/main.js --mode general
```

在源码目录执行 `pnpm link --global` 后，就能在目标项目中运行 `x-code`。默认进入编程模式。用 `x-code --resume` 选择历史会话，或用 `x-code --fork <id>` 在副本中尝试另一种方案。

## 在 ACP 客户端中使用

将启动命令设为 `x-code`，参数设为 `["--acp", "--acp-manual", "--mode", "code"]`。手动模式下，写入和命令执行需要客户端批准。若未配置全局命令，改用 `node`，将 `dist/main.js` 的绝对路径放在参数首位。

| 在会话中单独发送 | 效果 |
| --- | --- |
| `X Code tasks` | 本地查看已登记的清单和依赖，不调用模型。 |
| `X Code depth high` | 要求助手深入核查，只调整提示词。 |
| `X Code effort high` | 请求模型使用高推理档位，仅适用于声明支持该档位的渠道。 |

客户端还可以通过 `session/set_config_option` 设置 `work_mode`、`work_depth` 和 `thought_level`。不同客户端展示的控件可能不同。

## 数据与权限

- **本机保存**　沿用 `~/.step-code/` 配置和会话目录。ACP 清单随会话保存，分支独立修改。
- **模型请求**　问题、上下文和工具读取的材料可能发送给所选服务。主动切换模型可能带上已有历史。恢复时若已记录的渠道与当前配置不符，X Code 会阻止续发。老会话可能没有渠道记录。
- **子任务**　`spawn_agent` 可以委派任务。选择外部助手会使用对应 CLI 的账号和服务，发送前请检查材料。后台跟踪需要客户端支持 `stepCodeHostWork`。

## 文档

| 文档 | 内容 |
|------|------|
| [快速开始](./docs/zh/quickstart.md) | 安装、配 key、第一次对话 |
| [安装](./docs/zh/installation.md) | 环境要求、源码构建、全局命令、升级卸载 |
| [配置参考](./docs/zh/configuration.md) | config.toml 全字段、多协议渠道与模型别名、环境变量、数据目录 |
| [交互使用](./docs/zh/interactive.md) | TUI 界面、斜杠命令、快捷键、权限三档、计划模式、切模型与渠道 |
| [工具集](./docs/zh/tools.md) | 全部内置工具的参数与行为边界、并行执行与结果回灌机制 |
| [子 agent 与自动化](./docs/zh/agents.md) | spawn_agent、dynamic_workflow、自主目标、定时任务、后台任务 |
| [会话管理](./docs/zh/sessions.md) | 持久化、续接与恢复、分叉、上下文压缩、回顾、非交互输出 |
| [技能、插件与 MCP](./docs/zh/skills-and-mcp.md) | SKILL.md 格式、加载层级、plugin、MCP 接入 |
| [hooks 机制](./docs/zh/hooks.md) | 五个生命周期事件点执行 shell 命令 |
| [AGENTS.md 机制](./docs/zh/agents-md.md) | 项目规范怎么加载、覆盖、自定义来源 |

## 参与开发

运行 `pnpm typecheck` 和 `pnpm test`。提交前阅读[贡献指南](./CONTRIBUTING.md)和[工程约定](./AGENTS.md)。

## 来源与许可

X Code 独立维护，源自 [Step Code](https://github.com/stepfun-ai/Step-Code) 的 `step-code-explore` 分支，终端界面使用 pi-tui。与 Apple Xcode 无关。采用 [MIT 许可证](./LICENSE)。
