import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { scanPluginConflicts } from './conflict_detector.mjs';
import { startBeautifyInjector } from './injector.mjs';
import { previewOfficeFile, statOfficeFile } from './office_preview.mjs';
import { openTargetWithDefaultApp, openTerminalInFolder, revealInFileManager } from './path_utils.mjs';
import {
  createSettingsStore,
  deleteCustomWallpaper,
  getPresetPatch,
  listWallpapers,
  MODULE_PROFILES,
  MODULES_CATALOG,
  ONBOARDING_VERSION,
  PRESETS,
  resolveWallpaperDataUri,
  saveCustomWallpaper,
} from './settings.mjs';
import { createTelemetryEngine, getConversationDirs } from './telemetry.mjs';

export function getProductRoots(dataDir) {
  if (dataDir) {
    const root = resolve(dataDir);
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === 'sidecar_data') return [dirname(dir)];
    }
    return [root];
  }
  return ['antigravity', 'antigravity-ide', 'antigravity-cli'].map(p => join(homedir(), '.gemini', p));
}

const RESIDUE_TARGET_TO_MODULE = {
  reveal: 'revealFile',
  capsule: 'contextCapsule',
  effort: 'modelPicker',
  i18n: 'chinese',
  theme: 'appearance',
};

export function createBeautifyRuntime({ cdpPort = 0 } = {}) {
  const settingsStore = createSettingsStore();
  const telemetryEngine = createTelemetryEngine({ conversationDirs: getConversationDirs() });
  const productRoots = getProductRoots(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  let lastStatus = { cdpState: 'unknown', pageCount: 0, attachedCount: 0 };
  let cachedUsage = null;
  let cachedUsageAt = 0;
  let usageInFlight = null;
  let cachedConflicts = null;
  let cachedConflictsAt = 0;
  let lastPluginsDiskSig = '';
  let lastLiveDomSignals = null;
  let lastLiveDomProbedAt = 0;
  let liveDomProbeInFlight = null;
  let injectorRef = null;
  let ackClientRev = 0;
  let sidecarRev = 0;

  function bumpAckRev(payload) {
    const r = Number(payload?.clientRev);
    if (Number.isInteger(r) && r > ackClientRev) ackClientRev = r;
  }

  async function readUsageCachedAsync(force = false) {
    const now = Date.now();
    if (!force && cachedUsage && now - cachedUsageAt < 15_000) return cachedUsage;
    if (usageInFlight) return usageInFlight;
    usageInFlight = (async () => {
      try {
        cachedUsage = typeof telemetryEngine.getUsageDashboardAsync === 'function'
          ? await telemetryEngine.getUsageDashboardAsync()
          : telemetryEngine.getUsageDashboard();
        cachedUsageAt = Date.now();
        return cachedUsage;
      } finally {
        usageInFlight = null;
      }
    })();
    return usageInFlight;
  }

  function invalidateConflictsCache() {
    cachedConflicts = null;
    cachedConflictsAt = 0;
  }

  function getPluginsDiskSignature() {
    const pluginsDir = join(homedir(), '.gemini', 'config', 'plugins');
    const configPath = join(homedir(), '.gemini', 'config', 'config.json');
    let pMtime = 0;
    let pCount = 0;
    let cMtime = 0;
    try {
      const st = statSync(pluginsDir);
      pMtime = Math.floor(st.mtimeMs || 0);
      pCount = readdirSync(pluginsDir).length;
    } catch {}
    try {
      const st = statSync(configPath);
      cMtime = Math.floor(st.mtimeMs || 0);
    } catch {}
    return `${pMtime}:${pCount}:${cMtime}`;
  }

  async function refreshLiveDomSignals(force = false) {
    const now = Date.now();
    if (!injectorRef || typeof injectorRef.probeLiveDom !== 'function') return lastLiveDomSignals;
    if (!force && lastLiveDomSignals && now - lastLiveDomProbedAt < 10_000) return lastLiveDomSignals;
    if (liveDomProbeInFlight) return liveDomProbeInFlight;
    liveDomProbeInFlight = (async () => {
      try {
        const domSignals = await injectorRef.probeLiveDom();
        if (domSignals && typeof domSignals === 'object') {
          lastLiveDomSignals = domSignals;
          lastLiveDomProbedAt = Date.now();
        }
      } catch {} finally {
        liveDomProbeInFlight = null;
      }
      return lastLiveDomSignals;
    })();
    return liveDomProbeInFlight;
  }

  function readConflictsCached(force = false) {
    const now = Date.now();
    const diskSig = getPluginsDiskSignature();
    const diskChanged = Boolean(lastPluginsDiskSig && diskSig !== lastPluginsDiskSig);
    if (diskChanged) {
      cachedConflicts = null;
      void refreshLiveDomSignals(true);
    }
    lastPluginsDiskSig = diskSig;
    if (!force && !diskChanged && cachedConflicts && now - cachedConflictsAt < 12_000) return cachedConflicts;
    const curSettings = settingsStore.read();
    cachedConflicts = scanPluginConflicts({
      selfPluginId: 'hongyanmo.agy-beautify',
      settings: curSettings,
      liveDomSignals: lastLiveDomSignals,
    });
    const detectedVer = cachedConflicts?.officialStatus?.installedVersion || '';
    const detectedSrc = cachedConflicts?.officialStatus?.source || '';
    const savedVer = String(curSettings.lastSeenOfficialVersion || '').trim();
    const curMaj = Number.parseInt(detectedVer.split('.')[0], 10) || 0;
    const savedMaj = Number.parseInt(savedVer.split('.')[0], 10) || 0;
    const shouldMigrateLegacyElectronVer = Boolean(
      detectedVer && detectedSrc !== 'electron-version-file' && savedVer && savedMaj >= 30 && curMaj > 0 && curMaj < 10
    );
    if (detectedVer && (!savedVer || shouldMigrateLegacyElectronVer)) {
      settingsStore.update({ lastSeenOfficialVersion: detectedVer });
    }
    cachedConflictsAt = now;
    return cachedConflicts;
  }

  async function cleanupOrphanResidueOnServer(rawTarget = 'all') {
    const curReport = readConflictsCached(true);
    const activeStaticModules = new Set(
      (curReport?.conflicts || [])
        .filter(c => c.sourceType === 'plugin' && c.sourceEnabled)
        .map(c => c.moduleId),
    );
    const requested = Array.isArray(rawTarget)
      ? rawTarget
      : String(rawTarget || 'all').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const candidateTargets = requested.includes('all') || requested.length === 0
      ? Object.keys(RESIDUE_TARGET_TO_MODULE)
      : requested.filter(t => Object.prototype.hasOwnProperty.call(RESIDUE_TARGET_TO_MODULE, t));
    const safeTargets = candidateTargets.filter(t => !activeStaticModules.has(RESIDUE_TARGET_TO_MODULE[t]));

    if (!safeTargets.length) {
      return {
        ok: false,
        error: '对应插件当前仍处于启用状态，请先在插件管理中停用或移除后再清理页面残留',
        cleanedGlobals: [],
        cleanedNodes: [],
        conflicts: curReport,
        settings: settingsStore.read(),
      };
    }
    if (!injectorRef || typeof injectorRef.cleanupOrphanedResidue !== 'function') {
      return {
        ok: false,
        error: '页面调试通道尚未就绪，请按 Ctrl+R / ⌘R 重载窗口释放旧插件残留',
        cleanedGlobals: [],
        cleanedNodes: [],
        conflicts: curReport,
        settings: settingsStore.read(),
      };
    }
    const cleanRes = await injectorRef.cleanupOrphanedResidue(safeTargets);
    if (cleanRes?.probe && typeof cleanRes.probe === 'object') {
      lastLiveDomSignals = cleanRes.probe;
      lastLiveDomProbedAt = Date.now();
    } else {
      await refreshLiveDomSignals(true);
    }
    invalidateConflictsCache();
    const nextReport = readConflictsCached(true);
    sidecarRev++;
    void injectorRef?.tick();
    return {
      ok: true,
      cleanedGlobals: cleanRes?.cleanedGlobals || [],
      cleanedNodes: cleanRes?.cleanedNodes || [],
      conflicts: nextReport,
      settings: settingsStore.read(),
    };
  }

  function enterSafeMode() {
    const patch = {};
    for (const m of MODULES_CATALOG) patch[m.settingKey] = false;
    const next = settingsStore.update(patch);
    invalidateConflictsCache();
    sidecarRev++;
    const rep = readConflictsCached(true);
    void injectorRef?.tick();
    return { ok: true, settings: next, conflicts: rep };
  }

  function getWallpaperCatalogForPage() {
    return listWallpapers().map(({ id, name, tone, builtin, kind, dataUri }) => ({
      id,
      name,
      tone: tone || 'both',
      builtin: Boolean(builtin),
      kind,
      dataUri: kind === 'svg' ? dataUri : '',
    }));
  }

  function handleInvoke(payload = {}) {
    const { action, raw, replyId } = payload;

    if (action === 'reportLiveDomSignals') {
      if (payload.signals && typeof payload.signals === 'object') {
        lastLiveDomSignals = payload.signals;
        invalidateConflictsCache();
      }
      const rep = readConflictsCached(true);
      void injectorRef?.tick();
      return { replyId, silent: true, data: rep };
    }
    if (action === 'scanConflicts') {
      if (payload.signals && typeof payload.signals === 'object') {
        lastLiveDomSignals = payload.signals;
      }
      const rep = readConflictsCached(true);
      void injectorRef?.tick();
      return { replyId, silent: true, data: rep };
    }
    if (action === 'completeOnboarding') {
      bumpAckRev(payload);
      const modPatch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
      const next = settingsStore.update({
        ...modPatch,
        onboardingCompleted: true,
        onboardingVersion: ONBOARDING_VERSION,
      });
      invalidateConflictsCache();
      sidecarRev++;
      void injectorRef?.tick();
      const enabledCount = MODULES_CATALOG.filter(m => next[m.settingKey] !== false).length;
      return {
        replyId,
        data: { ok: true, settings: next, conflicts: readConflictsCached(true) },
        message: `✓ 已保存你的 DIY 模块组合（已启用 ${enabledCount}/${MODULES_CATALOG.length} 项模块），随时可在设置或浮窗调整`,
        isError: false,
      };
    }
    if (action === 'applyModules') {
      bumpAckRev(payload);
      const modPatch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
      const next = settingsStore.update(modPatch);
      invalidateConflictsCache();
      sidecarRev++;
      const rep = readConflictsCached(true);
      void injectorRef?.tick();
      return {
        replyId,
        data: { ok: true, settings: next, conflicts: rep },
        message: payload.toast || '',
        silent: !payload.toast,
        isError: false,
      };
    }
    if (action === 'enterSafeMode') {
      const res = enterSafeMode();
      return {
        replyId,
        data: res,
        message: `🛡️ 已进入安全模式（全部 ${MODULES_CATALOG.length} 项模块已静音），Antigravity 已恢复原生外观，可随时重新勾选启用`,
        isError: false,
      };
    }
    if (action === 'ackOfficialVersion') {
      const ver = String(payload.version || '').trim().slice(0, 40);
      if (ver) settingsStore.update({ lastSeenOfficialVersion: ver });
      invalidateConflictsCache();
      sidecarRev++;
      void injectorRef?.tick();
      return { replyId, silent: true, data: readConflictsCached(true) };
    }
    if (action === 'cleanupOrphanResidue') {
      return cleanupOrphanResidueOnServer(payload.target || 'all').then(res => {
        const cleanedTotal = (res.cleanedGlobals?.length || 0) + (res.cleanedNodes?.length || 0);
        return {
          replyId,
          data: res,
          message: res.ok
            ? (cleanedTotal > 0 ? `✓ 已清理 ${cleanedTotal} 处旧插件页面残留，冲突已解除！` : '✓ 当前窗口已无对应残留，可刷新确认')
            : (res.error || '清理残留失败'),
          isError: !res.ok,
        };
      });
    }

    if (action === 'previewOffice') {
      return { replyId, silent: true, data: previewOfficeFile(raw) };
    }
    if (action === 'previewOfficeStat') {
      return { replyId, silent: true, data: statOfficeFile(raw) };
    }

    if (action === 'refreshTelemetry') {
      void injectorRef?.tick();
      return { ok: true, silent: true };
    }
    if (action === 'refreshDashboard') {
      void readUsageCachedAsync(true).then(() => injectorRef?.tick());
      return { ok: true, silent: true };
    }
    if (action === 'updateSettings') {
      bumpAckRev(payload);
      const patch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
      if (!('activePreset' in patch)) patch.activePreset = 'custom';
      settingsStore.update(patch);
      invalidateConflictsCache();
      void injectorRef?.tick();
      return { ok: true, silent: true };
    }
    if (action === 'applyPreset') {
      bumpAckRev(payload);
      const patch = getPresetPatch(payload.presetId);
      if (!patch) return { message: '未找到该预设方案', isError: true };
      settingsStore.update(patch);
      void injectorRef?.tick();
      const meta = PRESETS.find(p => p.id === payload.presetId);
      return { message: `已切换风格：${meta?.name || payload.presetId}`, isError: false };
    }
    if (action === 'uploadWallpaper') {
      bumpAckRev(payload);
      try {
        const id = saveCustomWallpaper(payload.filename, payload.dataUri);
        settingsStore.update({ wallpaperId: id, activePreset: 'custom' });
        void injectorRef?.tick();
        return { message: `已应用自定义壁纸：${payload.filename}`, isError: false };
      } catch (err) {
        return { message: `导入壁纸失败：${err.message}`, isError: true };
      }
    }
    if (action === 'deleteWallpaper') {
      bumpAckRev(payload);
      const id = String(payload.id || '');
      deleteCustomWallpaper(id);
      if (settingsStore.read().wallpaperId === id) {
        settingsStore.update({ wallpaperId: 'none', activePreset: 'custom' });
      }
      void injectorRef?.tick();
      return { message: '已删除自定义壁纸', isError: false };
    }

    if (!raw) return { message: '未检测到文件路径', isError: true };
    if (action === 'reveal') {
      const res = revealInFileManager(raw);
      if (!res.ok) return { message: res.error || '打开文件夹失败', isError: true };
      settingsStore.recordReveal({ path: res.localPath, folder: res.folderPath, name: basename(res.localPath) || res.localPath });
      return {
        message: res.fallback ? `原文件不存在，已打开上级目录：${res.folderPath}` : `已打开所在文件夹：${res.folderPath}`,
        isError: false,
        result: res,
      };
    }
    if (action === 'open') {
      const res = openTargetWithDefaultApp(raw);
      if (!res.ok) return { message: res.error || '打开文件失败', isError: true };
      settingsStore.recordReveal({ path: res.localPath, folder: res.folderPath, name: basename(res.localPath) || res.localPath });
      return { message: `已打开：${basename(res.targetPath) || res.targetPath}`, isError: false, result: res };
    }
    if (action === 'terminal') {
      const res = openTerminalInFolder(raw);
      if (!res.ok) return { message: res.error || '打开终端失败', isError: true };
      return { message: `已在终端打开：${res.folderPath}`, isError: false, result: res };
    }
    return { message: `未知操作: ${action}`, isError: true };
  }

  const injector = startBeautifyInjector({
    cdpPort,
    productRoots,
    getSettings: () => ({ ...settingsStore.read(), _agyDockManaged: true }),
    getSettingsMeta: () => ({ ackClientRev, sidecarRev }),
    getWallpaperDataUri: id => resolveWallpaperDataUri(id),
    getWallpaperCatalog: () => getWallpaperCatalogForPage(),
    getPresets: () => PRESETS.map(({ id, name, desc, icon, patch }) => ({ id, name, desc, icon, patch })),
    getModulesMeta: () => ({ modules: MODULES_CATALOG, profiles: MODULE_PROFILES, onboardingVersion: ONBOARDING_VERSION }),
    isFreshInstall: () => !settingsStore.existedAtStart,
    getTelemetry: async (convId, meta = {}) => ({
      context: telemetryEngine.getConversationMetrics(convId),
      quotas: await telemetryEngine.fetchQuota({ preferredHttpsPort: meta.httpsPort || 0, productRoots }),
      dashboard: await readUsageCachedAsync(false),
      conflicts: readConflictsCached(false),
    }),
    onInvoke: handleInvoke,
    onStatus: s => { lastStatus = s; },
  });
  injectorRef = injector;

  return {
    injector,
    settingsStore,
    telemetryEngine,
    productRoots,
    handleInvoke,
    getLastStatus: () => lastStatus,
    bumpSidecarRev: () => { sidecarRev++; },
  };
}
