import { describe, expect, it, vi } from 'vitest';
import { runClaude } from '../../src/agent/subagent/claudeRunner.js';
import type { ExternalAgentConfig } from '../../src/agent/subagent/externalRunner.js';

const cwd = process.cwd();
function fake(script: string, timeoutMs = 4000): ExternalAgentConfig {
  return {
    command: process.execPath,
    args: ['-e', script],
    promptVia: 'stdin',
    driver: 'claude-stream-json',
    env: { ALLOWED: 'yes' },
    disposeGraceMs: 100,
    timeoutMs,
  };
}

describe('runClaude (local Node fixture)', () => {
  it('passes stdin and only configured env, decodes split UTF-8 and the final unterminated result', async () => {
    vi.stubEnv('CLAUDE_RUNNER_PARENT_ONLY', 'secret');
    try {
      const config = fake(`
        let task = '';
        process.stdin.setEncoding('utf8').on('data', s => task += s).on('end', () => {
          console.log('banner');
          console.log(JSON.stringify({type:'assistant', message:'ignore'}));
          console.log(JSON.stringify({type:'result', result:'first'}));
          const data = Buffer.from(JSON.stringify({type:'result', subtype:'success',
            result: [task, process.env.ALLOWED, process.env.CLAUDE_RUNNER_PARENT_ONLY].join('|')}));
          const offset = data.indexOf('你') + 1;
          process.stdout.write(data.subarray(0, offset));
          setTimeout(() => process.stdout.write(data.subarray(offset)), 20);
        });
      `);
      expect(await runClaude(config, '你好\n--flag', cwd)).toMatchObject({
        summary: '你好\n--flag|yes|', isError: false, stopReason: 'completed',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [{ type: 'result', is_error: true, result: 'denied' }, 'denied'],
    [{ type: 'result', subtype: 'error_max_turns', errors: ['limit'] }, 'limit'],
    [{ type: 'error', error: { message: 'bad request' } }, 'bad request'],
    [{ type: 'result', result: '  ' }, 'empty'],
    [{ type: 'assistant', message: 'partial' }, 'missing'],
  ])('rejects %j', async (event, expected) => {
    const config = fake(`console.log('invalid'); console.log(JSON.stringify(${JSON.stringify(event)}))`);
    expect(await runClaude(config, '', cwd)).toMatchObject({
      isError: true, stopReason: 'error', summary: expect.stringContaining(expected),
    });
  });

  it('requires a clean exit even with a successful result', async () => {
    const config = fake(`
      console.log(JSON.stringify({type:'result', result:'ok'}));
      console.error('broken'); process.exitCode = 7;
    `);
    expect(await runClaude(config, '', cwd)).toMatchObject({
      isError: true, summary: expect.stringMatching(/7.*broken/),
    });
  });

  it('handles spawn failure and pre-abort', async () => {
    const config = { ...fake(''), command: process.execPath + '.missing' };
    expect(await runClaude(config, '', cwd)).toMatchObject({ isError: true, stopReason: 'error' });
    expect(await runClaude(config, '', cwd, AbortSignal.abort())).toMatchObject({ stopReason: 'aborted' });
  });

  it.each(['timeout', 'abort'])('cleans up a hanging process on %s', async (mode) => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const config = fake("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", mode === 'timeout' ? 300 : 4000);
    const result = runClaude(config, '', cwd, controller.signal);
    if (mode === 'abort') setTimeout(() => controller.abort(), 300);
    expect(await result).toMatchObject({
      isError: true, stopReason: mode === 'abort' ? 'aborted' : 'error',
      summary: expect.stringContaining(mode === 'abort' ? 'aborted' : 'timed out'),
    });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
