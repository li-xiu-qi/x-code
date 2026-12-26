import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAcpServer } from '../../src/acp/server.js';
import type { AcpRuntime } from '../../src/acp/compose.js';
import type { StepCodeConfig } from '../../src/config/config.js';
import type { ChatProvider } from '../../src/provider/types.js';

interface RunningServer {
  input: PassThrough;
  output: Writable;
  closeSpy: ReturnType<typeof vi.fn>;
  done: Promise<void>;
  onUncaught: ReturnType<typeof vi.fn>;
}

const tempDirs: string[] = [];
const servers: RunningServer[] = [];

afterEach(() => {
  for (const s of servers) {
    s.input.destroy();
    s.output.destroy();
    process.off('uncaughtException', s.onUncaught);
  }
  servers.length = 0;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function startServer(failOutputWrite?: string): RunningServer {
  const cwd = mkdtempSync(join(tmpdir(), 'step-acp-pipe-'));
  tempDirs.push(cwd);
  const input = new PassThrough();
  const output = new Writable({
    write(_chunk, _enc, cb) { cb(); },
  });
  if (failOutputWrite !== undefined) {
    const code = failOutputWrite;
    output.write = (function (_chunk: unknown, ...rest: unknown[]) {
      const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
      setImmediate(() => {
        output.emit('error', Object.assign(new Error(`simulated ${code}`), { code }));
        cb?.();
      });
      return true;
    }) as typeof output.write;
  }
  const closeSpy = vi.fn(async () => {});
  const runtime = { close: closeSpy } as unknown as AcpRuntime;
  const onUncaught = vi.fn();
  process.on('uncaughtException', onUncaught);

  const done = startAcpServer(
    { config: {} as StepCodeConfig, cwd, provider: {} as ChatProvider, runtime },
    { input, output },
  );
  const h: RunningServer = { input, output, closeSpy, done, onUncaught };
  servers.push(h);
  return h;
}

describe('ACP stream error handling', () => {
  it('treats stdin ECONNRESET like end and runs cleanup exactly once even if end/error both fire', async () => {
    const h = startServer();
    expect(() => h.input.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
    h.input.end();
    expect(() => h.input.emit('error', Object.assign(new Error('late EPIPE'), { code: 'EPIPE' }))).not.toThrow();

    await h.done;
    expect(h.closeSpy).toHaveBeenCalledTimes(1);
    expect(h.onUncaught).not.toHaveBeenCalled();
  });

  it('does not crash on a non-broken-pipe stdin error and still cleans up once', async () => {
    const h = startServer();
    expect(() => h.input.emit('error', new Error('unexpected transport failure'))).not.toThrow();
    h.input.end();

    await h.done;
    expect(h.closeSpy).toHaveBeenCalledTimes(1);
    expect(h.onUncaught).not.toHaveBeenCalled();
  });

  it('survives stdout EPIPE while writing JSON-RPC replies and shuts down cleanly on later stdin end', async () => {
    const h = startServer('EPIPE');
    h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.onUncaught).not.toHaveBeenCalled();

    h.input.end();
    await h.done;
    expect(h.closeSpy).toHaveBeenCalledTimes(1);
  });
});
