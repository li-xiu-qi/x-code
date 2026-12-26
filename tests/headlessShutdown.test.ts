import { describe, expect, it, vi } from 'vitest';
import { finishHeadless } from '../src/headlessShutdown.js';

describe('headless shutdown', () => {
  it('bounds a stuck MCP close and terminates the remaining servers', async () => {
    const killAllSync = vi.fn();
    const mcp = { closeAll: () => new Promise<void>(() => {}), killAllSync };
    const result = await Promise.race([
      finishHeadless(mcp, 30).then(() => 'finished'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(result).toBe('finished');
    expect(killAllSync).toHaveBeenCalledOnce();
  });

  it('does not kill servers after a clean close', async () => {
    const killAllSync = vi.fn();
    await finishHeadless({ closeAll: async () => {}, killAllSync }, 1000);
    expect(killAllSync).not.toHaveBeenCalled();
  });

  it('resolves without uncaught errors when stdout/stderr emit async EPIPE after write', async () => {
    const onUncaught = vi.fn();
    process.on('uncaughtException', onUncaught);
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: unknown, ...rest: unknown[]) => {
      const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
      setImmediate(() => {
        process.stdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
        cb?.();
      });
      return true;
    }) as typeof process.stdout.write);
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(((_chunk: unknown, ...rest: unknown[]) => {
      const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
      setImmediate(() => {
        process.stderr.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
        cb?.();
      });
      return true;
    }) as typeof process.stderr.write);
    try {
      await finishHeadless({ closeAll: async () => {}, killAllSync: () => {} }, 500);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onUncaught).not.toHaveBeenCalled();
    } finally {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
      process.off('uncaughtException', onUncaught);
    }
  });

  it('still resolves via timeout when a broken stream never invokes the write callback', async () => {
    const onUncaught = vi.fn();
    process.on('uncaughtException', onUncaught);
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation((() => {
      setImmediate(() => {
        process.stdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EIO' }));
      });
      return true;
    }) as typeof process.stdout.write);
    try {
      await expect(finishHeadless({ closeAll: async () => {}, killAllSync: () => {} }, 60)).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onUncaught).not.toHaveBeenCalled();
    } finally {
      stdoutWrite.mockRestore();
      process.off('uncaughtException', onUncaught);
    }
  });
});
