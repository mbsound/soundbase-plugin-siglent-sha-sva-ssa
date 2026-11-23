export const KEEPALIVE_MS = 15_000;

// sse fan-out for lifecycle events only; trace data is pulled, never pushed
export function createEventHub({ keepaliveMs = KEEPALIVE_MS } = {}) {
  const clients = new Set();
  let keepalive = null;

  const startKeepalive = () => {
    if (keepalive) return;
    keepalive = setInterval(() => {
      for (const res of clients) res.write(': keepalive\n\n');
    }, keepaliveMs);
    keepalive.unref?.();
  };

  const stopKeepalive = () => {
    if (!keepalive) return;
    clearInterval(keepalive);
    keepalive = null;
  };

  return {
    get size() {
      return clients.size;
    },
    add(res) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      startKeepalive();
      const drop = () => {
        clients.delete(res);
        if (clients.size === 0) stopKeepalive();
      };
      res.on('close', drop);
      res.on('error', drop);
    },
    emit(event, data) {
      if (clients.size === 0) return;
      const frame = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`;
      for (const res of clients) res.write(frame);
    },
    closeAll() {
      stopKeepalive();
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}
