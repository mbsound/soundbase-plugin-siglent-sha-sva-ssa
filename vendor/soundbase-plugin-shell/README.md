# @soundbase/plugin-shell

The runtime a SoundBase plugin runs on. It reads and validates the plugin's
`soundbase-plugin.json`, serves the core plugin API and the `SpectrumAnalyzer`
module on `127.0.0.1` with a bearer token, prints the stdout handshake the host
waits for, keeps the device registry and discovery window, and owns all the
awkward parts of streaming a spectrum analyzer — sweep ids, long-polling,
trace-mode accumulation, coalescing overlapping reconfigures. The author writes
a lifecycle subclass and a device adapter; nothing in a plugin touches HTTP.

```js
import { SoundBasePlugin, runPlugin } from '@soundbase/plugin-shell';
import { createSpectrumAnalyzerAdapter, discoverDevices } from './adapter.js';

class Plugin extends SoundBasePlugin {
  async init(config) {}
  async discoverDevices() {
    return discoverDevices();
  }
  createSpectrumAnalyzerAdapter(device) {
    return createSpectrumAnalyzerAdapter(device);
  }
}

export default runPlugin(Plugin, {
  manifestPath: new URL('./soundbase-plugin.json', import.meta.url),
});
```

A spectrum-analyzer adapter implements five methods — `open()` resolving
`{ capabilities, identity }`, `applyConfig({ startHz, stopHz, pointCount, rbwHz })`
resolving the effective (clamped) config, `startSweep(onTrace)` calling back with
one `number[]` per completed sweep (and, optionally, a second argument of named
series on the same axis: `[{ name, amplitudesDbm }]`), `stopSweep()` and
`close()` — plus an
optional `onFatal` the shell assigns and the adapter calls when the transport
dies. `identity` may carry the `name` the hardware calls itself; once the
device is open, that names a device the host added without a name of its own
(a discovered device keeps the name `discoverDevices()` gave it). See
`@soundbase/plugin-contract` for the wire contract. Runtime dependencies: node
builtins only.

The shell also ends the process: on `SIGTERM` or `SIGINT`, and — under a host
that sets `SB_PLUGIN_LIFELINE=stdin` — when stdin reaches end-of-file, which is
how a plugin learns its host crashed or was killed. Either way it closes every
device and calls `destroy()` first. With the host gone nothing is left to kill
a plugin whose `close()` hangs, so that path is cut off after ten seconds, and
nothing is left to signal the plugin's process group either, so the shell ends
by killing its own: a worker subprocess does not outlive the plugin.

`handleSignals: false` hands `SIGTERM` and `SIGINT` to the plugin and leaves
the lifeline where it is. The variable only counts when stdin really is a
pipe, so a plugin run by hand with the host's environment copied in, or a
child started with its stdin closed, is not mistaken for an abandoned one.
Under a lifeline stdin never delivers data and never ends while the host
lives: start subprocesses with a stdin of their own, not an inherited one.
