import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const launcherDir = resolve(homedir(), '.local/bin/pac-opencode-node');
export const configFile = process.env.PAC_OPENCODE_CONFIG || resolve(homedir(), '.config/pac-opencode/runtime.json');
export function executable(name, search = process.env.PATH || '') {
  for (const folder of search.split(delimiter)) {
    if (!folder || resolve(folder).toLowerCase() === launcherDir.toLowerCase()) continue;
    for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']) {
      const candidate = resolve(folder, name + suffix);
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  }
  throw new Error(`Executable not found: ${name}. Install it or configure its absolute path.`);
}
export function settings(overrides = {}) {
  const saved = { ...(existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}), ...overrides };
  let native = process.env.PAC_OPENCODE_BINARY || saved.native;
  if (!native) {
    const found = executable('opencode');
    const shim = /\.exe$/i.test(found) ? found.replace(/\.exe$/i, '.shim') : null;
    native = shim && existsSync(shim) ? readFileSync(shim, 'utf8').match(/^path\s*=\s*"([^"]+)"/m)?.[1] : found;
  }
  if (!native || !existsSync(native)) throw new Error('Configure an existing stock OpenCode binary with --native.');
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(native)) throw new Error('Use --native with the actual stock OpenCode .exe, not a shell shim.');
  return { projectsRoot: resolve(repoRoot, '../..'), controllerProjectsRoot: '/repos',
    runtimeRoot: resolve(dirname(configFile), 'workstation'),
    controller: 'claude-workstation', bridgeUrl: 'http://127.0.0.1:18790',
    shell: process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash',
    ...saved, native };
}
