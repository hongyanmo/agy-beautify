import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function normalizeWinDrive(p) {
  return p.replace(/^[a-z]:/, ch => ch.toUpperCase());
}

export function stripLocationSuffix(raw) {
  let value = String(raw ?? '').trim();
  value = value.replace(/#L?\d+(?:-L?\d+)?$/i, '');
  const winDrive = /^[A-Za-z]:/.test(value);
  const body = winDrive ? value.slice(2) : value;
  const cleanedBody = body.replace(/:(\d+)(?::(\d+))?$/, '');
  return (winDrive ? value.slice(0, 2) : '') + cleanedBody;
}

export function uriOrPathToLocal(raw, { platform = process.platform, home = homedir(), existsCheck = null } = {}) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!value) return '';
  if (/^(?:https?|mailto|javascript|data|blob|sidecar|customization|plugin|conversation):/i.test(value)) {
    return '';
  }

  const p = platform === 'win32' ? path.win32 : path.posix;

  if (/^file:\//i.test(value)) {
    const hashIdx = value.indexOf('#');
    if (hashIdx !== -1) value = value.slice(0, hashIdx);
    const queryIdx = value.indexOf('?');
    if (queryIdx !== -1) value = value.slice(0, queryIdx);
    if (platform === 'win32') {
      try {
        value = fileURLToPath(value);
      } catch {
        let rest = value.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^file:/i, '');
        rest = safeDecode(rest);
        if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
        else if (!rest.startsWith('/') && rest.includes('/')) rest = '\\\\' + rest;
        value = rest.replace(/\//g, '\\');
      }
      return normalizeWinDrive(p.normalize(stripLocationSuffix(value)));
    }
    try {
      value = fileURLToPath(value);
    } catch {
      value = safeDecode(value.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^file:/i, ''));
    }
    return p.normalize(stripLocationSuffix(value));
  }

  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = p.join(home, value.slice(2));
  }

  const rawCandidate = value.replace(/#L?\d+(?:-L?\d+)?$/i, '');
  const canKeepRaw = typeof existsCheck === 'function' && existsCheck(rawCandidate);
  const stripped = canKeepRaw ? rawCandidate : stripLocationSuffix(value);

  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(stripped)) {
    return normalizeWinDrive(path.win32.normalize(stripped.slice(1)));
  }
  if (/^[A-Za-z]:[\\/]/.test(stripped) || /^\\\\[^\\]/.test(stripped)) {
    return normalizeWinDrive(path.win32.normalize(stripped));
  }
  if (stripped.startsWith('/')) {
    return path.posix.normalize(stripped);
  }
  return '';
}

export function resolveRevealTarget(raw, { platform = process.platform, home = homedir(), statImpl = statSync } = {}) {
  const existsCheck = p => {
    try { statImpl(p); return true; } catch { return false; }
  };
  const localPath = uriOrPathToLocal(raw, { platform, home, existsCheck });
  if (!localPath) {
    return { ok: false, exists: false, localPath: '', error: '无法识别有效的本地文件路径' };
  }
  const p = (platform === 'win32' || /^[A-Za-z]:|^\\\\/.test(localPath)) ? path.win32 : path.posix;
  try {
    const st = statImpl(localPath);
    const isDirectory = typeof st?.isDirectory === 'function' ? st.isDirectory() : false;
    return {
      ok: true,
      exists: true,
      isDirectory,
      fallback: false,
      localPath,
      targetPath: localPath,
      folderPath: isDirectory ? localPath : p.dirname(localPath),
    };
  } catch {
    let cur = p.dirname(localPath);
    while (cur) {
      try {
        const st = statImpl(cur);
        const isDirectory = typeof st?.isDirectory === 'function' ? st.isDirectory() : true;
        const folderPath = isDirectory ? cur : p.dirname(cur);
        return {
          ok: true,
          exists: false,
          isDirectory: true,
          fallback: true,
          localPath,
          targetPath: folderPath,
          folderPath,
        };
      } catch {
        const next = p.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
    return { ok: false, exists: false, localPath, error: `路径不存在: ${localPath}` };
  }
}

export function buildExplorerSelectArgs(targetPath) {
  return [`/select,"${String(targetPath).replace(/"/g, '')}"`];
}

export function spawnDetached(command, args, options = {}) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
  child.unref();
  return child;
}

function commandExistsOnLinux(cmd, checkImpl = null) {
  if (typeof checkImpl === 'function') return Boolean(checkImpl(cmd));
  try {
    const res = spawnSync('which', [cmd], { stdio: 'ignore', timeout: 1500 });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function posixPathToFileUrl(posixPath) {
  const norm = String(posixPath || '').replace(/\\/g, '/');
  const encoded = norm
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
  return 'file://' + (encoded.startsWith('/') ? encoded : '/' + encoded);
}

export function buildLinuxRevealCommand(resolved, { hasCommand = null, env = process.env, skipDbus = false } = {}) {
  const canUse = cmd => commandExistsOnLinux(cmd, hasCommand);
  const hasDbusSession = Boolean(env && env.DBUS_SESSION_BUS_ADDRESS);
  if (!skipDbus && !resolved.isDirectory && hasDbusSession && canUse('dbus-send')) {
    const fileUrl = posixPathToFileUrl(resolved.targetPath);
    return {
      command: 'dbus-send',
      args: [
        '--session',
        '--dest=org.freedesktop.FileManager1',
        '--type=method_call',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1.ShowItems',
        `array:string:${fileUrl}`,
        'string:',
      ],
    };
  }
  if (!resolved.isDirectory) {
    if (canUse('dolphin')) return { command: 'dolphin', args: ['--select', resolved.targetPath] };
    if (canUse('nautilus')) return { command: 'nautilus', args: ['--select', resolved.targetPath] };
    if (canUse('nemo')) return { command: 'nemo', args: [resolved.targetPath] };
    if (canUse('caja')) return { command: 'caja', args: ['--select', resolved.targetPath] };
  }
  if (canUse('thunar')) return { command: 'thunar', args: [resolved.folderPath] };
  return { command: 'xdg-open', args: [resolved.folderPath] };
}

export function buildLinuxTerminalCommand(folderPath, { hasCommand = null } = {}) {
  const canUse = cmd => commandExistsOnLinux(cmd, hasCommand);
  const candidates = [
    ['gnome-terminal', ['--working-directory', folderPath]],
    ['kgx', ['--working-directory', folderPath]],
    ['ptyxis', ['--working-directory', folderPath]],
    ['konsole', ['--workdir', folderPath]],
    ['xfce4-terminal', ['--working-directory', folderPath]],
    ['tilix', ['--working-directory', folderPath]],
    ['mate-terminal', ['--working-directory', folderPath]],
    ['alacritty', ['--working-directory', folderPath]],
    ['kitty', ['--directory', folderPath]],
    ['wezterm', ['start', '--cwd', folderPath]],
    ['ghostty', [`--working-directory=${folderPath}`]],
    ['foot', ['--working-directory', folderPath]],
    ['terminator', ['--working-directory', folderPath]],
    ['lxterminal', ['--working-directory=' + folderPath]],
    ['xterm', ['-e', `cd "${String(folderPath).replace(/"/g, '\\"')}" && exec "\${SHELL:-/bin/bash}"`]],
    ['x-terminal-emulator', []],
  ];
  for (const [cmd, args] of candidates) {
    if (canUse(cmd)) return { command: cmd, args };
  }
  return { command: 'x-terminal-emulator', args: [] };
}

export function revealInFileManager(raw, { platform = process.platform, statImpl = statSync, spawnImpl = spawnDetached, hasCommand = null, env = process.env } = {}) {
  const resolved = resolveRevealTarget(raw, { platform, statImpl });
  if (!resolved.ok) return resolved;
  if (platform === 'win32') {
    if (resolved.isDirectory) {
      spawnImpl('explorer.exe', [resolved.folderPath], { windowsHide: false });
    } else {
      spawnImpl('explorer.exe', buildExplorerSelectArgs(resolved.targetPath), {
        windowsHide: false,
        windowsVerbatimArguments: true,
      });
    }
    return resolved;
  }
  if (platform === 'darwin') {
    spawnImpl('open', resolved.isDirectory ? [resolved.folderPath] : ['-R', resolved.targetPath]);
    return resolved;
  }
  const cmd = buildLinuxRevealCommand(resolved, { hasCommand, env });
  // On live Linux, verify D-Bus FileManager1 actually succeeds; if WM lacks FileManager1 (e.g. Sway/i3/XFCE), seamlessly fall back
  if (cmd.command === 'dbus-send' && spawnImpl === spawnDetached) {
    try {
      const checkArgs = [...cmd.args];
      checkArgs.splice(1, 0, '--print-reply');
      const res = spawnSync('dbus-send', checkArgs, { stdio: 'ignore', timeout: 1800 });
      if (res.status === 0) return resolved;
    } catch {}
    const fb = buildLinuxRevealCommand(resolved, { hasCommand, env, skipDbus: true });
    spawnImpl(fb.command, fb.args);
    return resolved;
  }
  spawnImpl(cmd.command, cmd.args);
  return resolved;
}

export function openTargetWithDefaultApp(raw, { platform = process.platform, statImpl = statSync, spawnImpl = spawnDetached } = {}) {
  const resolved = resolveRevealTarget(raw, { platform, statImpl });
  if (!resolved.ok) return resolved;
  if (platform === 'win32') {
    spawnImpl('explorer.exe', [resolved.targetPath], { windowsHide: false });
    return resolved;
  }
  if (platform === 'darwin') {
    spawnImpl('open', [resolved.targetPath]);
    return resolved;
  }
  spawnImpl('xdg-open', [resolved.targetPath]);
  return resolved;
}

export function openTerminalInFolder(raw, { platform = process.platform, statImpl = statSync, spawnImpl = spawnDetached, hasCommand = null } = {}) {
  const resolved = resolveRevealTarget(raw, { platform, statImpl });
  if (!resolved.ok) return resolved;
  if (platform === 'win32') {
    const escaped = resolved.folderPath.replace(/'/g, "''");
    const sysRoot = process.env.SystemRoot;
    const psExe = sysRoot
      ? path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    try {
      spawnImpl('wt.exe', ['-d', resolved.folderPath], { windowsHide: false });
    } catch {
      spawnImpl(psExe, ['-NoExit', '-Command', `Set-Location -LiteralPath '${escaped}'`], { windowsHide: false });
    }
    return resolved;
  }
  if (platform === 'darwin') {
    spawnImpl('open', ['-a', 'Terminal', resolved.folderPath]);
    return resolved;
  }
  const cmd = buildLinuxTerminalCommand(resolved.folderPath, { hasCommand });
  spawnImpl(cmd.command, cmd.args, { cwd: resolved.folderPath });
  return resolved;
}
