// A raw SCPI socket client, in plain Node.
//
// The SHA850A user manual (9.2.2) offers SCPI on TCP 5025 "for programming":
// newline-terminated commands in, newline-terminated replies out, nothing
// else. This is the same surface as Vxi11Client (connect, write, query, clear,
// close, onFatal) so the instrument driver can use either.
//
// A raw socket has no message boundaries and no device_clear. If a query goes
// unanswered, a late reply would be read as the answer to the next one, so
// clear() drops the connection and opens a fresh one.
//
// Nothing here knows about spectrum analyzers or SoundBase.

import net from 'node:net';

export const DEFAULT_SCPI_PORT = 5025;
const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const DEFAULT_IO_TIMEOUT_MS = 5_000;

export class ScpiSocketClient {
  #socket = null;
  #buffered = Buffer.alloc(0);
  #waiter = null; // { resolve, reject, timer }
  #queue = Promise.resolve();

  constructor({
    host,
    port = DEFAULT_SCPI_PORT,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    ioTimeoutMs = DEFAULT_IO_TIMEOUT_MS,
    localAddress,
  }) {
    this.host = host;
    this.port = port || DEFAULT_SCPI_PORT;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ioTimeoutMs = ioTimeoutMs;
    this.localAddress = localAddress;
    /** set by the owner; called when the transport dies unprompted */
    this.onFatal = null;
  }

  get connected() {
    return !!this.#socket && !this.#socket.destroyed;
  }

  async connect() {
    const socket = await new Promise((resolve, reject) => {
      const s = net.createConnection({
        host: this.host,
        port: this.port,
        ...(this.localAddress ? { localAddress: this.localAddress } : {}),
      });
      const timer = setTimeout(() => {
        s.destroy();
        reject(
          new Error(
            `${this.host}:${this.port} did not accept a connection in ${this.connectTimeoutMs / 1000}s`
          )
        );
      }, this.connectTimeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        s.setNoDelay(true);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    this.#buffered = Buffer.alloc(0);
    this.#socket = socket;
    socket.on('data', (chunk) => this.#consume(chunk));
    let dead = false;
    const die = (err) => {
      // a socket we replaced or closed ourselves is not a fatal error
      if (dead || this.#socket !== socket) return;
      dead = true;
      this.#socket = null;
      const reason =
        err ?? new Error(`connection to ${this.host}:${this.port} closed`);
      this.#settle(null, reason);
      this.onFatal?.(reason);
    };
    socket.on('error', die);
    socket.on('close', () => die(null));
  }

  #consume(chunk) {
    // nobody asked: a late reply to a query we gave up on. Drop it.
    if (!this.#waiter) return;
    this.#buffered = Buffer.concat([this.#buffered, chunk]);
    const end = this.#buffered.indexOf(0x0a);
    if (end < 0) return;
    const line = this.#buffered.subarray(0, end).toString('latin1').trim();
    this.#buffered = Buffer.alloc(0);
    this.#settle(line, null);
  }

  #settle(value, error) {
    const waiter = this.#waiter;
    if (!waiter) return;
    this.#waiter = null;
    clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else waiter.resolve(value);
  }

  /** Run `fn` after every earlier operation on this socket has finished. */
  #serial(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #send(text) {
    if (!this.connected) {
      throw new Error(`not connected to ${this.host}:${this.port}`);
    }
    this.#socket.write(text.endsWith('\n') ? text : `${text}\n`, 'latin1');
  }

  /** Write one complete command (a newline is appended if missing). */
  write(text) {
    return this.#serial(async () => this.#send(text));
  }

  /** Write a query and read its one-line reply as a trimmed string. */
  query(text, options) {
    const timeoutMs = options?.timeoutMs ?? this.ioTimeoutMs;
    return this.#serial(
      () =>
        new Promise((resolve, reject) => {
          this.#buffered = Buffer.alloc(0);
          const timer = setTimeout(() => {
            this.#waiter = null;
            reject(
              new Error(
                `${this.host}:${this.port} did not answer "${text.trim()}" within ${timeoutMs}ms`
              )
            );
          }, timeoutMs);
          this.#waiter = { resolve, reject, timer };
          try {
            this.#send(text);
          } catch (err) {
            this.#settle(null, err);
          }
        })
    );
  }

  /** Throw away anything half-said, by reconnecting. */
  clear() {
    return this.#serial(async () => {
      const old = this.#socket;
      this.#socket = null;
      old?.destroy();
      await this.connect();
    });
  }

  /** Drop the connection. Never throws. */
  async close() {
    this.onFatal = null; // a close we asked for is not a fatal error
    const socket = this.#socket;
    this.#socket = null;
    this.#settle(null, new Error('connection closed'));
    socket?.destroy();
  }
}
