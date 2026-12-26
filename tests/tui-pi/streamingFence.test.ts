import { expect, it } from 'vitest';
import { ItemBlock } from '../../src/tui-pi/blocks.js';

it('流式代码块中的空行不冻结正文，闭合后继续渲染下一段', () => {
  const block = new ItemBlock({ kind: 'assistant', text: '' });
  let text = '';
  for (const chunk of [
    '开头\n\n  ```text\n',
    'code\n\n'.repeat(500),
    '**仍是代码**',
    '\n  ```\n\n正文',
    '继续\n\n下一段',
  ]) {
    text += chunk;
    const item = { kind: 'assistant' as const, text };
    block.setItem(item);
    expect(block.render(100)).toEqual(new ItemBlock(item).render(100));
  }
});
