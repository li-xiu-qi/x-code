import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { AgentDefinition } from './types.js';

const MIN_PROMPT_LEN = 20;

/** 内置角色。general = 全能（工具全集，运行时剔除 spawn_agent）；explore = 只读；claude-code = 外部 Claude Code CLI。maxSteps 留空 → 用 config 全局默认。 */
const BUILTIN_AGENTS: AgentDefinition[] = [
  {
    name: 'general',
    description: '通用子 agent：能读写文件、执行命令、搜索。适合把一段相对独立、需要动手改动的子任务整体委派出去。',
    whenToUse: '需要实际动手的子任务——改代码、跑构建测试、多步实现。任务范围清晰、能独立完成时优先派它。',
    tools: undefined, // 全部工具（除 spawn_agent，运行时强制剔除）
    systemPrompt: '按派单目标和权限完成子任务，主任务可能只能收到你的最终答复。按指定格式直接交付，短答无需扩写。涉及实际操作时，说明影响判断的结果、验证和未完成项。缺少关键材料时在授权内核实，仍缺失则指出影响，不编造。',
  },
  {
    name: 'explore',
    description: '只读探索子 agent：搜索代码库、读文件、联网查资料，汇总发现。不修改任何文件，适合调查/定位/资料收集。',
    whenToUse: '需要大范围检索或彻底调查时——搞清楚某个机制怎么实现、定位问题出在哪、收集资料。多个独立问题可以同一轮派多个，它们会并行跑。',
    tools: ['read_file', 'read_media', 'list_dir', 'glob', 'grep', 'web_search', 'web_extract', 'web_image_search', 'skill'],
    omitAgentsMd: true,
    systemPrompt: '只读调查，不修改文件或执行命令。围绕派单问题按要求返回结果。需要复核时附相关位置或来源，区分证据与推断。查无结果时说明检索范围，不把缺少证据当作不存在。',
  },
  {
    name: 'antigravity',
    description: '外部 Antigravity CLI，使用 agy acp 执行一次性任务。',
    whenToUse: '需要独立分析或对照意见时。需已安装并登录 agy，权限请求会被拒绝。',
    tools: [],
    omitAgentsMd: true,
    systemPrompt: '使用外部 ACP 会话完成独立任务。',
  },
  {
    name: 'claude-code',
    description: '外部 Claude Code CLI：spawn Claude Code 子进程执行一次性任务。',
    whenToUse: '仅分析所给材料，工具已禁用。',
    tools: [],
    omitAgentsMd: true,
    systemPrompt: `你是被主 agent 派生的外部 Claude Code 子 agent。\n主 agent 通过 spawn_agent(subagent_type='claude-code') 启动你作为独立进程运行。`,
  },
  {
    name: 'codex',
    description: '外部 Codex CLI：spawn Codex app-server 子进程执行一次性任务（JSON-RPC stdio 协议）。',
    whenToUse: '需要独立只读复核时。需本地安装 codex CLI。',
    tools: [],
    omitAgentsMd: true,
    systemPrompt: `你是被主 agent 派生的外部 Codex 子 agent。\n主 agent 通过 spawn_agent(subagent_type='codex') 启动你作为独立进程运行。`,
  },
];

/** 解析一份 agent markdown（YAML frontmatter + 正文）。非法返回 null。 */
export function parseAgentMarkdown(content: string, fallbackName: string): AgentDefinition | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (m === null) return null;
  let fm: Record<string, unknown>;
  try {
    fm = (parseYaml(m[1]!) as Record<string, unknown>) ?? {};
  } catch {
    return null;
  }
  const body = (m[2] ?? '').trim();
  const name = typeof fm['name'] === 'string' && fm['name'].length > 0 ? fm['name'] : fallbackName;
  const description = typeof fm['description'] === 'string' ? fm['description'] : '';
  if (name.length === 0 || description.length === 0 || body.length < MIN_PROMPT_LEN) {
    return null; // 缺 name/description 或正文过短 → 视为非 agent 文件，跳过
  }
  const toolsRaw = fm['tools'];
  const tools = Array.isArray(toolsRaw) ? toolsRaw.map(String) : undefined;
  // whenToUse 兼容驼峰与蛇形两种写法（蛇形与 skill 的 when_to_use 命名习惯对齐）
  const whenToUseRaw = fm['whenToUse'] ?? fm['when_to_use'];
  const whenToUse =
    typeof whenToUseRaw === 'string' && whenToUseRaw.trim().length > 0
      ? whenToUseRaw.trim()
      : undefined;
  // maxSteps 未配或非法 → undefined，交给 config 全局默认兜底
  const maxSteps =
    typeof fm['maxSteps'] === 'number' && fm['maxSteps'] > 0 ? fm['maxSteps'] : undefined;
  const skillsRaw = fm['skills'];
  const skills = Array.isArray(skillsRaw) ? skillsRaw.map(String) : undefined;
  const disabledSkillsRaw = fm['disabledSkills'] ?? fm['disabled_skills'];
  const disabledSkills = Array.isArray(disabledSkillsRaw) ? disabledSkillsRaw.map(String) : undefined;
  // standby：缺省 false（一次性用完即归档）。配 true 进待命，30 分钟无活动自动归档。
  // 之前这里漏了解析，模板写 standby: true 永远不生效（runner 读的是 undefined）。
  const standby = fm['standby'] === true;
  // omitAgentsMd：缺省 false（加载 AGENTS.md）。配 true 跳过注入，适合只读/外部 CLI 角色。
  const omitAgentsMd = fm['omitAgentsMd'] === true;
  return {
    name,
    description,
    whenToUse,
    tools,
    model: typeof fm['model'] === 'string' ? fm['model'] : undefined,
    maxSteps,
    skills,
    disabledSkills,
    standby,
    omitAgentsMd,
    systemPrompt: body,
  };
}

function loadAgentsFromDir(dir: string): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  const out: AgentDefinition[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.md')) continue;
    try {
      const def = parseAgentMarkdown(readFileSync(join(dir, file), 'utf8'), file.replace(/\.md$/, ''));
      if (def !== null) out.push(def);
    } catch {
      // 跳过损坏文件
    }
  }
  return out;
}

/**
 * 从指定路径加载单个 agent 模板，返回 AgentDefinition。
 * 与 loadAgentsFromDir 的区别：不扫目录，只读一个文件；失败时返回 null 而非跳过，
 * 调用方需要区分「文件不存在/解析失败」与「目录里没有这个角色」。
 */
export function loadAgentFile(filePath: string): AgentDefinition | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const fallbackName = filePath.replace(/^.*[\\/]/, '').replace(/\.md$/, '');
    return parseAgentMarkdown(raw, fallbackName);
  } catch {
    return null;
  }
}
export function buildAgentRegistry(cwd: string): Map<string, AgentDefinition> {
  const registry = new Map<string, AgentDefinition>();
  for (const def of BUILTIN_AGENTS) registry.set(def.name, def);
  for (const def of loadAgentsFromDir(join(homedir(), '.step-code', 'agents'))) {
    registry.set(def.name, def);
  }
  for (const def of loadAgentsFromDir(join(cwd, '.step-code', 'agents'))) {
    registry.set(def.name, def);
  }
  return registry;
}

/** 插件 agent 来源：id + 该插件贡献的 agent 目录列表。 */
export interface PluginAgentSource {
  id: string;
  agentDirs: string[];
}

/**
 * 把 plugin agents 合入已有注册表：注册名加 `<pluginId>:` 前缀，同名后者覆盖。
 * 抽成独立函数是为了让 `/agents reload` 与启动走同一条路——此前 reload 只调
 * buildAgentRegistry，plugin 角色会在 reload 后集体消失直到重启。
 */
export function mergePluginAgents(
  registry: Map<string, AgentDefinition>,
  plugins: PluginAgentSource[],
): void {
  for (const plugin of plugins) {
    for (const dir of plugin.agentDirs) {
      if (!existsSync(dir)) continue;
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.md')) continue;
        try {
          const def = parseAgentMarkdown(readFileSync(join(dir, file), 'utf8'), file.replace(/\.md$/, ''));
          if (def !== null) registry.set(`${plugin.id}:${def.name}`, def);
        } catch {
          // 损坏文件跳过
        }
      }
    }
  }
}

/**
 * agent 模板根目录的指纹：每个已发现 *.md 的「路径:mtime」排序拼接。
 * 与 buildAgentRegistry 的扫描根保持一致（含 plugin agentDirs，纯变更检测）：
 * 新增/删除/改名模板改变列表，编辑 *.md 改变 mtime。用作 reload 的失效信号——
 * 走「缓存 + 失效 + 用到时全量重扫」，指纹比对替代 watcher（与 skill 同一套机制）。
 */
export function fingerprintAgentRoots(cwd: string, plugins: PluginAgentSource[] = []): string {
  const roots: string[] = [
    join(homedir(), '.step-code', 'agents'),
    join(cwd, '.step-code', 'agents'),
  ];
  for (const plugin of plugins) {
    for (const dir of plugin.agentDirs) roots.push(dir);
  }
  const parts: string[] = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue; // 根目录不存在：等同空
    }
    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue;
      const md = join(root, entry);
      try {
        parts.push(`${md}:${statSync(md).mtimeMs}`);
      } catch {
        // 无对应文件的条目与发现逻辑一致地忽略
      }
    }
  }
  return parts.sort().join('\n');
}
