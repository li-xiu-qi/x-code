import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { guardPipeOutput, installStdioPipeGuard, isBrokenPipeError } from '../src/pipeGuard.js';

/** 模拟下游提前关管道：write 被调用后异步 emit error（可选同时回调）。 */
function customWriteStream(code: string, invokeCallback = true): Writable {
  const stream = new Writable({ write(_c, _e, cb) { cb(); } });
  stream.write = (function (...args: unknown[]) {
    const cb = args.find((a) => typeof a === 'function') as (() => void) | undefined;
    setImmediate(() => {
      stream.emit('error', Object.assign(new Error(`simulated ${code}`), { code }));
      if (invokeCallback) cb?.();
    });
    return true;
  }) as typeof stream.write;
  return stream;
}

describe('pipeGuard', () => {
  it('recognizes broken-pipe error codes only', () => {
    expect(isBrokenPipeError(Object.assign(new Error('x'), { code: 'EPIPE' }))).toBe(true);
    expect(isBrokenPipeError(Object.assign(new Error('x'), { code: 'EIO' }))).toBe(true);
    expect(isBrokenPipeError(Object.assign(new Error('x'), { code: 'ENOTCONN' }))).toBe(true);
    expect(isBrokenPipeError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isBrokenPipeError(new Error('plain'))).toBe(false);
    expect(isBrokenPipeError(null)).toBe(false);
    expect(isBrokenPipeError(undefined)).toBe(false);
  });

  it.each(['EPIPE', 'EIO', 'ENOTCONN'])('swallows async %s from stdout and subsequent write errors', async (code) => {
    const onUncaught = vi.fn();
    process.on('uncaughtException', onUncaught);
    const stream = customWriteStream(code);
    const isBroken = guardPipeOutput(stream);
    try {
      expect(isBroken()).toBe(false);
      stream.write('chunk-1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(isBroken()).toBe(true);
      // 断管后流内部通常已 destroyed，后续写入常抛 ERR_STREAM_DESTROYED：同样必须被吞掉
      expect(() => stream.emit('error', Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }))).not.toThrow();
      stream.write('chunk-2');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUncaught).not.toHaveBeenCalled();
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('is idempotent per stream and invokes onBroken only once', () => {
    const stream = new Writable({ write(_c, _e, cb) { cb(); } });
    const onBroken = vi.fn();
    const before = stream.listenerCount('error');
    const first = guardPipeOutput(stream, { onBroken });
    const second = guardPipeOutput(stream, { onBroken });
    expect(second).toBe(first);
    expect(stream.listenerCount('error')).toBe(before + 1);
    stream.emit('error', Object.assign(new Error('a'), { code: 'EPIPE' }));
    stream.emit('error', Object.assign(new Error('b'), { code: 'EPIPE' }));
    expect(onBroken).toHaveBeenCalledTimes(1);
  });

  it('never lets any stderr error escape when swallowAll is set', () => {
    const stream = new Writable({ write(_c, _e, cb) { cb(); } });
    const isBroken = guardPipeOutput(stream, { swallowAll: true });
    expect(() => stream.emit('error', new Error('non pipe stderr failure'))).not.toThrow();
    expect(() => stream.emit('error', Object.assign(new Error('epipe'), { code: 'EPIPE' }))).not.toThrow();
    expect(isBroken()).toBe(true);
  });

  it('installStdioPipeGuard is idempotent on process stdio streams', () => {
    const a = installStdioPipeGuard();
    const b = installStdioPipeGuard();
    expect(b.isStdoutBroken).toBe(a.isStdoutBroken);
    expect(b.isStderrBroken).toBe(a.isStderrBroken);
    expect(a.isStdoutBroken()).toBe(false);
  });
});
