# SoundBase plugin: Siglent SHA850A, SHA860A and SVA1000X

A [SoundBase](https://soundbase.app) plugin that turns a Siglent SHA851A,
SHA852A, SHA861A or SHA862A handheld analyzer, or an SVA1015X, SVA1032X or
SVA1075X bench analyzer, into a live-scan device over the network. Its sweeps
become the trace on the plot, and SoundBase coordinates against them.

> **Not yet tried on a real analyzer.** The commands follow Siglent's own
> LabVIEW instrument driver for this family (rev 1.1, 12/2023, which lists the
> SHA850A as supported), with the SHA850A and SHA860A manuals and firmware
> used to compare the command sets. The SVA1000X uses the same LabVIEW driver;
> its limits come from Siglent's programming guide (PG0703P_E02B). It is tested against a fake instrument. The first session with a real
> unit is the real test; the checklist at the bottom says what to look for.

## Supported models

| Family | Model | Frequency range |
|---|---|---|
| SHA850A handheld | SHA851A | 9 kHz to 3.6 GHz |
| SHA850A handheld | SHA852A | 9 kHz to 7.5 GHz |
| SHA860A handheld | SHA861A | 9 kHz to 3.6 GHz |
| SHA860A handheld | SHA862A | 9 kHz to 7.5 GHz |
| SVA1000X bench | SVA1015X | 9 kHz to 1.5 GHz |
| SVA1000X bench | SVA1032X | 9 kHz to 3.2 GHz |
| SVA1000X bench | SVA1075X | 9 kHz to 7.5 GHz |

Each is used as a spectrum analyzer only. The VNA, cable-test and modulation
modes these units also have are not used; the plugin switches the analyzer to
spectrum analyzer mode when it opens it. Other Siglent analyzers (SSA3000X,
SSA3000X Plus, SSA5000A) are not supported and are not offered by discovery.

## How it talks to the analyzer

The manual (section 9.2.2) offers two things on the LAN port, and the plugin
speaks both:

- a **raw SCPI socket** on TCP 5025 — `driver/scpi-socket.js`
- **VXI-11**, the RPC protocol VISA uses — `driver/vxi11.js`, the same client
  as `soundbase-plugin-rigol-dsa815` and RAFT

Each device has a **Connection** setting. *Automatic* tries VXI-11 first,
because that is what Siglent's own EasySpectrum software uses, and falls back
to the socket. No VISA, no native code.

`driver/sha850a.js` is the instrument: the SCPI commands, what gets clamped and
snapped, and how a sweep is triggered and read. `adapter.js` maps that onto the
SoundBase contract. `driver/fake-sha850a.js` is the stand-in used by the tests.
The plug-in installs its project-owned SoundBase shell from
`vendor/soundbase-plugin-shell`; its changes keep effective configuration and
automatic bandwidth controls consistent with the analyzer's readback.

## Install a test release without SoundBase Lab

These instructions install the plugin directly into SoundBase Desktop for
testing with a SHA851A, SHA852A, SHA861A, SHA862A, SVA1015X, SVA1032X or
SVA1075X. The release includes
its JavaScript dependencies; you do not need Node.js, npm, NI-VISA, or a
Siglent driver installed separately.

1. Quit SoundBase Desktop.
2. Open the [GitHub Releases page](https://github.com/mbsound/soundbase-plugin-siglent-sha-sva/releases/latest)
   and download `siglent-sha-sva-0.1.1.zip` from **Assets**. Do not use the
   automatically generated **Source code** archives: they do not include the
   dependencies needed to run the plugin.
3. Extract the zip. It contains a `siglent-sha-sva-pack` folder; rename that
   folder to `siglent-sha-sva`.
4. Place the folder in the SoundBase Desktop plugins directory:
   - **macOS:** `~/Library/Application Support/SoundBase Desktop/plugins/`
     (in Finder, use **Go > Go to Folder** and paste the path).
   - **Windows:** `%APPDATA%\SoundBase Desktop\plugins\`
     (paste the path into File Explorer's address bar).

   Create the `plugins` directory if necessary. The resulting path must end in
   `plugins/siglent-sha-sva/soundbase-plugin.json`; `main.js` and
   `node_modules` must be in that same `siglent-sha-sva` folder. If another
   copy of this plugin is already installed, keep only one copy. Back up an
   existing folder before replacing it.

   **Upgrading from 0.1.0:** the plugin id changed from `siglent-sha850a` to
   `siglent-sha-sva` in 0.1.1. Remove the old `siglent-sha850a` folder, and
   add your analyzer again in any project that used it: SoundBase stores the
   plugin id with each device, so devices added under 0.1.0 are not carried
   over.
5. Start SoundBase Desktop. Open **Settings > Plugins**, find **Siglent
   SHA850A / SHA860A / SVA1000X**, and enable it if needed. Its log is available there
   if it does not start.

To remove the test installation, quit SoundBase Desktop and remove the
`siglent-sha-sva` folder from the plugins directory.

## Connect and test a real analyzer

1. Connect the analyzer and computer to a reachable network and note the
   analyzer's IP address under **System > Interface > LAN**. Confirm the
   analyzer model and firmware under its system information screen.
2. Open a SoundBase project, then open **Live Scan Data Settings** from the
   gear beside the plot's **Live** button. Select the exact analyzer model
   under **Select a device**. Enter its IP address, leave **Connection** on
   **Automatic** and leave **Port** blank, then save.
3. Set a suitable frequency range and start **Live**. Compare the trace and
   its frequency and amplitude with the analyzer's screen. Change RBW, VBW,
   detector, attenuation, preamp, reference level and point count; verify that
   the analyzer and SoundBase respond as expected. Stop and restart the scan.
4. If a connection fails, try **SCPI socket** and **VXI-11** individually.
   The plugin log in **Settings > Plugins** identifies the transport and
   includes command or connection errors.

Please report the model, firmware, computer OS, SoundBase version, connection
type, settings, observed behavior, and relevant plugin log. The checklist
below covers additional cases to try.

When SoundBase starts a scan the plugin sets the analyzer sweeping
continuously, and it sweeps on its own until SoundBase stops the scan, when
the analyzer stops sweeping too. In between, the plugin reads the trace about
once per sweep. After a settings change it restarts the sweep and waits one
sweep time, so no trace mixes old and new settings. Removing the device turns
sweeping back on, so the unit is live for whoever picks it up.

What SoundBase can set: start/stop frequency (9 kHz to 7.5 GHz on the SHA852A
and SHA862A, 3.6 GHz on the SHA851A and SHA861A), sweep points (201 to 10001), RBW and VBW (1 Hz to
10 MHz in 1-3-10 steps, or auto), reference level, detector, input attenuation,
preamp, and the sweep time rule.

The SVA1000X models differ, and the plugin follows the analyzer:

| | SHA850A / SHA860A | SVA1000X |
|---|---|---|
| Top frequency | 3.6 or 7.5 GHz | 1.5 GHz (SVA1015X), 3.2 GHz (SVA1032X), 7.5 GHz (SVA1075X) |
| Sweep points | 201 to 10001 | 751, fixed |
| RBW and VBW | 1 Hz to 10 MHz | 1 Hz to 1 MHz |
| Reference level | -170 to +23 dBm | -100 to +30 dBm |
| Attenuator | 0 to 50 dB, 2 dB steps | 0 to 51 dB, 1 dB steps |

On an SVA1000X, whatever point count SoundBase asks for comes back as 751.

## Developing

```sh
npm install
npm run doctor
npm test          # the whole stack against the fake analyzer
npm run smoke     # boots main.js the way SoundBase does
```

To load it in SoundBase Desktop from this folder, quit the app and start it
with `SB_PLUGIN_DIRS` set to the folder that contains this one. See
[docs/running-in-soundbase.md](docs/running-in-soundbase.md).

## First time on a real unit: what to check

These are the things the manual does not settle. Each is marked `UNVERIFIED`
or noted in the header of `driver/sha850a.js`.

1. **Which connection works.** Try *Automatic*, then force each of *SCPI
   socket* and *VXI-11*. The plugin log line after opening says which one it
   used.
2. **Trace timing.** The plugin reads `:TRAC? 1` once per sweep time while
   the analyzer sweeps on. Check the plot keeps pace with the analyzer's own
   screen, and that after a settings change the first trace is a clean one
   (that relies on `:INIT` restarting the sweep).
3. **Reply formats.** Any "answered ..., not a number" error names the query
   and the exact reply; that is all that is needed to fix the parsing.
4. **A command the unit does not know.** A query shows as a timeout that names
   the command. A setting shows as a log line saying the analyzer flagged a
   setting (read from `*ESR?`). One is expected to be harmlessly rejected on
   opening on the SHA units: the plugin sends both `:TRAC1:MODE` and
   `:TRAC1:TYPE`. An SVA1000X is sent `:TRAC1:MODE` only.
5. **Trace length.** If the log says the analyzer returned fewer points than
   asked for (the manual warns of this in FFT sweeps), the plugin reports the
   returned point count and passes the original samples to SoundBase.
6. **Mode switching.** Open the device with the analyzer left in cable/antenna
   or VNA mode and confirm it comes back to spectrum analyzer mode.
7. **SVA1000X only.** Confirm the model name the log shows after opening
   (the guide's example identity is `SVA1015`, without the X; both are
   accepted), that traces are 751 points, and that the analyzer is taken out
   of any measurement (ACPR, channel power) left running.
8. **Preamp and reference level defaults.** The plugin starts at -20 dBm with
   the preamp on, as the Rigol plugin does. Check that suits this front end.

## Firmware

Static analysis of the supplied SHA850A 1.8R10 and SHA860A 1.6R10 firmware
indicates that both `:TRAC? 1` and `:TRAC1?` select trace 1.
The driver uses the former. See [the trace analysis](docs/firmware-trace-analysis.md)
for the handler addresses and limitations; neither form has been tested
on a physical analyzer by this project.

The SVA1000X firmware files were not read: they are obfuscated, and the
programming guide already documents the commands. Their revision history adds
nothing that changes the plugin. Siglent's IVI guide names 3.2.2.5.0 as the
first SVA1000X firmware its IVI driver supports; whether older firmware
behaves differently over plain SCPI is not known.

The plugin never sends `*OPC?`:
The SHA850A revision history lists "SCPI freeze caused by *OPC? query" as fixed
in 1.8R4 (December 2024), so on older firmware that query can hang remote
control. The same release fixed "Inability to exit remote control mode", so
1.8R4 or later is the firmware to be on.

## License

MIT. The SoundBase plugin SDK it depends on is BUSL-1.1.
