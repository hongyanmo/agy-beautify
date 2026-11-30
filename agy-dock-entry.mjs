#!/usr/bin/env node
/**
 * AGY Dock managed entrypoint for AGY Beautify (hongyanmo.agy-beautify).
 *
 * Lifecycle contract:
 *  - `--daemon [--cdp-port <port>]` : Start singleton background HTTP + CDP injector.
 *  - `--stop`                       : Gracefully unmount injected host DOM, close server, and exit.
 *  - `--status`                     : Print current JSON health payload and exit.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PID_FILE = path.join(__dirname, 'agy-dock.pid.json');

function readMeta() {
  for (const name of ['agy-plugin.json', 'plugin.json']) {
    try {
      const p = path.join(__dirname, name);
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch {}
  }
  return {};
}

const META = readMeta();
const PLUGIN_ID = META.id || 'hongyanmo.agy-beautify';
const VERSION = META.version || '2.0.1';
const PREFERRED_PORT = Number(process.env.AGY_BEAUTIFY_PORT || 12412);

export function parseArgs(argv) {
  const flags = { daemon: false, stop: false, status: false, cdpPort: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--daemon') flags.daemon = true;
    else if (arg === '--stop') flags.stop = true;
    else if (arg === '--status') flags.status = true;
    else if (arg === '--cdp-port' && argv[i + 1]) {
      flags.cdpPort = Number(argv[i + 1]) || 0;
      i += 1;
    } else if (arg.startsWith('--cdp-port=')) {
      flags.cdpPort = Number(arg.slice('--cdp-port='.length)) || 0;
    }
  }
  return flags;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function removeFileQuiet(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch {
    return false;
  }
}

async function fetchHealth(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1200);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = await res.json();
    return data?.service === PLUGIN_ID ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleStatus() {
  const state = readJsonSafe(PID_FILE);
  const targetPort = Number(state?.port || PREFERRED_PORT);
  const health = await fetchHealth(targetPort);
  if (!health) {
    console.error(`[${PLUGIN_ID}] service is not running`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(health));
  process.exitCode = 0;
}

async function handleStop() {
  const state = readJsonSafe(PID_FILE);
  const targetPort = Number(state?.port || PREFERRED_PORT);
  const token = String(state?.token || '');
  const pid = Number(state?.pid || 0);

  const health = await fetchHealth(targetPort);
  if (health && token) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    try {
      const res = await fetch(`http://127.0.0.1:${targetPort}/api/shutdown`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
        signal: ac.signal,
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok && pid > 0) {
        for (let i = 0; i < 24; i += 1) {
          if (!isPidAlive(pid)) break;
          await new Promise(r => setTimeout(r, 150));
        }
      }
    } catch {} finally {
      clearTimeout(timer);
    }
  }

  if (!pid || !isPidAlive(pid)) {
    removeFileQuiet(PID_FILE);
  }
  process.exitCode = 0;
}

async function handleDaemon(cdpPortFlag) {
  process.env.AGY_DOCK_MODE = '1';

  const existing = readJsonSafe(PID_FILE);
  if (existing && isPidAlive(existing.pid)) {
    const health = await fetchHealth(Number(existing.port || PREFERRED_PORT));
    if (health) {
      console.log(`[${PLUGIN_ID}] already running (pid=${existing.pid}, port=${existing.port})`);
      process.exitCode = 0;
      return;
    }
  }
  const preferredHealth = await fetchHealth(PREFERRED_PORT);
  if (preferredHealth) {
    console.log(`[${PLUGIN_ID}] already running on port ${PREFERRED_PORT}`);
    process.exitCode = 0;
    return;
  }
  removeFileQuiet(PID_FILE);

  if (typeof WebSocket !== 'function') {
    throw new Error('Node.js 22 or later is required');
  }

  const { createBeautifyRuntime } = await import('./sidecars/beautify_hub/agy_dock_runtime.mjs');

  const token = randomBytes(24).toString('hex');
  const requestedCdpPort =
    Number.isInteger(cdpPortFlag) && cdpPortFlag > 0 && cdpPortFlag < 65536
      ? cdpPortFlag
      : Number(process.env.AGY_CDP_PORT || 0) || 0;

  const runtime = createBeautifyRuntime({ cdpPort: requestedCdpPort });
  const { injector, settingsStore } = runtime;
  let stopping = false;
  let server = null;
  let settingsPollTimer = null;

  const gracefulShutdown = async reason => {
    if (stopping) return;
    stopping = true;
    clearInterval(settingsPollTimer);
    console.log(`[${PLUGIN_ID}] stopping:`, reason);
    try {
      await injector.stop();
    } catch {}
    try {
      server?.close();
      server?.closeAllConnections?.();
    } catch {}
    const cur = readJsonSafe(PID_FILE);
    if (cur && Number(cur.pid) === process.pid) {
      removeFileQuiet(PID_FILE);
    }
    process.exit(0);
  };

  server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === '/health') {
      const s = settingsStore.read();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: PLUGIN_ID,
          version: VERSION,
          cdpPort: injector.cdpPort() || requestedCdpPort || null,
          cdpState: injector.status(),
          attachedPages: injector.attachedPages(),
          themeMode: s.themeMode,
          glassStyle: s.glassStyle,
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end('{"ok":true}', () => {
        void gracefulShutdown('api-shutdown');
      });
      return;
    }
    res.writeHead(404).end();
  });

  const listenOnPort = port =>
    new Promise((resolve, reject) => {
      const onError = err => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  let boundPort;
  try {
    boundPort = await listenOnPort(PREFERRED_PORT);
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      if (await fetchHealth(PREFERRED_PORT)) {
        await injector.stop().catch(() => {});
        console.log(`[${PLUGIN_ID}] already running on port ${PREFERRED_PORT}`);
        process.exitCode = 0;
        return;
      }
      boundPort = await listenOnPort(0);
    } else {
      await injector.stop().catch(() => {});
      throw err;
    }
  }

  writeJsonAtomic(PID_FILE, {
    pid: process.pid,
    port: boundPort,
    token,
    cdpPort: requestedCdpPort || null,
    startedAt: new Date().toISOString(),
  });

  let lastSettingsSig = JSON.stringify(settingsStore.read());
  settingsPollTimer = setInterval(() => {
    const curSig = JSON.stringify(settingsStore.read());
    if (curSig !== lastSettingsSig) {
      lastSettingsSig = curSig;
      runtime.bumpSidecarRev();
      void injector.tick();
    }
  }, 2000);
  settingsPollTimer.unref?.();

  console.log(`[${PLUGIN_ID}] daemon started (pid=${process.pid}, port=${boundPort}, version=${VERSION})`);
  process.once('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.stop) {
    await handleStop();
  } else if (flags.status) {
    await handleStatus();
  } else {
    await handleDaemon(flags.cdpPort);
  }
}
