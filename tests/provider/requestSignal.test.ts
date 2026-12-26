import { getEventListeners } from 'node:events';
import { expect, it } from 'vitest';
import { OpenAiChatProvider } from '../../src/provider/openaiChat.js';
import { OpenAiResponsesProvider } from '../../src/provider/openaiResponses.js';

for (const Provider of [OpenAiChatProvider, OpenAiResponsesProvider]) {
  it(Provider.name + ' does not accumulate parent listeners across retries and still cancels fetch', async () => {
    const parent = new AbortController();
    let calls = 0;
    const provider = new Provider({
      model: 'fixture', baseUrl: 'http://localhost', maxTokens: 128, anonymous: true,
      fetchImpl: async (_, init) => {
        if (++calls <= 12) throw new Error('offline');
        const signal = init!.signal!;
        parent.abort(new Error('cancelled by user'));
        signal.throwIfAborted();
        throw new Error('missing cancellation');
      },
    });
    const request = () => provider.stream({
      system: 'test', tools: [], messages: [{ role: 'user', content: 'hello' }], signal: parent.signal,
    }).finalMessage();
    for (let i = 0; i < 12; i++) await expect(request()).rejects.toThrow('offline');
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    await expect(request()).rejects.toThrow('cancelled by user');
    await expect(request()).rejects.toThrow('cancelled by user');
  });
}
