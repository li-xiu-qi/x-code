import { guardPipeOutput } from './pipeGuard.js';

/** Complete headless cleanup without letting an unresponsive transport keep the CLI alive. */
export async function finishHeadless(
  mcp: { closeAll(): Promise<void>; killAllSync(): void },
  timeoutMs = 5000,
): Promise<void> {
  // 幂等兜底：即使调用方漏装 guard，收尾排空写触发的异步 EPIPE 也不会变成未捕获异常杀进程。
  guardPipeOutput(process.stdout);
  guardPipeOutput(process.stderr, { swallowAll: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    mcp.closeAll().then(() => false, () => false),
    new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) {
    try { process.stderr.write('[step] MCP cleanup timed out; terminating remaining servers.\n'); } catch { /* stderr 已断 */ }
    mcp.killAllSync();
  }
  // A callback after the empty write means previously queued output was handed off.
  // Bound this too: a client that stops reading its pipe must not hang the CLI.
  await Promise.race([
    Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => {
      try { stream.write('', () => resolve()); } catch { resolve(); }
    }))),
    new Promise<void>((resolve) => { const t = setTimeout(resolve, timeoutMs); t.unref(); }),
  ]);
}
