/**
 * 外部 CLI Agent 驱动：spawn Claude Code / Codex 等外部 coding CLI 作为子 agent。
 *
 * - Claude Code：spawn CLI + 解析 stream-json 输出（claude-stream-json driver）
 * - Codex：spawn codex app-server + JSON-RPC 2.0 协议对话（codex driver）
 */

import { runAgy } from './agyWire.js';
import { runClaude } from './claudeRunner.js';
import { spawn, type ChildProcess } from 'node:child_process';
import type { SubagentResult } from './types.js';
import { CodexAppServerWire } from './codexWire.js';
import { terminateProcTree } from '../background/manager.js';

/** 外部 agent 驱动方式。 */
type ExternalDriver = 'claude-stream-json' | 'codex' | 'agy-acp';

/** 外部 agent 配置。 */
export interface ExternalAgentConfig {
  /** CLI 命令名（从 PATH 解析）。 */
  command: string;
  /** 固定参数（不含 prompt）。仅 simple driver 使用。 */
  args: string[];
  /** prompt 传入方式：arg = 最后一个参数；stdin = 写入 stdin。 */
  promptVia: 'arg' | 'stdin';
  /** 驱动方式：claude-stream-json = spawn+解析；codex = JSON-RPC 协议。 */
  driver: ExternalDriver;
  /** 额外环境变量。 */
  env?: Record<string, string>;
  /** 进程清理超时（ms），超时后 SIGKILL。 */
  disposeGraceMs?: number;
  timeoutMs?: number;
}

/** 内置外部 agent 配置。 */
export const EXTERNAL_AGENTS: Record<string, ExternalAgentConfig> = {
  antigravity: { command: 'agy', args: ['acp'], promptVia: 'stdin', driver: 'agy-acp' },
  'claude-code': {
    command: 'claude',
    args: ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--no-session-persistence'],
    promptVia: 'stdin',
    driver: 'claude-stream-json',
    disposeGraceMs: 5000,
  },
  'codex': {
    command: 'codex',
    args: [],
    promptVia: 'stdin',
    driver: 'codex',
    disposeGraceMs: 5000,
  },
};

// Only the child CLI's own login/config may determine its account.
// Never forward parent model credentials, host IPC tokens or runtime preloads.
function proxyEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function externalEnv(overrides: NodeJS.ProcessEnv = {}, driver?: ExternalDriver): Record<string, string> {
  const result: Record<string, string> = {};
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|HOMEDRIVE|HOMEPATH|LANG|LC_ALL|USER|USERNAME|SHELL|TERM|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME)$/i;
  for (const source of [process.env, overrides]) {
    for (const [key, value] of Object.entries(source)) {
      if (!value) continue;
      const name = process.platform === 'win32' ? key.toUpperCase() : key;
      // Preserve agy's existing host network settings without passing credential-bearing URLs.
      if (driver === 'agy-acp' && /^(http|https|no)_proxy$/i.test(key)) {
        if (/^no_proxy$/i.test(key) ? !/[@/?#]/.test(value.replace(/\/\d+/g, '')) : proxyEndpoint(value)) {
          result[name] = value;
        } else {
          throw new Error('AGY 网络配置含凭证或格式不受支持，已停止派单。');
        }
      } else if (allowed.test(key)) result[name] = value;
    }
  }
  if (process.platform === 'win32') result.NoDefaultCurrentDirectoryInExePath = '1';
  return result;
}

// ─── Codex JSON-RPC 驱动 ────────────────────────────────────────────────────

/** 等待 stdio 也已关闭的 close；只有 exitCode 时管道与孙进程仍可能没收束。 */
function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const exited = child.exitCode !== null || child.signalCode !== null;
  const stdioClosed = (child.stdout === null || child.stdout.destroyed) && (child.stderr === null || child.stderr.destroyed);
  if (exited && stdioClosed) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout;
    const done = (closed: boolean): void => {
      clearTimeout(timer);
      child.removeListener('close', onClose);
      resolve(closed);
    };
    const onClose = (): void => done(true);
    timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    child.once('close', onClose);
  });
}

/** Windows 的 taskkill 必须等到执行结束；spawn 后立即返回会留下根进程先退出的竞态。 */
async function terminateWindowsTreeAndWait(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (process.platform !== 'win32' || child.pid === undefined) return;
  await new Promise<void>((resolve) => {
    let killer: ChildProcess;
    try {
      killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      resolve();
      return;
    }
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { killer.kill('SIGKILL'); } catch { /* 已退出 */ }
      done();
    }, timeoutMs);
    timer.unref?.();
    killer.once('error', done);
    killer.once('close', done);
  });
}

/** 正常结束与中断共用同一条清理路径；返回 false 时调用方不能把结果伪装成完整成功。 */
async function disposeCodexChild(child: ChildProcess, graceMs: number): Promise<boolean> {
  const endStdin = (): void => {
    try { child.stdin?.end(); } catch { /* 进程可能已退出 */ }
  };
  // 先发起 stdin 关闭，让服务器有机会走正常收尾；随后终止整棵树并等待 taskkill 完成。
  // 整段清理共享一个截止线，不能每阶段各自等待 5s，叠加成调用方不可控的长阻塞。
  const deadline = Date.now() + Math.max(graceMs + 250, 8_000);
  const remaining = (): number => Math.max(1, deadline - Date.now());
  endStdin();
  // stdin 关闭就是让孩子自己收尾的信号，但 SIGTERM 若在同一 tick 发出，孩子往往还没读到
  // EOF 就被杀掉（POSIX 上尤其明显）——表现为「关了 stdin 却从没看到收尾」。给一个独立
  // 小窗口观察它是否自行退出：这一步只是等 EOF 事件，成本固定，不占进程自身的宽限期。
  if (await waitForChildClose(child, Math.min(500, Math.max(graceMs, 250)))) return true;
  if (process.platform === 'win32') await terminateWindowsTreeAndWait(child, remaining());
  else terminateProcTree(child, 'SIGTERM');
  if (await waitForChildClose(child, Math.min(3_000, remaining()))) return true;
  if (Date.now() >= deadline) return false;
  terminateProcTree(child, 'SIGKILL');
  await terminateWindowsTreeAndWait(child, remaining());
  return waitForChildClose(child, remaining());
}

/** 驱动 Codex app-server：spawn + JSON-RPC 协议对话。 */
async function runCodex(
  config: ExternalAgentConfig,
  task: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<SubagentResult> {
  const disposeGrace = config.disposeGraceMs ?? 3000;

  return new Promise<SubagentResult>((resolve) => {
    let settled = false;
    const settle = (result: SubagentResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      const argv = process.platform === 'win32'
        ? ['cmd.exe', '/d', '/s', '/c', 'codex', 'app-server', '--stdio']
        : ['codex', 'app-server', '--stdio'];
      child = spawn(argv[0]!, argv.slice(1), { cwd, env: config.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (e: any) {
      settle({ summary: `无法启动 Codex app-server：${e.message}`, isError: true, cause: e });
      return;
    }

    if (child.stdin === null || child.stdout === null) {
      settle({ summary: 'Codex app-server stdio 不可用', isError: true });
      return;
    }

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-1000); });

    child.stdin.on('error', () => wire.close());
    const wire = new CodexAppServerWire(child.stdout, child.stdin);
    // 进程级退出也要收束当前 turn：有些退出路径不一定先给 stdout 'end'。
    child.on('error', () => wire.close());
    child.on('close', () => wire.close());
    const ac = new AbortController();
    let cleanupPromise: Promise<boolean> | undefined;
    const cleanup = (): Promise<boolean> => {
      cleanupPromise ??= disposeCodexChild(child, disposeGrace);
      return cleanupPromise;
    };
    const onAbort = (): void => {
      ac.abort();
      void cleanup();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    (async () => {
      let outcome: SubagentResult = { summary: 'Codex 执行未完成。', isError: true };
      try {
        await wire.initialize(ac.signal);
        await wire.startThread(cwd, ac.signal);
        const result = await wire.runTurn(task, ac.signal);
        outcome = result.stopReason === 'aborted'
          ? { summary: 'Codex 任务被中断。', isError: true }
          : { summary: result.text, isError: false };
      } catch (e: any) {
        outcome = { summary: `Codex 执行失败：${e.message}${stderr ? '\n' + stderr.slice(-300) : ''}`, isError: true, cause: e };
      } finally {
        signal?.removeEventListener('abort', onAbort);
        wire.close();
        // 正常完成也必须清理常驻 app-server；否则每次调用都会遗留子进程和 stdio。
        const cleaned = await cleanup();
        if (!cleaned) {
          outcome = {
            summary: `${outcome.summary}\nCodex 子进程清理超时，可能存在残留进程，请检查后再继续。`,
            isError: true,
            cause: outcome.cause,
          };
        }
      }
      // 结果只能在清理完成后交付。否则调用方拿到 success 时进程仍活着，
      // 高负载下这段窗口会被放大为可见的进程泄漏与后续资源竞争。
      settle(outcome);
    })();
  });
}

// ─── 公共入口 ───────────────────────────────────────────────────────────────

/**
 * 驱动外部 CLI agent 执行一次性任务。按 driver 分发。
 */
export async function runExternalAgent(
  config: ExternalAgentConfig,
  task: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<SubagentResult> {
  if (!task.trim()) return { summary: '外部任务不能为空。', isError: true };
  if (signal?.aborted) return { summary: '任务已取消。', isError: true };
  const timeout = AbortSignal.timeout(config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : 300_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const driver = { codex: runCodex, 'claude-stream-json': runClaude, 'agy-acp': runAgy }[config.driver];
  try {
    const result = await driver({ ...config, env: externalEnv(config.env, config.driver) }, task, cwd, stop);
    if (stop.aborted) return { isError: true, summary: timeout.aborted ? '外部任务超时。' : '外部任务已取消。' };
    if (!result.summary.trim()) return { isError: true, summary: '外部执行者没有返回结果。' };
    return result;
  } catch (e) {
    return { isError: true, summary: '外部任务失败：' + (e instanceof Error ? e.message : String(e)) };
  }
}
