import { afterEach, expect, it, vi } from 'vitest';
import { streamChunks } from '../../src/acp/streamChunks.js';

afterEach(() => { vi.useRealTimers(); });

it('sends the first text immediately, then flushes a burst without waiting for the next token', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const stream = streamChunks(send);
  for (const text of '开始输出') stream.push({ type: 'text', text });
  expect(send.mock.calls).toEqual([[{ type: 'text', text: '开' }]]);
  vi.advanceTimersByTime(16);
  expect(send.mock.calls[1]).toEqual([{ type: 'text', text: '始输出' }]);
  stream.push({ type: 'text', text: '尾' });
  expect(send.mock.calls[2]).toEqual([{ type: 'text', text: '尾' }]);
});

it('keeps thoughts, visible text, tool boundaries and concurrent turns separate', () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const a = streamChunks(c => seen.push(c.type + c.text));
  const b = streamChunks(c => seen.push('b' + c.text));
  for (const text of '123') a.push({ type: 'thinking_delta', text });
  b.push({ type: 'text', text: 'X' });
  for (const text of '456') a.push({ type: 'text', text });
  a.flush();
  seen.push('tool');
  a.push({ type: 'text', text: '7' });
  a.flush();
  vi.runAllTimers();
  expect(seen).toEqual(['thinking_delta1', 'bX', 'thinking_delta23', 'text4', 'text56', 'tool', 'text7']);
});

it('bounds buffering during a synchronous burst and does not mutate source events', () => {
  vi.useFakeTimers();
  const out: string[] = [];
  const stream = streamChunks(c => out.push(c.text));
  const chunk = Object.freeze({ type: 'text', text: 'x'.repeat(1024) } as const);
  for (let i = 0; i < 5; i++) stream.push(chunk);
  expect(out.map(t => t.length)).toEqual([1024, 4096]);
  expect(vi.getTimerCount()).toBe(0);
});
