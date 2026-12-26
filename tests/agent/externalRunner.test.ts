import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXTERNAL_AGENTS, externalEnv, runExternalAgent } from '../../src/agent/subagent/externalRunner.js';

it('drops host credentials, IPC tokens and runtime preloads', () => {
  const env = externalEnv({ STEP_CODE_API_KEY: 'private', NODE_OPTIONS: '--require bad', IPC_TOKEN: 'secret', LANG: 'C' });
  expect(env.LANG).toBe('C');
  expect(env.STEP_CODE_API_KEY).toBeUndefined();
  expect(env.NODE_OPTIONS).toBeUndefined();
  expect(env.IPC_TOKEN).toBeUndefined();
});

it('preserves existing AGY proxy settings without leaking credentials to children', () => {
  const network = { HTTP_PROXY: 'http://127.0.0.1:8000', HTTPS_PROXY: 'http://localhost:8000', NO_PROXY: 'localhost,10.0.0.0/8' };
  expect(externalEnv(network, 'agy-acp')).toMatchObject(network);
  expect(externalEnv(network, 'codex').HTTPS_PROXY).toBeUndefined();
  for (const url of ['http://user:pass@localhost', 'http://localhost/?token=secret', 'invalid']) {
    expect(() => externalEnv({ ...network, HTTPS_PROXY: url }, 'agy-acp')).toThrow('AGY');
  }
});

it('rejects cancelled tasks before starting any driver', async () => {
  for (const config of Object.values(EXTERNAL_AGENTS)) {
    const result = await runExternalAgent(config, 'test', process.cwd(), AbortSignal.abort());
    expect(result).toMatchObject({ isError: true, summary: '任务已取消。' });
  }
});

it.each(['cancel', 'timeout'])('reaps a running child on %s', { timeout: 15000 }, async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), 'external-stop-'));
  dirs.push(dir);
  const controller = new AbortController();
  const work = runExternalAgent({
    command: process.execPath, driver: 'claude-stream-json', promptVia: 'stdin',
    args: ['-e', "require('node:fs').writeFileSync('pid', String(process.pid)); setTimeout(() => {}, 9000)"],
    timeoutMs: mode === 'timeout' ? 2000 : 7000, disposeGraceMs: 100,
  }, 'fixture', dir, controller.signal);
  let pid = 0;
  for (let i = 0; i < 80 && !pid; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    pid = Number(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''));
  }
  if (mode === 'cancel') controller.abort();
  const result = await work;
  expect(pid).toBeGreaterThan(0);
  expect(result.isError).toBe(true);
  expect(result.summary).toContain(mode === 'timeout' ? '超时' : '取消');
  expect(() => process.kill(pid, 0)).toThrow();
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })));
});

describe('外部 Codex 真实进程收束', () => {
  it('子进程在 turn/start 后退出，调用方及时返回错误而不是悬挂', { timeout: 10_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-close-'));
    dirs.push(dir);
    const script = join(dir, 'fake-codex.mjs');
    const fake = `
      let buffer = '';
      const send = (id, result, exit = false) => {
        const line = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n';
        if (exit) process.stdout.write(line, () => process.exit(0));
        else process.stdout.write(line);
      };
      process.stdin.on('data', (chunk) => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf('\\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send(msg.id, {});
          else if (msg.method === 'thread/start') send(msg.id, { thread: { id: 'thread-real' } });
          else if (msg.method === 'turn/start') send(msg.id, { turn: { id: 'turn-real' } }, true);
        }
      });
    `;
    await writeFile(script, fake, 'utf8');
    const executable = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    if (process.platform === 'win32') {
      await writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    } else {
      await writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
      await chmod(executable, 0o755);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    try {
      const result = await runExternalAgent({
        command: 'codex',
        args: [],
        promptVia: 'stdin',
        driver: 'codex',
        env: { PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
        disposeGraceMs: 100,
      }, 'do work', process.cwd(), controller.signal);
      expect(result.isError).toBe(true);
      expect(result.summary).toMatch(/closed|transport|执行失败/);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('Codex 正常完成后的进程清理', () => {
  it('app-server 不主动退出时也会关闭 stdin 并终止进程树', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-normal-close-'));
    dirs.push(dir);
    const pidFile = join(dir, 'pid.txt');
    const endFile = join(dir, 'stdin-ended.txt');
    const script = join(dir, 'fake-codex.mjs');
    const fake = `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      let buffer = '';
      const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
      const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
      process.stdin.on('end', () => fs.writeFileSync(${JSON.stringify(endFile)}, 'yes'));
      process.stdin.on('data', (chunk) => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf('\\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send(msg.id, {});
          else if (msg.method === 'thread/start') send(msg.id, { thread: { id: 'thread-real' } });
          else if (msg.method === 'turn/start') {
            send(msg.id, { turn: { id: 'turn-real' } });
            notify('item/completed', { threadId: 'thread-real', turnId: 'turn-real', item: { type: 'agentMessage', phase: 'final_answer', text: 'done' } });
            notify('turn/completed', { threadId: 'thread-real', turn: { id: 'turn-real', status: 'completed' } });
            setInterval(() => {}, 1000);
          }
        }
      });
    `;
    await writeFile(script, fake, 'utf8');
    const executable = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    if (process.platform === 'win32') {
      await writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    } else {
      await writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
      await chmod(executable, 0o755);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    try {
      const result = await runExternalAgent({
        command: 'codex', args: [], promptVia: 'stdin', driver: 'codex',
        env: { PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` }, disposeGraceMs: 50,
      }, 'do work', process.cwd(), controller.signal);
      expect(result.isError).toBe(false);
      expect(result.summary).toBe('done');
      // 返回结果就意味着清理已经完成，不能给调用方留下一段竞争窗口。
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await readFile(endFile, 'utf8')).toBe('yes');
    } finally {
      clearTimeout(timer);
      // 断言失败也不能把永久 setInterval 的测试进程留在机器上。只按本用例写出的 PID 清理。
      const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
      if (Number.isInteger(pid) && pid > 0) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        if (alive) {
          if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
          else {
            try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
          }
        }
      }
    }
  });
});
