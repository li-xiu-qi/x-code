import { formatLocalNow } from '../agent/nowContext.js';

export function scheduleInstructions(enabled: boolean): string {
  if (!enabled) return '';
  return '\n\n# 当前会话的定时任务\n当前本机时间 ' + formatLocalNow(new Date())
    + '。此会话已启用原生定时，到点会自动唤起当前会话。仅在用户明确要求创建提醒时使用 cron_create。翻译、引用、举例和讨论不创建任务。指代不清先确认。'
    + '未要求重复时使用一次性提醒。用工具回执确认任务 ID 和触发时间。以当前轮可用工具为准。仅在明确要求系统调度时使用操作系统计划任务。';
}
