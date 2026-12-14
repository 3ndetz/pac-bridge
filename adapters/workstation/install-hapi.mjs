import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { configFile, launcherDir, settings } from './runtime-config.mjs';

function replaceFile(path, contents, mode) {
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(pending, contents, { flag: 'wx', mode });
    renameSync(pending, path);
  } finally {
    if (existsSync(pending)) unlinkSync(pending);
  }
}

export function install(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: {
    native: { type: 'string' }, 'projects-root': { type: 'string' }, 'runtime-root': { type: 'string' },
    'controller-projects-root': { type: 'string' }, controller: { type: 'string' },
    'bridge-url': { type: 'string' }, shell: { type: 'string' }, restore: { type: 'boolean' },
  } });
  mkdirSync(launcherDir, { recursive: true });
  if (values.restore) {
    for (const name of ['opencode', 'opencode.cmd', 'opencode.exe', 'opencode.shim']) {
      const path = resolve(launcherDir, name); if (existsSync(path)) unlinkSync(path);
    }
    console.log('Removed the independent launcher; installed vendor packages are unchanged.'); return;
  }
  const old = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
  const changes = Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
  mkdirSync(dirname(configFile), { recursive: true });
  const config = settings({ ...old, ...changes });
  config.projectsRoot = resolve(config.projectsRoot);
  config.native = resolve(config.native);
  config.runtimeRoot = resolve(config.runtimeRoot);
  replaceFile(configFile, JSON.stringify(config, null, 2) + '\n', 0o600);
  const router = fileURLToPath(new URL('./hapi-opencode.mjs', import.meta.url));
  if (process.platform === 'win32') {
    replaceFile(resolve(launcherDir, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${router}" %*\r\n`);
    for (const name of ['opencode.exe', 'opencode.shim']) { const path = resolve(launcherDir, name); if (existsSync(path)) unlinkSync(path); }
  } else {
    const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
    const path = resolve(launcherDir, 'opencode');
    replaceFile(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(router)} "$@"\n`, 0o755);
  }
  console.log(`Installed ${launcherDir}\nConfiguration: ${configFile}\nRun HAPI with: node ${fileURLToPath(new URL('./run-hapi.mjs', import.meta.url))} runner start-sync --workspace-root ${config.projectsRoot}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) install();
