// the shell attaches its runtime here; authors never touch it
export const RUNTIME = Symbol.for('soundbase.plugin.runtime');

/**
 * Base class every SoundBase plugin extends. The author implements lifecycle
 * hooks and, for the SpectrumAnalyzer module, `createSpectrumAnalyzerAdapter`.
 * Nothing here knows about HTTP.
 */
export class SoundBasePlugin {
  /** first configuration push after the process starts */
  async init(pluginConfig) {} // eslint-disable-line no-unused-vars

  /** every later configuration push */
  async configUpdated(pluginConfig) {} // eslint-disable-line no-unused-vars

  /** release anything the plugin owns; devices are closed by the shell first */
  async destroy() {}

  /**
   * optional: hardware the plugin can see but has not been asked to open.
   * called once per second while an enumeration window is open.
   * @returns {Promise<Array<{ id: string, name?: string, product?: string, transport?: object }>>}
   */

  /**
   * required for the SpectrumAnalyzer module: products whose manifest
   * capabilities include `spectrumAnalyzer`.
   * @param {{ id: string, product: string, config: object }} device
   * @returns {{ open: Function, applyConfig: Function, startSweep: Function, stopSweep: Function, close: Function, onFatal?: Function, onWarnings?: Function }}
   */

  /**
   * required for the ChannelMonitoring module: products whose manifest
   * capabilities include anything other than `spectrumAnalyzer` (`meters`,
   * `frequency`, `receivers`, …). A product with both kinds gets both
   * adapters.
   *
   * `open()` connects and returns `{ channelCount?, layout?, properties?,
   * identity? }`; `close()` releases the transport. The shell assigns
   * `onState(key, value, operation?)` before `open()` is called — push every
   * state change through it — plus `onWarnings` and `onFatal` as for the
   * spectrum-analyzer adapter. `setProperty(command)` is the PropertyControl
   * module: `command` is `{ requestId, propertyId, channelIndex?, entityId?,
   * value }`; apply it and let the new value arrive through `onState`.
   * @param {{ id: string, product: string, config: object }} device
   * @returns {{ open: Function, close: Function, setProperty?: Function, onState?: Function, onFatal?: Function, onWarnings?: Function }}
   */

  updateStatus(status, message) {
    this[RUNTIME]?.updateStatus(status, message);
  }

  /**
   * Conditions about the plugin as a whole that deserve a person's attention
   * without being a failure: the complete current list, each call replacing
   * the last. Per-device conditions go through the adapter's `onWarnings`.
   * @param {Array<{ id: string, severity: 'info'|'warning'|'critical', message: string, since?: string }>} warnings
   */
  updateWarnings(warnings) {
    this[RUNTIME]?.updateWarnings(warnings);
  }

  log(level, message) {
    this[RUNTIME]?.log(level, message);
  }

  get manifest() {
    return this[RUNTIME]?.manifest ?? null;
  }

  /** the most recent pluginConfigFields values pushed by the host */
  get config() {
    return this[RUNTIME]?.pluginConfig ?? {};
  }

  /**
   * A directory this plugin alone may write to, kept by the host outside the
   * plugin folder so it survives updates and the core-plugin re-sync
   * (`<userData>/plugin-data/<id>`). Null when there is none: running from a
   * terminal, under a test harness, or under a host that predates it. Store
   * only what must outlive the process (a key pair, pairings); anything
   * else belongs in memory.
   */
  get dataDir() {
    return this[RUNTIME]?.dataDir ?? null;
  }
}
