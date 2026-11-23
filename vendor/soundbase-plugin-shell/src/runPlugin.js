import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import {
  HANDSHAKE_PREFIX,
  LIFELINE_ENV,
  LIFELINE_STDIN,
  PLUGIN_STATUS,
  SSE_EVENTS,
  WARNING_SEVERITY,
  normalizeWarnings,
  sameWarnings,
  validateManifest,
} from '@soundbase/plugin-contract';
import { RUNTIME } from './SoundBasePlugin.js';
import { DeviceRegistry } from './deviceRegistry.js';
import { HttpError, readJsonBody, sendEmpty, sendJson } from './httpUtil.js';
import { createEventHub } from './eventHub.js';
import { createLogger } from './logger.js';

const MANIFEST_FILENAME = 'soundbase-plugin.json';
// how long a plugin whose host is gone may spend closing before it is cut off
const LIFELINE_GRACE_MS = 10_000;

/**
 * Only a pipe can be a lifeline. A terminal, a file or /dev/null also reaches
 * end-of-file, for reasons that have nothing to do with a host: a plugin run
 * by hand with the host's environment copied in, or a child a plugin starts
 * with the variable inherited and its stdin closed.
 */
const isPipe = (stream) => stream instanceof net.Socket && !stream.isTTY;

/**
 * Take down every process this one started. A host stops a plugin by
 * signalling its whole process group (its process tree on Windows), and that
 * is what stops a worker subprocess holding a device; with the host gone it
 * falls to the shell. Under a host the shell leads its group, so this ends the
 * shell as well.
 */
function killOwnProcessTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(process.pid), '/f', '/t']);
    } else {
      process.kill(-process.pid, 'SIGKILL');
    }
  } catch {
    // not leading a group (started by hand, or inside a shell pipeline):
    // there is no group of its own to take
  }
}

function resolveManifestPath(manifestPath) {
  if (!manifestPath) {
    const entry = process.argv[1];
    const dir = entry ? path.dirname(path.resolve(entry)) : process.cwd();
    return path.join(dir, MANIFEST_FILENAME);
  }
  if (manifestPath instanceof URL) return fileURLToPath(manifestPath);
  if (manifestPath.startsWith('file:')) return fileURLToPath(manifestPath);
  return path.resolve(manifestPath);
}

function loadManifest(manifestPath) {
  const file = resolveManifestPath(manifestPath);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const result = validateManifest(parsed);
  if (!result.ok) {
    throw new Error(`invalid manifest ${file}: ${result.errors.join('; ')}`);
  }
  return result.manifest;
}

/**
 * The `soundbase` provenance block `plugins/pack-plugin.mjs` stamps into a
 * packed plugin's package.json, or null when running from a source tree.
 *
 * A packed plugin is what an external author downloads, and its `version`
 * field is a package name's tail, not a release number — so when something
 * goes wrong, the artifact identity is the only thing that says *which* copy
 * is running. Logging it at startup puts it in the host's per-plugin log,
 * where support can read it out of a user's logs without asking them to open
 * a JSON file.
 */
function loadStamp(manifestFile) {
  try {
    const pkg = JSON.parse(
      readFileSync(
        path.join(path.dirname(manifestFile), 'package.json'),
        'utf8'
      )
    );
    const stamp = pkg?.soundbase;
    return stamp && typeof stamp === 'object' ? stamp : null;
  } catch {
    return null;
  }
}

/** One human-readable line describing which build of a plugin this is. */
export function describeBuild(stamp) {
  // A repository generated from the template carries lineage but no
  // contentHash — there is no packed artifact, and the author's own commits
  // are the history. Saying "from source" there would throw away the one fact
  // a support reader wants.
  if (!stamp?.contentHash) {
    const from = stamp?.template;
    return from?.name && from?.version
      ? `generated from ${from.name} ${from.version}`
      : 'running from source, not a packed artifact';
  }
  const modules = Object.entries(stamp.contract?.modules ?? {})
    .map(([name, version]) => `${name} ${version}`)
    .join(', ');
  const contract = [
    stamp.contract?.core ? `core ${stamp.contract.core}` : null,
    modules || null,
  ]
    .filter(Boolean)
    .join(', ');
  return [
    `packed ${stamp.contentHash}`,
    stamp.packedAt ? `at ${stamp.packedAt}` : null,
    contract ? `(contract ${contract})` : null,
    stamp.dirty ? '[built from a dirty tree]' : null,
  ]
    .filter(Boolean)
    .join(' ');
}

function tokenMatches(expected, header) {
  const provided =
    typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : '';
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const asDeviceError = (err) => {
  if (err instanceof HttpError) return err;
  return new HttpError(503, 'device_unavailable', String(err?.message || err));
};

/**
 * Boots a plugin: validates its manifest, serves the core API and the
 * SpectrumAnalyzer module on loopback, and prints the stdout handshake.
 *
 * @param {Function} PluginClass subclass of SoundBasePlugin
 * @param {{ manifestPath?: string|URL, env?: object, stdout?: object, handleSignals?: boolean, lifelineGraceMs?: number, host?: string, port?: number, keepaliveMs?: number }} [options]
 * @returns {Promise<{ port: number, url: string, plugin: object, manifest: object, registry: object, close: Function }>}
 */
export async function runPlugin(PluginClass, options = {}) {
  const {
    manifestPath,
    env = process.env,
    stdout = process.stdout,
    handleSignals = true,
    lifelineGraceMs = LIFELINE_GRACE_MS,
    host = '127.0.0.1',
    port = 0,
    keepaliveMs,
  } = options;

  const logger = createLogger(stdout);
  const manifestFile = resolveManifestPath(manifestPath);
  const manifest = loadManifest(manifestFile);
  const token = env.SB_PLUGIN_TOKEN || '';
  const events = createEventHub({ keepaliveMs });
  const startedAt = Date.now();
  let initialized = false;

  const plugin = new PluginClass();
  const runtime = {
    manifest,
    // the host's private directory for this plugin (SB_PLUGIN_DATA_DIR), or
    // null when running outside the host or under a host that has none
    dataDir:
      typeof env.SB_PLUGIN_DATA_DIR === 'string' && env.SB_PLUGIN_DATA_DIR
        ? env.SB_PLUGIN_DATA_DIR
        : null,
    pluginConfig: {},
    status: { status: PLUGIN_STATUS.OK },
    // the plugin's own warnings (updateWarnings) and the shell's (a dropped
    // state patch, say) are kept apart so neither call replaces the other
    authorWarnings: [],
    shellWarnings: new Map(),
    warnings: [],
    log: (level, message) => logger.log(level, message),
    // what /info and plugin-status carry: the status, plus warnings when any
    get reportedStatus() {
      return runtime.warnings.length
        ? { ...runtime.status, warnings: runtime.warnings }
        : runtime.status;
    },
    updateStatus: (status, message) => {
      runtime.status = message ? { status, message } : { status };
      events.emit(SSE_EVENTS.PLUGIN_STATUS, { status: runtime.reportedStatus });
    },
    recomputeWarnings: () => {
      const next = normalizeWarnings([
        ...runtime.authorWarnings,
        ...runtime.shellWarnings.values(),
      ]);
      if (sameWarnings(next, runtime.warnings)) return;
      runtime.warnings = next;
      events.emit(SSE_EVENTS.PLUGIN_STATUS, { status: runtime.reportedStatus });
    },
    updateWarnings: (warnings) => {
      runtime.authorWarnings = normalizeWarnings(warnings);
      runtime.recomputeWarnings();
    },
    setShellWarning: (id, warning) => {
      if (warning) runtime.shellWarnings.set(id, { ...warning, id });
      else runtime.shellWarnings.delete(id);
      runtime.recomputeWarnings();
    },
  };
  plugin[RUNTIME] = runtime;

  // warning ids are [a-z0-9-]; device ids are not
  const deviceSlug = (deviceId) =>
    String(deviceId)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');
  const registry = new DeviceRegistry({
    plugin,
    manifest,
    events,
    log: (level, message) => logger.log(level, message),
    // A layout node the contract does not define is dropped by the shell,
    // and by the host again — the author sees it here, as a dropped patch
    onDroppedLayoutNode: ({ deviceId, reason }) => {
      runtime.setShellWarning(`layout-${deviceSlug(deviceId)}`, {
        severity: WARNING_SEVERITY.WARNING,
        message:
          `${deviceId}: part of the layout is not being drawn (${reason}). ` +
          'See the plugin log.',
      });
    },
    // A patch the contract refuses is a plugin bug the author has to see.
    // One warning, keyed per device, naming the key and the reason; the
    // per-drop detail is in the log.
    onDroppedPatch: ({ deviceId, key, reason, count }) => {
      runtime.setShellWarning(`dropped-state-${deviceSlug(deviceId)}`, {
        severity: WARNING_SEVERITY.WARNING,
        message:
          `${deviceId}: state for "${key}" is not reaching SoundBase ` +
          `(${reason}). ${count} patch${count === 1 ? '' : 'es'} dropped ` +
          'so far; see the plugin log.',
      });
    },
  });

  const moduleNotSupported = (module) =>
    new HttpError(
      501,
      'module_not_supported',
      `This plugin does not implement the ${module} module`
    );
  const requireSaModule = () => {
    if (!registry.hasSpectrumAnalyzerModule())
      throw moduleNotSupported('SpectrumAnalyzer');
  };
  const requireMonitoringModule = () => {
    if (!registry.hasMonitoringModule())
      throw moduleNotSupported('ChannelMonitoring');
  };

  const newRequestId = () => randomBytes(6).toString('hex');

  /** Body of POST /devices/{id}/commands, checked at the boundary. */
  const parseCommand = (body) => {
    if (!body || typeof body !== 'object')
      throw new HttpError(400, 'bad_request', 'a JSON body is required');
    const { requestId, propertyId, channelIndex, entityId, value } = body;
    if (typeof propertyId !== 'string' || !propertyId)
      throw new HttpError(400, 'bad_request', 'propertyId is required');
    if (!('value' in body))
      throw new HttpError(400, 'bad_request', 'value is required');
    if (
      channelIndex !== undefined &&
      !(Number.isInteger(channelIndex) && channelIndex >= 1)
    )
      throw new HttpError(
        400,
        'bad_request',
        'channelIndex must be a positive integer'
      );
    if (entityId !== undefined && typeof entityId !== 'string')
      throw new HttpError(400, 'bad_request', 'entityId must be a string');
    const command = {
      requestId:
        typeof requestId === 'string' && requestId ? requestId : newRequestId(),
      propertyId,
      value,
    };
    if (channelIndex !== undefined) command.channelIndex = channelIndex;
    if (entityId !== undefined) command.entityId = entityId;
    return command;
  };

  async function route(req, res, segments, query) {
    const method = req.method;
    const [root, second, third, fourth] = segments;

    if (method === 'GET' && root === 'info' && segments.length === 1) {
      sendJson(res, 200, {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        contract: {
          core: manifest.contract.core,
          modules: manifest.contract.modules || {},
        },
        status: runtime.reportedStatus,
      });
      return;
    }

    if (method === 'GET' && root === 'events' && segments.length === 1) {
      events.add(res);
      return;
    }

    if (method === 'PUT' && root === 'config' && segments.length === 1) {
      const body = await readJsonBody(req);
      const values =
        body?.values && typeof body.values === 'object' ? body.values : {};
      runtime.pluginConfig = values;
      const first = !initialized;
      initialized = true;
      try {
        if (first) await plugin.init(values);
        else await plugin.configUpdated(values);
      } catch (err) {
        runtime.updateStatus(
          PLUGIN_STATUS.BAD_CONFIG,
          String(err?.message || err)
        );
        throw new HttpError(400, 'bad_config', String(err?.message || err));
      }
      events.emit(SSE_EVENTS.CONFIG_CHANGED, { values });
      sendEmpty(res, 204);
      return;
    }

    if (root === 'devices' && segments.length === 1) {
      if (method === 'GET') {
        registry.noteEnumerationInterest();
        await registry.pollDiscovery();
        sendJson(res, 200, { devices: registry.list() });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const { device, created } = await registry.add(body || {});
        sendJson(res, created ? 201 : 200, { device });
        return;
      }
      if (method === 'DELETE') {
        await registry.removeHostAdded();
        sendEmpty(res, 204);
        return;
      }
    }

    if (root === 'devices' && segments.length === 2 && method === 'DELETE') {
      const removed = await registry.remove(second);
      if (!removed)
        throw new HttpError(404, 'unknown_device', `No device ${second}`);
      sendEmpty(res, 204);
      return;
    }

    if (root === 'devices' && segments.length >= 3) {
      const entry = registry.require(second);

      // PropertyControl: fire and forget. 202 says the plugin has the
      // request; the outcome arrives as state on device-state.
      if (third === 'commands' && segments.length === 3 && method === 'POST') {
        requireMonitoringModule();
        const command = parseCommand(await readJsonBody(req));
        let adapter;
        try {
          adapter = await registry.ensureMonitoringAdapter(entry);
        } catch (err) {
          throw asDeviceError(err);
        }
        if (typeof adapter.setProperty !== 'function')
          throw moduleNotSupported('PropertyControl');
        try {
          await adapter.setProperty(command);
        } catch (err) {
          throw asDeviceError(err);
        }
        sendJson(res, 202, { requestId: command.requestId });
        return;
      }

      // everything below is the SpectrumAnalyzer module
      requireSaModule();

      // SpectrumAnalyzer 1.1: take or release control of a shared device
      if (third === 'control' && segments.length === 3 && method === 'POST') {
        const action = (await readJsonBody(req))?.action;
        if (action !== 'take' && action !== 'release')
          throw new HttpError(
            400,
            'bad_request',
            'action must be "take" or "release"'
          );
        let adapter;
        try {
          adapter = await registry.ensureSaAdapter(entry);
        } catch (err) {
          throw asDeviceError(err);
        }
        const fn =
          action === 'take' ? adapter.takeControl : adapter.releaseControl;
        if (typeof fn !== 'function')
          throw new HttpError(
            501,
            'module_not_supported',
            "This device's adapter does not support shared control"
          );
        let control;
        try {
          control = await fn.call(adapter);
        } catch (err) {
          throw asDeviceError(err);
        }
        if (control) registry.setControl(entry, adapter, control);
        sendJson(res, 200, { control: entry.control });
        return;
      }

      if (third === 'configuration' && segments.length === 3) {
        if (method === 'GET') {
          const config = entry.sa.getConfig();
          if (!config)
            throw new HttpError(
              409,
              'not_configured',
              'No sweep configuration yet'
            );
          sendJson(res, 200, config);
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          try {
            sendJson(res, 200, await entry.sa.applyConfig(body || {}));
          } catch (err) {
            throw asDeviceError(err);
          }
          return;
        }
      }

      if (third === 'sweep' && segments.length === 4 && method === 'POST') {
        if (fourth === 'start') {
          try {
            sendJson(res, 200, await entry.sa.start());
          } catch (err) {
            throw asDeviceError(err);
          }
          return;
        }
        if (fourth === 'stop') {
          try {
            sendJson(res, 200, await entry.sa.stop());
          } catch (err) {
            throw asDeviceError(err);
          }
          return;
        }
      }

      if (third === 'trace' && segments.length === 3 && method === 'GET') {
        const raw = query.get('sinceSweepId');
        const sinceSweepId = raw === null ? undefined : Number(raw);
        let trace;
        try {
          trace = await entry.sa.getTrace({ sinceSweepId });
        } catch (err) {
          throw asDeviceError(err);
        }
        if (!trace)
          throw new HttpError(409, 'no_trace', 'No sweep has completed yet');
        sendJson(res, 200, trace);
        return;
      }
    }

    throw new HttpError(
      404,
      'not_found',
      `No route ${method} /${segments.join('/')}`
    );
  }

  const server = http.createServer(async (req, res) => {
    let segments = [];
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      segments = url.pathname
        .split('/')
        .filter(Boolean)
        .map(decodeURIComponent);
      if (
        req.method === 'GET' &&
        segments.length === 1 &&
        segments[0] === 'health'
      ) {
        sendJson(res, 200, { ok: true, uptimeMs: Date.now() - startedAt });
        return;
      }
      if (token && !tokenMatches(token, req.headers.authorization)) {
        throw new HttpError(
          401,
          'unauthorized',
          'Missing or incorrect bearer token'
        );
      }
      await route(req, res, segments, url.searchParams);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      const body = {
        error: err instanceof HttpError ? err.error : 'internal_error',
      };
      const detail =
        err instanceof HttpError ? err.detail : String(err?.message || err);
      if (detail) body.detail = detail;
      if (status >= 500)
        logger.log('error', `${req.method} /${segments.join('/')}: ${detail}`);
      sendJson(res, status, body);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const boundPort = server.address().port;

  // the handshake must be the first stdout line and is never prefixed
  logger.raw(`${HANDSHAKE_PREFIX}${JSON.stringify({ port: boundPort })}`);
  logger.log(
    'info',
    `${manifest.id} ${manifest.version} listening on ${host}:${boundPort}`
  );
  logger.log('info', describeBuild(loadStamp(manifestFile)));

  let closing = null;
  const close = async () => {
    if (closing) return closing;
    closing = (async () => {
      events.closeAll();
      await registry.shutdown();
      try {
        await plugin.destroy();
      } catch (err) {
        logger.log('error', `destroy failed: ${err?.message || err}`);
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    })();
    return closing;
  };

  let exiting = false;
  let hostIsGone = false;
  const leave = (code) => {
    if (hostIsGone) killOwnProcessTree();
    process.exit(code);
  };
  const shutdown = (reason) => {
    if (exiting) return;
    exiting = true;
    logger.log('info', `${reason}, shutting down`);
    close().then(
      () => leave(0),
      () => leave(1)
    );
  };

  if (handleSignals) {
    process.once('SIGTERM', () => shutdown('received SIGTERM'));
    process.once('SIGINT', () => shutdown('received SIGINT'));
  }

  // The lifeline. A host that sets SB_PLUGIN_LIFELINE=stdin holds the other
  // end of stdin open and never writes to it, so the stream ending means the
  // host is gone — crashed or killed, with no chance to signal anyone. The
  // plugin leads its own process group, so nothing else would ever stop it.
  //
  // Not part of handleSignals: a plugin that answers SIGTERM itself still has
  // no other way to learn that nobody is left to send one.
  if (env[LIFELINE_ENV] === LIFELINE_STDIN) {
    // the only place stdin is touched: without a lifeline it is never opened
    const { stdin } = process;
    if (isPipe(stdin)) {
      const hostGone = () => {
        if (hostIsGone) return;
        hostIsGone = true;
        // nobody is left to SIGKILL a plugin whose close hangs on a transport
        setTimeout(() => leave(1), lifelineGraceMs).unref();
        shutdown('host is gone');
      };
      stdin.on('end', hostGone);
      stdin.on('close', hostGone);
      stdin.on('error', hostGone);
      // stdout and stderr go with the host. A line written after that is an
      // EPIPE: it says the same thing, and unhandled it would take the process
      // down before the devices close
      stdout.on?.('error', hostGone);
      process.stderr.on('error', hostGone);
      stdin.resume();
      // listening must not be what keeps the process up: a plugin that calls
      // close() itself still exits once its own work is done
      stdin.unref();
    } else {
      logger.log(
        'warn',
        `${LIFELINE_ENV} is set but stdin is not a pipe, so it is not a lifeline`
      );
    }
  }

  return {
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    plugin,
    manifest,
    registry,
    events,
    close,
  };
}
