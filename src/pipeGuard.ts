import type { Writable } from 'node:stream';

// EPIPE：下游（如 | head、提前关管道的包装进程）已关闭读端；EIO / ENOTCONN / ECONNRESET：终端或底层连接已断。
// 断管后流进入 destroyed，后续写入还会异步 emit ERR_STREAM_DESTROYED，所以监听必须常驻。
const BROKEN_PIPE_CODES = new Set(['EPIPE', 'EIO', 'ENOTCONN', 'ECONNRESET']);

const guardedStreams = new WeakMap<Writable, () => boolean>();

export function isBrokenPipeError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && BROKEN_PIPE_CODES.has(code);
}

/**
 * 给非交互输出流挂常驻 'error' 监听：吞掉断管与后续写错误，防未捕获 'error' 事件杀进程。
 * 返回「下游是否已断开」查询；swallowAll 用于 stderr（任何写错误都不能外抛）。
 * 同一 stream 幂等，只挂一个监听。
 */
export function guardPipeOutput(
  stream: Writable,
  options: { swallowAll?: boolean; onBroken?: () => void } = {},
): () => boolean {
  const existing = guardedStreams.get(stream);
  if (existing !== undefined) return existing;
  let broken = false;
  let notified = false;
  stream.on('error', (error: unknown) => {
    if (options.swallowAll || broken || isBrokenPipeError(error)) {
      broken = true;
      if (!notified) {
        notified = true;
        try { options.onBroken?.(); } catch { /* 状态回调异常不影响吞错 */ }
      }
    }
  });
  const isBroken = (): boolean => broken;
  guardedStreams.set(stream, isBroken);
  return isBroken;
}

/** 非交互（-p / --reflect）的进程级 stdout/stderr 断管保护；重复调用幂等。 */
export function installStdioPipeGuard(): { isStdoutBroken: () => boolean; isStderrBroken: () => boolean } {
  return {
    isStdoutBroken: guardPipeOutput(process.stdout),
    isStderrBroken: guardPipeOutput(process.stderr, { swallowAll: true }),
  };
}
