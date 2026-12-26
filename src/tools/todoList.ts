import { z } from 'zod';
import { fail, ok, type ToolDef } from './types.js';

const TodoItemSchema = z.object({
  title: z.string().min(1).describe('简短、可执行的任务标题。'),
  status: z.enum(['pending', 'in_progress', 'done']).describe('当前状态。'),
  deps: z
    .array(z.number().int().min(1))
    .optional()
    .describe(
      '依赖的任务序号（1-based，对应清单行号）。有前置依赖的任务在前置完成前不应开始。' +
        '模型可据此判断哪些任务可并行派子 agent、哪些必须串行等待。缺省 = 无依赖。',
    ),
});
export type TodoItem = z.infer<typeof TodoItemSchema>;

const schema = z.object({
  todos: z
    .array(TodoItemSchema)
    .optional()
    .describe('更新后的完整任务清单（整体替换）。省略则只读取当前清单；传空数组则清空。'),
});

export function renderTodoList(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return '（任务清单为空）';
  return todos
    .map((t, i) => {
      const mark = t.status === 'done' ? '✓' : t.status === 'in_progress' ? '●' : '○';
      const num = i + 1;
      // 依赖标注：前置未完成时显示「等待 #N」（只列未完成的依赖）
      const blockedBy = (t.deps ?? [])
        .filter((d) => d >= 1 && d <= todos.length && todos[d - 1]?.status !== 'done')
        .map((d) => `#${d}`);
      const depTag = blockedBy.length > 0 ? ` 等待 ${blockedBy.join(',')}` : '';
      return `${num}. ${mark} [${t.status}] ${t.title}${depTag}`;
    })
    .join('\n');
}

/**
 * 维护任务清单（TODO）。多步骤、跨回合的任务用它来跟踪进度，防止遗漏。
 * 本体存独立 store（不占对话历史），读写合一：传 todos 整体替换 / 空数组清空 / 省略只读。
 */
export const todoListTool: ToolDef<z.infer<typeof schema>> = {
  name: 'todo_list',
  description:
    '维护当前任务清单（TODO）。按需跟踪实际进度，可同时有多项进行中或没有进行项：传 todos 整体替换清单，传空数组清空，不传参数则读取当前清单。' +
    '条目 {title, status: pending/in_progress/done, deps?: number[]}。deps 声明前置依赖（1-based 行号），' +
    '渲染时会标注「等待 #N」，模型可据此判断哪些任务可并行、哪些必须串行等待。',
  schema,
  async execute(input, ctx) {
    if (ctx.todos === undefined) {
      return ok('当前上下文不支持任务清单。');
    }
    if (input.todos === undefined) {
      return ok(`当前任务清单：\n${renderTodoList(ctx.todos.items)}`);
    }
    try {
      ctx.todos.persist?.(input.todos);
    } catch {
      return fail('任务清单保存失败，原清单未变。请检查会话目录是否可写后重试。');
    }
    ctx.todos.items.splice(0, ctx.todos.items.length, ...input.todos);
    if (input.todos.length === 0) {
      return ok('已清空任务清单。');
    }
    return ok(`已更新任务清单：\n${renderTodoList(ctx.todos.items)}`);
  },
};
