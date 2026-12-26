import { expect, it } from 'vitest';
import { scheduleInstructions } from '../../src/acp/reminder.js';

it('only describes scheduling when the host enables it', () => {
  expect(scheduleInstructions(false)).toBe('');
  expect(scheduleInstructions(true)).toContain('仅在用户明确要求创建提醒');
  expect(scheduleInstructions(true)).toContain('翻译、引用、举例和讨论不创建任务');
});
