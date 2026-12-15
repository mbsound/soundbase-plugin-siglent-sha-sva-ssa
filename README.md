# SoundBase plugin: Siglent spectrum analyzers

A [SoundBase](https://soundbase.app) plugin that turns a Siglent spectrum
analyzer into a live-scan device over the network: the SHA850A and SHA860A
handhelds, the SSA5000A, and the SSA3000X, SSA3000X Plus, SSA3000X-R and
SVA1000X bench analyzers. Its sweeps become the trace on the plot, and
SoundBase coordinates against them.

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
| SSA5000A | SSA5083A | 9 kHz to 13.6 GHz |
| SSA5000A | SSA5085A | 9 kHz to 26.5 GHz |
| SSA3000X | SSA3021X | 9 kHz to 2.1 GHz |
| SSA3000X | SSA3032X | 9 kHz to 3.2 GHz |
| SSA3000X Plus | SSA3015X Plus | 9 kHz to 1.5 GHz |
| SSA3000X Plus | SSA3021X Plus | 9 kHz to 2.1 GHz |
| SSA3000X Plus | SSA3032X Plus | 9 kHz to 3.2 GHz |
| SSA3000X Plus | SSA3075X Plus | 9 kHz to 7.5 GHz |
| SSA3000X-R | SSA3032X-R | 9 kHz to 3.2 GHz |
| SSA3000X-R | SSA3050X-R | 9 kHz to 5.0 GHz |
| SSA3000X-R | SSA3075X-R | 9 kHz to 7.5 GHz |
| SVA1000X | SVA1015X | 9 kHz to 1.5 GHz |
| SVA1000X | SVA1032X | 9 kHz to 3.2 GHz |
| SVA1000X | SVA1075X | 9 kHz to 7.5 GHz |

Each is used as a spectrum analyzer only. The VNA, cable-test, modulation,
real-time and EMI modes some of these units also have are not used; the plugin
switches the analyzer to spectrum analyzer mode when it opens it. Any other
Siglent instrument is not offered by discovery.

None of these has been tried on real hardware yet. How well each family is
documented, strongest first:

- **SHA850A:** user manual, the LabVIEW driver that names it, firmware history.
- **SVA1000X, SSA3000X Plus, SSA3000X-R:** one shared programming guide
  (PG0703P_E02B) and the LabVIEW driver.
- **SSA3000X:** its own programming guide (PG0703X-E03D) and the LabVIEW
  driver, which Siglent tested on an SSA3032X.
- **SSA5000A:** user manual (EN02A) with its command reference; the LabVIEW
  driver lists the family.
- **SHA860A:** manual and firmware comparison with the SHA850A.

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
testing with any of the models listed above. The release includes
its JavaScript dependencies; you do not need Node.js, npm, NI-VISA, or a
Siglent driver installed separately.

1. Quit SoundBase Desktop.
2. Open the [GitHub Releases page](https://github.com/mbsound/soundbase-plugin-siglent-sha-sva-ssa/releases/latest)
   and download `siglent-sha-sva-ssa-0.1.11.zip` from **Assets**. Do not use the
   automatically generated **Source code** archives: they do not include the
   dependencies needed to run the plugin.
3. Extract the zip. It contains a `siglent-sha-sva-ssa-pack` folder; rename that
   folder to `siglent-sha-sva-ssa`.
4. Place the folder in the SoundBase Desktop plugins directory:
   - **macOS:** `~/Library/Application Support/SoundBase Desktop/plugins/`
     (in Finder, use **Go > Go to Folder** and paste the path).
   - **Windows:** `%APPDATA%\SoundBase Desktop\plugins\`
     (paste the path into File Explorer's address bar).

   Create the `plugins` directory if necessary. The resulting path must end in
   `plugins/siglent-sha-sva-ssa/soundbase-plugin.json`; `main.js` and
   `node_modules` must be in that same `siglent-sha-sva-ssa` folder. If another
   copy of this plugin is already installed, keep only one copy. Back up an
   existing folder before replacing it.

   **Upgrading from 0.1.0 or 0.1.1:** the plugin id is `siglent-sha-sva-ssa`
   from 0.1.2. It was `siglent-sha850a` in 0.1.0 and `siglent-sha-sva` in
   0.1.1. Remove the old plugin folder, and add your analyzer again in any
   project that used it: SoundBase stores the plugin id with each device, so
   devices added under an earlier version are not carried over.

   **Upgrading from 0.1.10 or earlier:** every supported model is now one
   device type, **Siglent analyzer**, where each model used to be its own.
   Pick your analyzer again in any project that used it: SoundBase stores the
   device type with each device, so one saved under a per-model type is not
   carried over.
5. Start SoundBase Desktop. Open **Settings > Plugins**, find **Siglent
   Spectrum Analyzers**, and enable it if needed. Its log is available there
   if it does not start.

To remove the test installation, quit SoundBase Desktop and remove the
`siglent-sha-sva-ssa` folder from the plugins directory.

## Giving the analyzer back

When the plugin connects it reads the analyzer's own settings before changing
anything: span, RBW, VBW, sweep time, sweep rule, reference level, attenuation,
preamp, detector, point count where it can be set, and whether it was sweeping.

- **When a scan stops** the analyzer's sweep stops and its front panel is
  freed. Ten seconds later, if no scan has started, its own settings go back
  on and it sweeps as it did before. Starting again inside those ten seconds
  carries on with nothing restored.
- **Starting a scan after that** reads the analyzer's settings afresh, so a
  change made on the front panel in the meantime is what gets put back next
  time, then puts SoundBase's settings back on.
- **Disconnecting** puts the analyzer's own settings back straight away.
- If a setting does not come back, the plugin log names it.

An analyzer found with its sweep already stopped was left that way by a
session that never gave it back (a crash, a pulled cable). Its settings are
SoundBase's, so the plugin only sets it sweeping again. The instrument mode,
trace type and amplitude unit are not restored.

A Siglent under remote control locks its keys until someone presses **Esc**.
The plugin frees the front panel with the VXI-11 "go to local" call, so that
applies to the **Automatic** and **VXI-11** connections; the SCPI socket has no
equivalent and Siglent documents no command for it.

Restoring settings follows Ic3burG/soundbase-plugin-siglent-ssa, which checked
it on an SSA3021X. Neither part is confirmed yet on the other models.

## Finding analyzers

While SoundBase is listing devices, the plugin looks for analyzers on every
network the computer is connected to, the way NI-VISA does: it broadcasts a
VXI-11 "who is there?" and asks each instrument that answers for its identity.
Supported Siglent models are offered in the device list; anything else is
ignored. If the broadcast gets no answer (some switches and Wi-Fi bridges drop
broadcasts), it tries each address of the computer's own /24 once a minute
instead.

- It only reaches the networks the computer is directly on. An analyzer
  behind a router is added with **Siglent analyzer (by address)** in the
  device list, or listed under **Analyzer addresses** in the plugin's settings.
- The network is asked every 15 seconds while the device list is open, not
  continuously, and an analyzer that is in use is never asked anything.
- **Find analyzers automatically** in the plugin's settings turns it off, for
  a show network where no extra traffic is wanted.
- On Windows the first search may bring up a firewall prompt for SoundBase.

Not yet seen on a real Siglent: these analyzers do serve VXI-11, but whether
they answer the broadcast is unconfirmed. The address-by-address fallback
covers it if they do not.

## Connect and test a real analyzer

1. Connect the analyzer and computer to a reachable network and note the
   analyzer's IP address under **System > Interface > LAN**. Confirm the
   analyzer model and firmware under its system information screen.
2. Open a SoundBase project, then open **Live Scan Data Settings** from the
   gear beside the plot's **Live** button. An analyzer on the same network
   should appear under **Select a device** by itself, named with its model,
   serial number and address; pick it, leave **Connection** on **Automatic**
   and **Port** blank, and save. If it does not appear, pick **Siglent
   analyzer (by address)**, enter the analyzer's IP address and save; the
   plugin reads the model from the analyzer when it connects. There is one
   by-address entry for every supported model, not one each.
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
sweep time, so no trace mixes old and new settings. SoundBase re-sends its
configuration often, sometimes in more than one wording. A request already
known to leave the analyzer as it is gets answered without sending anything
(for 30 seconds at a time), and an apply that changes nothing does not
restart the sweep. Removing the device turns
sweeping back on, so the unit is live for whoever picks it up.

What SoundBase can set: start/stop frequency, RBW and VBW (1-3-10 steps, or
auto), reference level, detector, input attenuation, preamp, the sweep time
rule and, where the analyzer allows it, sweep points.

The families fall into two groups that differ in a few ways, and the plugin
follows the analyzer:

| | SHA850A, SHA860A, SSA5000A | SSA3000X, SSA3000X Plus, SSA3000X-R, SVA1000X |
|---|---|---|
| Sweep points | 201 to 10001 | 751, fixed |
| RBW and VBW | 1 Hz to 10 MHz | 1 Hz to 1 MHz (3 MHz on the SSA3075X Plus and the SSA3000X-R) |
| Reference level | -170 to +23 dBm | -100 to +30 dBm |
| Attenuator | 0 to 50 dB, 2 dB steps | 0 to 51 dB, 1 dB steps |

On the second group SoundBase is told the analyzer sets its own point count,
so it offers no points control; whatever count is sent comes back as 751. Siglent's own documents disagree on some of these limits from one
revision to the next, so the plugin sends the request and reports back what
the analyzer says it settled on.

On a real SVA1015X, asking for the trace restarts the sweep in progress, and
a sweep takes longer than the sweep time the analyzer reports. So the plugin
leaves 2.5 times the reported sweep time between reads (at least 100 ms), and
widens the gap whenever a trace comes back identical to the one before, which
means the sweep was cut short. Read too often, a wide span never finishes a
sweep and the trace freezes on the analyzer's own screen as well.

While scanning, the plugin log gets a line every ten seconds (and at each
settings change) saying how many traces were read per second, how long reads
took, the longest gap, and how many traces were identical to the one before.
That line is the first thing to look at if a scan stutters.

## Developing

```sh
npm install
npm run doctor
npm test          # the whole stack against the fake analyzer
SOAK_MS=60000 npm test   # the same, with a one-minute SoundBase-style soak per analyzer
npm run smoke     # boots main.js the way SoundBase does
```

Set `SIGLENT_DISCOVERY=off` to keep any of these from searching the network
the machine is on; the tests and CI set it themselves, and use a stand-in
network on the loopback interface.

To load it in SoundBase Desktop from this folder, quit the app and start it
with `SB_PLUGIN_DIRS` set to the folder that contains this one. See
[docs/running-in-soundbase.md](docs/running-in-soundbase.md).

## First time on a real unit: what to check

These are the things the manual does not settle. Each is marked `UNVERIFIED`
or noted in the header of `driver/sha850a.js`.

1. **Which connection works.** Try *Automatic*, then force each of *SCPI
   socket* and *VXI-11*. The plugin log line after opening says which one it
   used.
2. **Trace timing.** The plugin reads `:TRAC? 1` while the analyzer sweeps
   on, leaving it time to finish a sweep between reads. Check the trace stays
   live at wide spans, on the analyzer's own screen too, and that the log's
   timing line shows few or no traces "identical to the one before".
3. **Reply formats.** Any "answered ..., not a number" error names the query
   and the exact reply; that is all that is needed to fix the parsing.
4. **A command the unit does not know.** A query shows as a timeout that names
   the command. A setting shows as a log line naming it, for example "the
   analyzer refused: sweep rule" (read from `*ESR?` after each setting, and
   written once, not on every apply). One is expected to be harmlessly rejected on
   opening on the SHA850A, SHA860A and SSA5000A: the plugin sends both
   `:TRAC1:MODE` and `:TRAC1:TYPE`. The other families are sent `:TRAC1:MODE`
   only.
5. **Trace length.** If the log says the analyzer returned fewer points than
   asked for (the manual warns of this in FFT sweeps), the plugin reports the
   returned point count and passes the original samples to SoundBase.
6. **Mode switching.** Open the device with the analyzer left in cable/antenna
   or VNA mode and confirm it comes back to spectrum analyzer mode.
7. **SSA3000X, Plus, -R and SVA1000X.** Confirm the model name the log shows
   after opening, that traces are 751 points, and that the analyzer is taken
   out of any measurement (ACPR, channel power) left running. If a Plus or -R
   unit is not recognised, the log line with its identity is what is needed:
   nobody has confirmed how those models spell their name (the plugin accepts
   `SSA3032X Plus`, `SSA3032X-Plus`, `SSA3032XP` and similar).
8. **SSA5000A.** Its spectrum mode is named `GPSA` in the manual, and the
   plugin sends that. An SSA5083A licensed up to 26.5 GHz is still limited to
   13.6 GHz by the plugin.
9. **Preamp and reference level defaults.** The plugin starts at -20 dBm with
   the preamp on, as the Rigol plugin does. Check that suits this front end.

## Firmware

Static analysis of the supplied SHA850A 1.8R10 and SHA860A 1.6R10 firmware
indicates that both `:TRAC? 1` and `:TRAC1?` select trace 1.
The driver uses the former. See [the trace analysis](docs/firmware-trace-analysis.md)
for the handler addresses and limitations; neither form has been tested
on a physical analyzer by this project.

The SVA1000X, SSA3000X, SSA3000X Plus, SSA3000X-R and SSA5000A firmware files
were not read: they are obfuscated, and Siglent's programming guides and
manuals already document the commands. Their revision histories add nothing
that changes the plugin. Siglent's IVI guide names 3.2.2.5.0 as the
first SVA1000X firmware its IVI driver supports; whether older firmware
behaves differently over plain SCPI is not known.

The plugin never sends `*OPC?`:
The SHA850A revision history lists "SCPI freeze caused by *OPC? query" as fixed
in 1.8R4 (December 2024), so on older firmware that query can hang remote
control. The same release fixed "Inability to exit remote control mode", so
1.8R4 or later is the firmware to be on.

## License

MIT. The SoundBase plugin SDK it depends on is BUSL-1.1.
