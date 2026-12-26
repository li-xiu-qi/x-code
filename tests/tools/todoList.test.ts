import { describe, expect, it } from 'vitest';
import { todoListTool } from '../../src/tools/todoList.js';
import type { TodoStore } from '../../src/tools/types.js';

function ctxWith(store: TodoStore) {
  return { cwd: process.cwd(), todos: store };
}

describe('todo_list 工具', () => {
  it('不传 todos → 读取当前清单', async () => {
    const store: TodoStore = { items: [{ title: 'A', status: 'in_progress' }] };
    const r = await todoListTool.execute({}, ctxWith(store));
    expect(r.isError).toBe(false);
    expect(r.content).toContain('A');
    expect(r.content).toContain('in_progress');
  });

  it('传 todos → 整体替换', async () => {
    const store: TodoStore = { items: [{ title: '旧', status: 'done' }] };
    const r = await todoListTool.execute(
      { todos: [{ title: '新1', status: 'pending' }, { title: '新2', status: 'in_progress' }] },
      ctxWith(store),
    );
    expect(r.isError).toBe(false);
    expect(store.items).toEqual([
      { title: '新1', status: 'pending' },
      { title: '新2', status: 'in_progress' },
    ]);
    expect(r.content).toContain('新2');
    expect(r.content).not.toContain('一个 in_progress');
  });

  it('允许并行和全部完成，回执不催促虚构进行项', async () => {
    const store: TodoStore = { items: [] };
    for (const status of ['in_progress', 'done'] as const) {
      const todos = ['A', 'B'].map(title => ({ title, status }));
      const result = await todoListTool.execute({ todos }, ctxWith(store));
      expect(result.isError).toBe(false);
      expect(store.items).toEqual(todos);
      expect(result.content).not.toContain('恰好一个');
    }
  });

  it('传空数组 → 清空', async () => {
    const store: TodoStore = { items: [{ title: 'X', status: 'done' }] };
    const r = await todoListTool.execute({ todos: [] }, ctxWith(store));
    expect(r.isError).toBe(false);
    expect(store.items).toEqual([]);
    expect(r.content).toContain('清空');
  });

  it('ctx 无 todos → 提示不支持', async () => {
    const r = await todoListTool.execute({}, { cwd: process.cwd() });
    expect(r.isError).toBe(false);
    expect(r.content).toContain('不支持');
  });
});
