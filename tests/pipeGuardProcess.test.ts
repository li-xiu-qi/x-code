/**
 * 非交互与 ACP 模式断管保护的进程级集成测试。
 *
 * 全部子进程只用自身句柄收尾（child.kill / stdin.end），诊断与 HOME 目录全部隔离到临时目录，
 * 模型走本进程内起的 127.0.0.1 假 OpenAI SSE 服务，不需要真实 API Key，也不访问外网。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoRoot, 'dist', 'main.js');

const tempDirs: string[] = [];

function makeWorkspace(port: number): { workspace: string; diagDir: string } {
  const workspace = mkdtempSync(join(tmpdir(), 'step-pipe-proc-'));
  tempDirs.push(workspace);
  const configDir = join(workspace, '.step-code');
  const diagDir = join(workspace, 'diag');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(diagDir, { recursive: true });
  writeFileSync(join(configDir, 'config.toml'), [
    'provider = "openai"',
    'model = "fixture"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    '[models.fixture]',
    'model = "fixture-model"',
    '',
  ].join('\n'), 'utf8');
  return { workspace, diagDir };
}

function childEnv(workspace: string, diagDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: workspace,
    USERPROFILE: workspace,
    STEP_CODE_DIAG_DIR: diagDir,
    STEP_CODE_ACP_SESSION_DIR: join(workspace, 'acp-sessions'),
    STEP_CODE_MAX_HEAP_MB: '512',
    STEPCODE_DISABLE_UPDATE_CHECK: '1',
    STEP_CODE_API_KEY: 'fixture-key',
    OPENAI_API_KEY: 'fixture-key',
    ANTHROPIC_API_KEY: undefined,
    STEP_CODE_PROVIDER: undefined,
    STEP_CODE_BASE_URL: undefined,
    STEP_CODE_MODEL: undefined,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    NO_PROXY: '*',
    no_proxy: '*',
    NODE_USE_ENV_PROXY: '0',
    NODE_OPTIONS: '',
    VITEST: undefined,
    VITEST_WORKER_ID: undefined,
  };
}

function spawnChild(args: string[], env: NodeJS.ProcessEnv, cwd: string): {
  child: ChildProcess;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderrText: () => string;
} {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  // 子进程提前死亡或我们主动销毁父端句柄时，父端这些管道也可能收到 EPIPE：挂空监听防测试进程自身崩掉。
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, closed, stderrText: () => stderr };
}

async function stopOwnChild(child: ChildProcess, closed: Promise<unknown>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
  await closed;
}

function readLifecycle(diagDir: string): Array<Record<string, unknown>> {
  const file = join(diagDir, 'lifecycle.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
      res.write(frame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture answer part 1 ' }, finish_reason: null }] }));
      // 第二帧稍延后：留出「流式中途下游关管道」窗口，让 finishHeadless 前的输出也落在断管之后。
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write(frame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: 'part 2' }, finish_reason: null }] }));
        res.write(frame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 } }));
        res.write('data: [DONE]\n\n');
        res.end();
      }, 200);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  server?.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe.skipIf(!existsSync(entry))('pipe guard process integration (dist/main.js)', () => {
  it('-p closes stdout pipe immediately: exits 0 and records clean lifecycle exit', async () => {
    const { workspace, diagDir } = makeWorkspace(port);
    const { child, closed } = spawnChild(['-p', 'say hi'], childEnv(workspace, diagDir), workspace);
    try {
      child.stdout!.destroy();
      const result = await closed;
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      const records = readLifecycle(diagDir);
      expect(records.some((r) => r.ev === 'start' && r.pid === child.pid)).toBe(true);
      expect(records.some((r) => r.ev === 'exit' && r.pid === child.pid && r.code === 0)).toBe(true);
    } finally {
      await stopOwnChild(child, closed);
    }
  }, 30_000);

  it('-p closes both stdout and stderr pipes mid-run: still exits with business code 0', async () => {
    const { workspace, diagDir } = makeWorkspace(port);
    const { child, closed } = spawnChild(['-p', 'say hi'], childEnv(workspace, diagDir), workspace);
    try {
      // 等收到首段流式正文后再同时关闭两条管道，覆盖流式输出 + resume 提示 + finishHeadless 全程。
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for first stdout chunk')), 15_000);
        child.stdout!.once('data', () => { clearTimeout(timer); resolve(); });
      });
      child.stdout!.destroy();
      child.stderr!.destroy();
      const result = await closed;
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      const records = readLifecycle(diagDir);
      expect(records.some((r) => r.ev === 'exit' && r.pid === child.pid && r.code === 0)).toBe(true);
    } finally {
      await stopOwnChild(child, closed);
    }
  }, 30_000);

  it('--acp survives stdout EPIPE and exits 0 gracefully when stdin later closes', async () => {
    const { workspace, diagDir } = makeWorkspace(port);
    const { child, closed, stderrText } = spawnChild(['--acp'], childEnv(workspace, diagDir), workspace);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`ACP startup timed out: ${stderrText()}`)), 15_000);
        child.stderr!.on('data', () => {
          if (stderrText().includes('server started')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      child.stdout!.destroy();
      for (let i = 1; i <= 30; i++) {
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }) + '\n');
      }
      // 留出窗口让 stdout EPIPE 触发：未保护的进程会在这 500ms 内以退出码 1 死亡。
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();

      child.stdin!.end();
      const result = await closed;
      expect(result.code).toBe(0);
      const records = readLifecycle(diagDir);
      expect(records.some((r) => r.ev === 'exit' && r.pid === child.pid && r.code === 0)).toBe(true);
      expect(records.some((r) => r.ev === 'prev-ungraceful')).toBe(false);
    } finally {
      await stopOwnChild(child, closed);
    }
  }, 30_000);
});
