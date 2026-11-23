const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

// every stdout line after the handshake is a log line the host captures verbatim
export function createLogger(out) {
  return {
    raw(line) {
      out.write(`${line}\n`);
    },
    log(level, message) {
      const lvl = LEVELS.has(level) ? level : 'info';
      out.write(`[${new Date().toISOString()}] [${lvl}] ${message}\n`);
    },
  };
}
