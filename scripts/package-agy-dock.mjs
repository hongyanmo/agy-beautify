import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PLUGIN_ID = 'hongyanmo.agy-beautify';

const ROOT_FILES = [
  'agy-dock-entry.mjs',
  'settings.html',
  'LICENSE',
  'README.md',
];

const HUB_FILES = [
  'agy_dock_runtime.mjs',
  'conflict_detector.mjs',
  'i18n_dict.mjs',
  'injector.mjs',
  'loopback_fetch.mjs',
  'office_preview.mjs',
  'path_utils.mjs',
  'settings.mjs',
  'telemetry.mjs',
  'ui_html.mjs',
  'ui_script.mjs',
];

const ASSET_FILES = ['logo.svg'];

const BANNED_FILES = [
  'sidecars/beautify_hub/proxy_bridge.mjs',
  'sidecars/beautify_hub/setup_notun.mjs',
  'sidecars/beautify_hub/updater.mjs',
  'sidecars/beautify_hub/sidecar.json',
  'sidecars/beautify_hub/server.mjs',
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const cleanName = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanName.includes('..') || cleanName.includes(':')) {
      throw new Error(`Unsafe archive path: ${cleanName}`);
    }
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function buildAgyDockZip({ rootDir = ROOT_DIR, outDir = DIST_DIR } = {}) {
  const pluginMeta = JSON.parse(fs.readFileSync(path.join(rootDir, 'plugin.json'), 'utf8'));
  const version = String(pluginMeta.version || '2.0.1').trim().replace(/^v/i, '');

  const manifest = {
    schemaVersion: 1,
    id: PLUGIN_ID,
    name: pluginMeta.displayName || 'AGY Beautify',
    version,
    author: 'hongyanmo',
    description:
      'Google Antigravity 2.0 模块化美化与效率套件：10 项独立 DIY 开关、欢迎向导、插件冲突检测、液态玻璃与壁纸工作室、自动压缩上下文、全屏 Token/美元/调用明细监控台、实时思维链、星尘模型滑条、界面汉化、右键定位与 Office 预览。',
    homepage: 'https://github.com/hongyanmo/agy-beautify',
    type: 'node-cdp',
    command: 'node',
    launchArgs: [`plugins\\${PLUGIN_ID}\\agy-dock-entry.mjs`, '--daemon', '--cdp-port', '{CDP_PORT}'],
    attachArgs: [`plugins\\${PLUGIN_ID}\\agy-dock-entry.mjs`, '--daemon', '--cdp-port', '{CDP_PORT}'],
    stopArgs: [`plugins\\${PLUGIN_ID}\\agy-dock-entry.mjs`, '--stop'],
    healthUrl: 'http://127.0.0.1:12412/health',
    processMatch: `${PLUGIN_ID}\\agy-dock-entry.mjs`,
    enabled: true,
    autoAttach: true,
    hasSettings: true,
    settingsEntry: 'settings.html',
  };

  const entries = [
    { name: 'agy-plugin.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
  ];

  for (const rel of ROOT_FILES) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) throw new Error(`Missing required root file: ${rel}`);
    entries.push({ name: rel, data: fs.readFileSync(abs) });
  }
  for (const rel of HUB_FILES) {
    const arc = `sidecars/beautify_hub/${rel}`;
    const abs = path.join(rootDir, arc);
    if (!fs.existsSync(abs)) throw new Error(`Missing required hub file: ${arc}`);
    entries.push({ name: arc, data: fs.readFileSync(abs) });
  }
  for (const rel of ASSET_FILES) {
    const arc = `assets/${rel}`;
    const abs = path.join(rootDir, arc);
    if (fs.existsSync(abs)) entries.push({ name: arc, data: fs.readFileSync(abs) });
  }

  const names = new Set(entries.map(e => e.name));
  for (const banned of BANNED_FILES) {
    if (names.has(banned)) throw new Error(`Banned standalone file leaked into AGY Dock zip: ${banned}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const zipName = `${PLUGIN_ID}-v${version}.zip`;
  const zipPath = path.join(outDir, zipName);
  const tmpPath = path.join(outDir, `.${zipName}.tmp.${process.pid}`);
  const zipBuf = buildZip(entries);
  fs.writeFileSync(tmpPath, zipBuf);
  fs.renameSync(tmpPath, zipPath);

  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  return { zipPath, zipName, version, files: entries.length, size: zipBuf.length, sha256, manifest };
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
  const info = buildAgyDockZip();
  console.log(`[OK] ${info.zipName} | v${info.version} | files=${info.files} | size=${info.size} | sha256=${info.sha256}`);
}
