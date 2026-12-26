vi.mock('node:fs', () => ({ existsSync: () => true }));
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { runAgy } from '../../src/agent/subagent/agyWire.js';
import type { ExternalAgentConfig } from '../../src/agent/subagent/externalRunner.js';

const { spawn, terminate } = vi.hoisted(() => ({ spawn: vi.fn(), terminate: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../../src/agent/background/manager.js', () => ({ terminateProcTree: terminate }));

const config: ExternalAgentConfig = {
  command: 'agy', args: ['acp'], driver: 'agy-acp', promptVia: 'stdin', env: { LANG: 'C' },
};
const cwd = process.cwd();
const task = 'task\n第二行';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function start(autoClose = true, options = config) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  const sent: Array<Record<string, unknown>> = [];
  child.stdin.on('data', data => sent.push(JSON.parse(data.toString())));
  if (autoClose) child.stdin.on('finish', () => child.emit('close', 0));
  spawn.mockReturnValueOnce(child);
  const controller = new AbortController();
  const result = runAgy(options, task, cwd, controller.signal);
  const emit = (frame: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\r\n');
  function handshake() {
    emit({ id: 1, result: { protocolVersion: 1 } });
    emit({ id: 2, result: { sessionId: 's' } });
  }
  return { child, sent, controller, result, emit, handshake };
}

it('uses only the filtered env and collects matching agent text across split UTF-8 frames', async () => {
  const { sent, handshake, emit, child, result } = start();
  expect(spawn).toHaveBeenCalledWith('agy', ['acp'], expect.objectContaining({ cwd, env: config.env }));
  handshake();
  expect(sent).toMatchObject([
    { id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { id: 2, method: 'session/new', params: { cwd, mcpServers: [] } },
    { id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: task }] } },
  ]);
  const update = (text: string, sessionId = 's', sessionUpdate = 'agent_message_chunk') => ({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
  });
  emit(update('hidden', 's', 'agent_thought_chunk'));
  emit(update('other', 'x'));
  const frame = Buffer.from(JSON.stringify(update('你')) + '\n');
  const split = frame.indexOf('你') + 1;
  child.stdout.write(frame.subarray(0, split));
  child.stdout.write(frame.subarray(split));
  emit(update('好'));
  emit({ id: 3, result: { stopReason: 'end_turn' } });
  await expect(result).resolves.toEqual({ summary: '你好', isError: false, stopReason: 'completed' });
});

it('treats an agy API rejection inside a normal turn as a failure', async () => {
  const { handshake, emit, result } = start();
  handshake();
  const text = '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n';
  emit({ method: 'session/update', params: { sessionId: 's', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
  } } });
  emit({ id: 3, result: { stopReason: 'end_turn' } });
  expect(await result).toMatchObject({ isError: true, summary: expect.stringContaining('FAILED_PRECONDITION') });
});

it('denies permissions and unsupported client requests even when ids overlap', async () => {
  const { sent, handshake, emit, result } = start();
  handshake();
  const allow = { kind: 'allow_once', optionId: 'yes' };
  const method = 'session/request_permission';
  emit({ id: 3, method, params: { options: [allow, { kind: 'reject_once', optionId: 'no' }] } });
  emit({ id: 4, method, params: { options: [allow] } });
  emit({ id: 5, method: 'terminal/create' });
  expect(sent.slice(3)).toMatchObject([
    { id: 3, result: { outcome: { outcome: 'selected', optionId: 'no' } } },
    { id: 4, result: { outcome: { outcome: 'cancelled' } } },
    { id: 5, error: { code: -32601 } },
  ]);
  emit({ id: 3, error: { code: -32000, message: 'denied' } });
  await expect(result).resolves.toMatchObject({ isError: true, summary: expect.stringContaining('denied') });
});

it('does not spawn for an already cancelled task', async () => {
  await expect(runAgy(config, task, cwd, AbortSignal.abort())).resolves.toMatchObject({ stopReason: 'aborted' });
  expect(spawn).not.toHaveBeenCalled();
});

it('sends cancel before EOF and kills an unresponsive tree after grace', async () => {
  vi.useFakeTimers();
  const { sent, handshake, child, controller, result } = start(false);
  handshake();
  controller.abort();
  expect(sent.at(-1)).toMatchObject({ method: 'session/cancel', params: { sessionId: 's' } });
  expect(child.stdin.writableEnded).toBe(true);
  expect(terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(terminate).toHaveBeenCalledWith(child, 'SIGKILL');
  child.emit('close', 1);
  await expect(result).resolves.toMatchObject({ isError: true, stopReason: 'aborted' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['cancelled', 'max_tokens', 'refusal', 'end_turn'])('handles %s without text', async stopReason => {
  const { handshake, emit, result } = start();
  handshake();
  emit({ id: 3, result: { stopReason } });
  await expect(result).resolves.toMatchObject({
    isError: true, stopReason: stopReason === 'cancelled' ? 'aborted' : stopReason === 'max_tokens' ? 'max-tokens' : 'error',
  });
});

it('fails on malformed output', async () => {
  const { child, result } = start();
  child.stdout.write('invalid\n');
  await expect(result).resolves.toMatchObject({ isError: true });
});

it('reports premature exit with stderr', async () => {
  const { child, result } = start();
  child.stderr.write('startup failed');
  child.emit('close', 1);
  await expect(result).resolves.toMatchObject({ isError: true, summary: expect.stringContaining('startup failed') });
});

it('finds the Windows user installation outside PATH', async () => {
  const local = String.raw`C:\Users\user\AppData\Local`;
  const exe = local + String.raw`\agy\bin\agy.exe`;
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

  const { controller, result } = start(true, { ...config, env: { LOCALAPPDATA: local } });
  controller.abort();
  await expect(result).resolves.toMatchObject({ stopReason: 'aborted' });
  expect(spawn).toHaveBeenCalledWith(exe, ['acp'], expect.anything());
});

it('bounds handshake waits and closes stdin on timeout', async () => {
  vi.useFakeTimers();
  const { child, result } = start();
  vi.advanceTimersByTime(30_000);
  expect(child.stdin.writableEnded).toBe(true);
  await expect(result).resolves.toMatchObject({ isError: true, summary: expect.stringContaining('initialize timed out') });
});
