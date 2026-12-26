import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerWire } from '../../src/agent/subagent/codexWire.js';

/** 最小 JSON-RPC app-server 驱动：只回应握手与 turn/start，不发 turn/completed。 */
describe('CodexAppServerWire 进程/传输退出收束', () => {
  it('turn/start 后关闭输入流会拒绝等待中的 turn', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const wire = new CodexAppServerWire(input, output);
    const controller = new AbortController();
    let turnResponded!: () => void;
    const responded = new Promise<void>((resolve) => { turnResponded = resolve; });

    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter((x) => x.trim() !== '')) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id === undefined || msg.method === undefined) continue;
        const respond = (result: unknown): void => {
          input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        };
        if (msg.method === 'initialize') respond({});
        else if (msg.method === 'thread/start') respond({ thread: { id: 'thread-1' } });
        else if (msg.method === 'turn/start') {
          respond({ turn: { id: 'turn-1' } });
          turnResponded();
        }
      }
    });

    try {
      await wire.initialize(controller.signal);
      await wire.startThread(process.cwd(), controller.signal);
      const pending = wire.runTurn('做一件事', controller.signal);
      await responded;
      input.end();
      await expect(pending).rejects.toThrow(/closed|transport/);
    } finally {
      wire.close();
      input.destroy();
      output.destroy();
    }
  });
});

describe('Codex 请求资源清理', () => {
  it('响应成功后清理请求超时定时器与 abort 监听', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const output = new PassThrough();
    const wire = new CodexAppServerWire(input, output);
    const controller = new AbortController();
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter((x) => x.trim() !== '')) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id === undefined || msg.method === undefined) continue;
        const result = msg.method === 'thread/start' ? { thread: { id: 'thread-1' } } : {};
        input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
      }
    });
    try {
      await wire.initialize(controller.signal);
      expect(vi.getTimerCount()).toBe(0);
      await wire.startThread(process.cwd(), controller.signal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      wire.close();
      input.destroy();
      output.destroy();
      vi.useRealTimers();
    }
  });
});

function mockServer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const wire = new CodexAppServerWire(input, output);
  const controller = new AbortController();
  const sent: Array<{ method?: string; id?: string | number; params?: unknown; result?: unknown }> = [];
  const send = (msg: unknown): void => { input.write(JSON.stringify(msg) + '\n'); };
  output.on('data', (chunk) => { sent.push(JSON.parse(chunk.toString())); });
  const start = async (policy = {}) => {
    const pending = wire.startThread('/repo', controller.signal);
    send({ id: sent.at(-1)?.id, result: { thread: { id: 't' }, ...policy } });
    await pending;
  };
  const run = () => {
    const pending = wire.runTurn('task', controller.signal);
    send({ id: sent.at(-1)?.id, result: { turn: { id: 'u', status: 'inProgress' } } });
    return pending;
  };
  const answer = (text: string, phase: string | null = 'final_answer') =>
    send({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { type: 'agentMessage', phase, text } } });
  const finish = (status: string, error: unknown = null) =>
    send({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status, error } } });
  return { wire, controller, sent, send, start, run, answer, finish };
}

describe('Codex 只读执行与终态', () => {
  it('两层请求都显式限制权限，允许通知早于响应处理', async () => {
    const server = mockServer();
    await server.start({ sandbox: { type: 'readOnly' }, approvalPolicy: 'never' });
    const result = server.run();
    expect(server.sent[0]).toMatchObject({ method: 'thread/start', params: { sandbox: 'read-only', approvalPolicy: 'never' } });
    expect(server.sent[1]).toMatchObject({ method: 'turn/start', params: {
      sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
    } });
    server.send({ method: 'error', params: { threadId: 't', turnId: 'u', willRetry: true } });
    server.answer('结果');
    server.finish('completed');
    await expect(result).resolves.toEqual({ text: '结果', stopReason: 'completed' });
  });

  it('实际策略放宽时拒绝提交任务', async () => {
    await expect(mockServer().start({ sandbox: { type: 'workspaceWrite' } })).rejects.toThrow(/read-only/);
  });

  it('拒绝字符串与数字 ID 的审批，不授予权限', async () => {
    const { send, sent } = mockServer();
    send({ id: 'cmd', method: 'item/commandExecution/requestApproval', params: { availableDecisions: ['accept', 'decline'] } });
    send({ id: 2, method: 'item/fileChange/requestApproval', params: {} });
    send({ id: 3, method: 'item/permissions/requestApproval', params: {} });
    send({ id: 4, method: 'execCommandApproval', params: {} });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.map(({ id, result }) => [id, result])).toEqual([
      ['cmd', { decision: 'decline' }], [2, { decision: 'decline' }],
      [3, { permissions: {}, scope: 'turn' }], [4, { decision: 'denied' }],
    ]);
  });

  it.each(['failed', 'completed'])('已有文本也不能掩盖 %s 携带的错误', async (status) => {
    const server = mockServer();
    await server.start();
    const result = server.run();
    server.answer('partial');
    server.finish(status, { message: 'quota exceeded' });
    await expect(result).rejects.toThrow(/quota exceeded/);
  });

  it('不可重试的错误直接结束等待', async () => {
    const server = mockServer();
    await server.start();
    const result = server.run();
    server.send({ method: 'error', params: { threadId: 't', turnId: 'u', error: { message: 'bad request' }, willRetry: false } });
    await expect(result).rejects.toThrow(/bad request/);
  });

  it('中断不返回部分答案', async () => {
    const server = mockServer();
    await server.start();
    const result = server.run();
    server.answer('partial');
    server.finish('interrupted');
    await expect(result).resolves.toEqual({ text: '', stopReason: 'aborted' });
  });

  it('本地取消优先于同一轮完成通知，发送带 ID 的中断请求', async () => {
    const server = mockServer();
    await server.start();
    const result = server.run();
    await Promise.resolve();
    server.answer('partial');
    server.finish('completed');
    server.controller.abort();
    await expect(result).resolves.toEqual({ text: '', stopReason: 'aborted' });
    expect(server.sent.at(-1)).toMatchObject({ id: expect.any(Number), method: 'turn/interrupt' });
    server.wire.close();
  });

  it('空白、过程消息和上一轮答案都不能算本轮输出', async () => {
    const server = mockServer();
    await server.start();
    const first = server.run();
    server.answer('previous', null);
    server.finish('completed');
    await first;
    const result = server.run();
    server.answer('progress', 'commentary');
    server.answer('  ');
    server.finish('completed');
    await expect(result).rejects.toThrow(/no final answer/);
  });
});
