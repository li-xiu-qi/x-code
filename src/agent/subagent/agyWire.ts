import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { terminateProcTree } from '../background/manager.js';
import type { ExternalAgentConfig } from './externalRunner.js';
import type { SubagentResult } from './types.js';

function executable(command: string, env: Record<string, string>): string {
  // Windows 安装器可能只把 agy.exe 放在用户目录，当前终端的 PATH 还未刷新。
  if (process.platform === 'win32' && command === 'agy' && env.LOCALAPPDATA) {
    const local = win32.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (existsSync(local)) return local;
  }
  return command;
}

function failure(message: string): SubagentResult {
  return { isError: true, stopReason: 'error', summary: `agy ACP: ${message}` };
}

const aborted = (): SubagentResult => ({ isError: true, stopReason: 'aborted', summary: 'agy cancelled' });

export async function runAgy(
  config: ExternalAgentConfig, task: string, cwd: string, signal?: AbortSignal,
): Promise<SubagentResult> {
  if (signal?.aborted) return aborted();
  const env = config.env ?? {};
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(executable(config.command, env), ['acp'], {
      cwd, env, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32',
    });
  } catch (err) {
    return failure(String(err));
  }

  return new Promise((resolve) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let sessionId: string | undefined;
    let pending = 0;
    let answer = '';
    let stderr = '';
    let outcome: SubagentResult | undefined;
    let timer: NodeJS.Timeout;
    let closed = false;

    function finish(result: SubagentResult): void {
      if (outcome) return;
      outcome = result;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      lines.close();
      if (closed) return resolve(result);
      child.stdin.end();
      // 等待 EOF 被消费，超时再终止进程树。即使管道被后代持有也要有界返回。
      timer = setTimeout(() => {
        terminateProcTree(child, 'SIGKILL');
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          resolve(result.isError ? result : failure('process cleanup timed out'));
        }, 2000);
      }, config.disposeGraceMs ?? 500);
    }

    function send(message: object): void {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }

    function cancel(): void {
      if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
      finish(aborted());
    }

    function request(method: string, params: object): void {
      clearTimeout(timer);
      // 任务期限由 externalRunner 的 AbortSignal 控制，此处只限制握手等待。
      if (method !== 'session/prompt') {
        timer = setTimeout(() => finish(failure(`${method} timed out`)), 30_000);
      }
      send({ id: ++pending, method, params });
    }

    lines.on('line', (line) => {
      if (outcome || !line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg?.jsonrpc !== '2.0') throw new Error('invalid JSON-RPC frame');
        const { id, method, params, result, error } = msg;
        // 服务端请求有独立的 id 空间，可以与正在等待的请求同号。
        if (method !== undefined) {
          if (id !== undefined) {
            if (method === 'session/request_permission') {
              const reject = params?.options?.find((o: { kind: string }) => o.kind === 'reject_once');
              const decision = typeof reject?.optionId === 'string'
                ? { outcome: 'selected', optionId: reject.optionId }
                : { outcome: 'cancelled' };
              send({ id, result: { outcome: decision } });
            } else {
              send({ id, error: { code: -32601, message: 'Method not found' } });
            }
          } else if (method === 'session/update' && sessionId && params?.sessionId === sessionId) {
            const update = params.update;
            if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text'
                && typeof update.content.text === 'string') answer += update.content.text;
          }
          return;
        }
        if (id !== pending) return;
        if (error) return finish(failure(`${error.code}: ${error.message}`));
        if (pending === 1) {
          if (result?.protocolVersion !== 1) throw new Error('unsupported ACP version');
          request('session/new', { cwd, mcpServers: [] });
        } else if (pending === 2) {
          if (typeof result?.sessionId !== 'string' || !result.sessionId.trim()) throw new Error('missing sessionId');
          sessionId = result.sessionId;
          request('session/prompt', { sessionId, prompt: [{ type: 'text', text: task }] });
        } else {
          switch (result?.stopReason) {
            case 'end_turn':
              // agy may send an API rejection as assistant text with a normal stop.
              if (/^\s*⚠\uFE0F?\s*[A-Z][A-Z_]+\s*\(code\s+[45]\d{2}\)\s*:/u.test(answer)) {
                return finish(failure(answer.trim()));
              }
              return finish(answer.trim() ? { summary: answer, isError: false, stopReason: 'completed' }
                : failure('empty response'));
            case 'cancelled':
              return finish(aborted());
            case 'max_tokens':
              return finish({ summary: answer || 'agy max_tokens', isError: true, stopReason: 'max-tokens' });
            default:
              return finish(failure(`stopReason: ${result?.stopReason}`));
          }
        }
      } catch (err) {
        finish(failure(String(err)));
      }
    });

    const onError = (err: Error) => finish(failure(err.message));
    child.on('error', onError);
    child.stdin.on('error', onError);
    lines.on('error', onError);
    child.stderr.on('error', onError);
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    child.once('close', (code, sig) => {
      closed = true;
      clearTimeout(timer);
      if (outcome) resolve(outcome);
      else finish(failure(`unexpected exit (${sig ?? code}) ${stderr.trim()}`));
    });
    signal?.addEventListener('abort', cancel, { once: true });
    request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}
