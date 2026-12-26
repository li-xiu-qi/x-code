type Chunk = { type: 'text' | 'thinking_delta'; text: string };

// One buffer per live turn. Never coalesce replay, tools or separate sessions.
export function streamChunks(send: (chunk: Chunk) => void) {
  let pending: Chunk | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastKind: Chunk['type'] | undefined;
  let deadline = 0;

  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    lastKind = undefined;
    const chunk = pending;
    pending = undefined;
    if (chunk) send(chunk);
  }

  function push(chunk: Chunk) {
    const now = performance.now();
    if (lastKind !== chunk.type || now >= deadline || chunk.text.length >= 4096) {
      flush();
      send(chunk);
      lastKind = chunk.type;
      deadline = now + 16;
      return;
    }
    if (pending) pending.text += chunk.text;
    else pending = { ...chunk };
    if (pending.text.length >= 4096) flush();
    else timer ??= setTimeout(flush, Math.ceil(deadline - now));
  }

  return { push, flush };
}
