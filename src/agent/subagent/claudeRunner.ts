import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { terminateProcTree } from '../background/manager.js';
import type { ExternalAgentConfig } from './externalRunner.js';
import type { SubagentResult } from './types.js';

function failure(summary: string, cause?: unknown): SubagentResult {
  return { summary, isError: true, stopReason: 'error', cause };
}

function message(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(message).filter(Boolean).join('\n');
  if (value && typeof value === 'object' && 'message' in value && typeof value.message === 'string') {
    return value.message.trim();
  }
  return '';
}

function parseLine(line: string): SubagentResult | undefined {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    // CLI wrappers can print banners alongside NDJSON. Only a result can establish success.
    return;
  }
  if (event?.type !== 'result' && event?.type !== 'error') return;
  const text = typeof event.result === 'string' ? event.result : '';
  const detail = message(event.errors) || message(event.error);
  if (event.type === 'error' || (event.is_error !== undefined && event.is_error !== false)
      || (event.subtype !== undefined && event.subtype !== 'success') || detail) {
    return failure(`Claude Code: ${detail || message(event.message) || text || message(event.subtype) || 'error'}`);
  }
  if (!text.trim()) return failure('Claude Code: empty result');
  if (event.stop_reason === 'max_tokens') {
    return { summary: text, isError: true, stopReason: 'max-tokens' };
  }
  return { summary: text, isError: false, stopReason: 'completed' };
}

export async function runClaude(
  config: ExternalAgentConfig,
  task: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<SubagentResult> {
  const aborted: SubagentResult = { summary: 'Claude Code aborted', isError: true, stopReason: 'aborted' };
  if (signal?.aborted) return aborted;

  const args = config.promptVia === 'arg' ? [...config.args, task] : config.args;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(config.command, args, {
      cwd, env: config.env ?? {}, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32',
    });
  } catch (err) {
    return failure(`Claude Code: ${String(err)}`, err);
  }

  return new Promise<SubagentResult>((resolve) => {
    let pending = '';
    let stderr = '';
    let result: SubagentResult | undefined;
    let stopping: SubagentResult | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let fallback: NodeJS.Timeout | undefined;
    let settled = false;
    const timeoutMs = config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : 300_000;
    const deadline = setTimeout(() => stop(failure(`Claude Code timed out after ${timeoutMs}ms`)), timeoutMs);

    function finish(outcome: SubagentResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(escalation);
      clearTimeout(fallback);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    }

    function stop(outcome: SubagentResult): void {
      if (settled || stopping) return;
      stopping = outcome;
      terminateProcTree(child, 'SIGTERM');
      escalation = setTimeout(() => {
        terminateProcTree(child, 'SIGKILL');
        // A descendant can retain the pipe handles even after the CLI exits.
        fallback = setTimeout(() => {
          child.kill('SIGKILL');
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(outcome);
        }, 1000);
      }, config.disposeGraceMs ?? 3000);
    }

    function onAbort(): void { stop(aborted); }
    function onError(err: Error): void {
      const outcome = failure(`Claude Code: ${err.message}`, err);
      if (child.pid === undefined) finish(stopping ?? outcome);
      else stop(outcome);
    }

    child.on('error', onError);
    child.stdin.on('error', onError);
    child.stdout.on('error', onError);
    child.stderr.on('error', onError);
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping) return;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) result = parseLine(line) ?? result;
      if (pending.length > 8 * 1024 * 1024) stop(failure('Claude Code: stream-json line too long'));
    });
    child.once('close', (code, exitSignal) => {
      if (stopping) return finish(stopping);
      result = parseLine(pending) ?? result;
      if (result?.isError) return finish(result);
      const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
      if (code !== 0) return finish(failure(`Claude Code exited (${exitSignal ?? code})${detail}`));
      finish(result ?? failure(`Claude Code: missing stream-json result${detail}`));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else child.stdin.end(config.promptVia === 'arg' ? undefined : task);
  });
}
