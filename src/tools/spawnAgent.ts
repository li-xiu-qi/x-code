import { z } from 'zod';
import type { SubagentResult, SubagentStopReason } from '../agent/subagent/types.js';
import { subagentParallelKind } from './subagentAccess.js';
import { fail, ok, type ToolContext, type ToolDef } from './types.js';
import { resolvePath } from './fsutil.js';
import { summarizeError } from '../provider/retry.js';

const schema = z.object({
  description: z.string().optional().describe('进度卡片上的简短任务名。'),
  prompt: z.string().optional().describe(
    '说明要解决的问题、必要材料、授权范围和预期结果。已知且相关的路径或环境信息可直接提供。调查任务可让执行者自行定位，不传密钥。',
  ),
  subagent_type: z.string().optional().describe(
    '默认 general，仅读取和检索用 explore。外部一次性任务使用对应 CLI 默认模型。claude-code 禁用工具，codex 只读，antigravity 不批准权限请求。',
  ),
  agent_file: z
    .string()
    .optional()
    .describe(
      '直接从指定路径的 .md 文件加载角色定义，绕过 registry。用于调试临时角色、指向 registry 目录之外的文件。' +
        '指定后 agent_file 优先，subagent_type 仅作为回落名与进度卡片显示。仅新派生生效，resume/fork 不受影响。',
    ),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      '后台异步执行，立即返回 task_id，终态自动通知。只在你还有别的活要干、且不需要它的结果就能继续时才用。' +
        '不要后台派生后立刻 task_output 轮询或空等——那样只是白白阻塞回合，这种情况直接用前台。',
    ),
  resume: z
    .string()
    .optional()
    .describe('恢复指定 id 的子会话：从历史断点续跑（prompt 作为新指令追加）。与派生新子 agent 二选一；目标会话正在运行时会被拒绝。'),
  fork: z
    .string()
    .optional()
    .describe('从指定 id 的子会话 fork 出新会话：全量复制历史后创建独立会话继续，与 resume 二选一。fork 后的新会话有自己独立的 session id，源会话不受影响。'),
  model: z
    .string()
    .optional()
    .describe('新任务可指定已配置的模型别名或 inherit（沿用父模型）。省略时使用角色默认值。恢复与分支沿用已保存的模型，不能更换渠道。'),
  scope: z
    .array(z.string())
    .optional()
    .describe(
      '本子 agent 预期会读写的文件或目录路径（相对 cwd 或绝对路径）。用于并行冲突判定：' +
        '同一轮派出的多个子 agent，scope 互不重叠的可并行执行，重叠的串行。有写权限的模板建议显式声明，' +
        '不声明则按整个 cwd 保守串行。只读子 agent（如 explore）无需声明。',
    ),
});

/**
 * 结构化结果头：让父 agent 能可靠区分「做完了」与「失败但有部分产出」，resume 决策有据可依。
 * 用纯文本 `key: value` 而非 XML 包裹——工具结果是纯文本通道，标签会和正文里的代码块混淆。
 */
/**
 * 终态 → 模型可见的行动指引。四种非完成态的行为完全不同，旧的 done/error 二分
 * 只能表达「成没成」，模型拿到 error 无从判断该重试、该换小任务、还是该等用户。
 */
function stopReasonHint(stopReason: SubagentStopReason, sessionId: string | undefined): string {
  switch (stopReason) {
    case 'aborted':
      return '\n\n（子 agent 被中断。这不是失败，等用户指示后再决定是否 resume 续跑。）';
    case 'max-tokens':
      return sessionId !== undefined
        ? `\n\n（子 agent 输出超出模型上限被截断。可换更小的任务范围重试，或用 resume="${sessionId}" 在已有基础上续跑。）`
        : '\n\n（子 agent 输出超出模型上限被截断。可换更小的任务范围重试。）';
    case 'error':
      return sessionId !== undefined
        ? `\n\n（子 agent 执行出错。需要继续时用 spawn_agent 的 resume="${sessionId}" 续跑；如需带着历史另起炉灶但不影响源会话，用 fork="${sessionId}"。）`
        : '';
    case 'completed':
    default:
      return '';
  }
}

function formatSubagentResult(
  subagentType: string,
  stopReason: SubagentStopReason,
  summary: string,
  sessionId: string | undefined,
  cause?: unknown,
): string {
  const head =
    sessionId !== undefined
      ? `subagent: ${subagentType} | status: ${stopReason} | session: ${sessionId}`
      : `subagent: ${subagentType} | status: ${stopReason}`;
  // 失败时把真实 provider 报错摘要拼进结果：子 agent 内部的 runTurn 重试已先扛过一轮，
  // 走到 error 终态的都是重试耗尽/不可重试的硬故障。没有这段时，父 agent 与用户只看到
  // 「子 agent 执行出错，未产出结果。」，无从判断是 429 限流、上下文溢出、连接拒绝还是超时，
  // 只能靠翻 session 快照倒推（而快照不含 error cause）。cause 为空时退回原文案。
  const causeLine =
    stopReason === 'error' && cause !== undefined ? `\n\n失败原因：${summarizeError(cause)}` : '';
  return `${head}\n\n${summary}${causeLine}${stopReasonHint(stopReason, sessionId)}`;
}

export const spawnAgentTool: ToolDef<z.infer<typeof schema>> = {
  name: 'spawn_agent',
  description:
    '派生子任务，按交付目标选择角色。新任务不假定共享对话历史。只有允许向对应执行者披露的材料才能传入。' +
    '已有内部会话按需 resume 或 fork。需要结果才能继续时前台执行，宿主支持且有独立工作时可后台执行。',
  schema,
  // 并行判据按「写的是不是同一个地方」而非「有没有写权限」：
  // - 只读模板（tools 不含写工具）→ {kind:'none'}，与任何 access 不冲突，多个只读
  //   子 agent 天然并行。不用 {kind:'read', path} 是因为若填 cwd，pathOverlap 对相等
  //   路径返回 true，同 cwd 的只读任务反而互相排斥。只读 agent 已被模板限制为不可写，
  //   用 none 是安全的。
  // - 有写工具的模板 → {kind:'write'}，路径取入参 scope（模型显式声明的目标路径）。
  //   同轮派出的多个写 agent，scope 不重叠的并行，重叠或未声明的串行。未声明时退化
  //   为整个 cwd 保守串行——不知道会写哪里，就不猜。
  access: (input, ctx) => {
    if (subagentParallelKind(ctx.cwd, input.subagent_type ?? 'general', input.agent_file) !== 'read') {
      const scope = input.scope ?? [];
      if (scope.length > 0) {
        // 多个路径时取第一个作为 access 锚点：冲突判定是两两比较，锚点不重叠即放行。
        // 同一 agent 声明多个互不重叠的 scope 时，与另一 agent 的逐个比较仍正确。
        return { kind: 'write', path: resolvePath(ctx.cwd, scope[0]!) };
      }
      // 未声明 scope：不知道会写哪里，按整个 cwd 保守串行。
      return { kind: 'write', path: resolvePath(ctx.cwd, '.') };
    }
    return { kind: 'none' };
  },
  async execute(input, ctx) {
    if (ctx.runSubagent === undefined) {
      return fail('当前上下文不支持派生子 agent（子 agent 内不能再派生）。请自己完成该任务。');
    }

    const subagentType = input.subagent_type ?? 'general';
    const prompt = input.prompt ?? '';

    if (input.run_in_background ?? ctx.preferBackgroundSubagents) {
      if (ctx.background === undefined) {
        return fail('当前上下文不支持后台任务。');
      }
      // 后台派生的语义是「脱离当前回合独立存活」，因此**不能**把 ctx.signal 直接传下去：
      // 那样父回合一结束或被 Esc 中断，signal abort 会连带杀死后台子 agent，
      // 「已在后台继续」的承诺当场失效（前台转后台路径靠 unbind() 切断父信号，此处等价处理）。
      // 独立 AbortController 只由 task_stop / 后台超时经 onStop 触发。
      // 派生前父信号已 abort 则不必开工——那是回合已经结束，没人会来取结果。
      if (ctx.signal?.aborted === true) {
        return fail('当前回合已中断，未派生后台子 agent。');
      }
      const bgCtrl = new AbortController();
      const run = () => ctx
        .runSubagent!({
          subagentType,
          prompt,
          depth: ctx.depth ?? 0,
          signal: bgCtrl.signal,
          description: input.description,
          resume: input.resume,
          fork: input.fork,
          model: input.model,
          agentFile: input.agent_file,
        })
        .then((r) => ({
          output: formatSubagentResult(subagentType, r.stopReason ?? (r.isError ? 'error' : 'completed'), r.summary, r.sessionId, r.cause),
          ok: !r.isError,
        }));
      try {
        const id = ctx.background.startTask(
          `子agent·${input.description ?? '任务'}`,
          run,
          undefined,
          {
            kind: 'subagent',
            agentType: subagentType,
          },
          // async 任务无进程可杀，stop/超时经 onStop 传达中断（否则 task_stop 只改状态、任务照跑）
          { onStop: () => bgCtrl.abort() },
        );
        return ok(`已在后台派生子 agent（task_id=${id}）。用 task_output 查询结果。`);
      } catch (e) {
        // 兼容旧 BackgroundManager 或注册后异常：不让已创建的 Promise 脱离管理继续运行。
        bgCtrl.abort();
        return fail((e as Error).message);
      }
    }

    const result = await runForegroundSubagent(input, ctx, subagentType, prompt);
    // cause 透传给调度层：429 限流失败时父侧据此重排队尾（第二道防线）
    if (result.isError) {
      return {
        ...fail(formatSubagentResult(subagentType, result.stopReason ?? 'error', result.summary, result.sessionId, result.cause)),
        cause: result.cause,
      };
    }
    return ok(formatSubagentResult(subagentType, result.stopReason ?? 'completed', result.summary, result.sessionId));
  },
};

/**
 * 前台子 agent：上下文支持后台任务时启动即登记为前台任务，运行期间可被 Ctrl+B 转后台。
 * 中断通道独立化：子 agent 拿独立的 AbortController，父回合信号经 propagate 单向传入；
 * detach 后摘除 propagate，此后父回合 Esc 中断不再波及已转后台的子 agent（signal 解绑）。
 * 登记失败（并发上限）或上下文不支持后台任务时，退化为直接前台等待（信号原样透传）。
 */
async function runForegroundSubagent(
  input: {
    description?: string | undefined;
    resume?: string | undefined;
    fork?: string | undefined;
    model?: string | undefined;
    agent_file?: string | undefined;
  },
  ctx: ToolContext,
  subagentType: string,
  prompt: string,
): Promise<SubagentResult> {
  const background = ctx.background;
  if (background === undefined) {
    return ctx.runSubagent!({
      subagentType,
      prompt,
      depth: ctx.depth ?? 0,
      signal: ctx.signal,
      description: input.description,
      resume: input.resume,
      fork: input.fork,
      model: input.model,
      agentFile: input.agent_file,
    });
  }

  const subCtrl = new AbortController();
  const propagate = (): void => subCtrl.abort();
  if (ctx.signal !== undefined) {
    if (ctx.signal.aborted) subCtrl.abort();
    else ctx.signal.addEventListener('abort', propagate, { once: true });
  }
  const unbind = (): void => ctx.signal?.removeEventListener('abort', propagate);

  type Tracked = { result: SubagentResult; output: string; ok: boolean };
  const tracked: Promise<Tracked> = ctx
    .runSubagent!({
      subagentType,
      prompt,
      depth: ctx.depth ?? 0,
      signal: subCtrl.signal,
      description: input.description,
      resume: input.resume,
      fork: input.fork,
      model: input.model,
      agentFile: input.agent_file,
    })
    .then((result) => ({
      result,
      output:
        result.sessionId !== undefined ? `${result.summary}\n（子会话 id：${result.sessionId}）` : result.summary,
      ok: !result.isError,
    }));
  // 运行结束（无论哪条路径）即解除父信号监听，避免监听器挂到后续回合
  void tracked.then(unbind, unbind);

  let taskId: string | undefined;
  try {
    taskId = background.startForegroundTask(
      `子agent·${input.description ?? '任务'}`,
      tracked,
      { kind: 'subagent', agentType: subagentType },
      { onStop: () => subCtrl.abort() },
    );
  } catch {
    taskId = undefined; // 并发上限：退化为不可转后台的前台等待（propagate 仍在，Esc 照常中断）
  }

  if (taskId !== undefined) {
    const released = await Promise.race([
      tracked.then(() => 'finished' as const),
      background.waitForegroundRelease(taskId),
    ]);
    if (released !== 'finished' && released !== 'terminal') {
      // 已转后台：切断父中断通道，工具正常结算；子 agent 继续跑，
      // 终态结果经后台通知链路（drainSettled）回灌会话
      unbind();
      return {
        summary: `子 agent 已转为后台任务 ${taskId} 继续运行，不再阻塞当前回合。任务到达终态时你会收到完成通知；也可用 task_list 查看状态、task_output 看输出、task_stop 终止。`,
        isError: false,
      };
    }
  }
  return (await tracked).result;
}
