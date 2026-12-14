import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { launcherDir, executable } from './runtime-config.mjs';

// Any OS service manager can run this command; the integration needs no PowerShell.
const windowsPackage = resolve(homedir(), 'AppData/Roaming/npm/node_modules/@twsxtd/hapi/node_modules/@twsxtd/hapi-win32-x64/bin/hapi.exe');
const hapi = process.env.PAC_HAPI_BINARY || (process.platform === 'win32' && existsSync(windowsPackage) ? windowsPackage : executable('hapi'));
const args = process.argv.slice(2);
if (args[0] === '--restart-runner') {
  const result = spawnSync(hapi, ['runner', 'stop'], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
  args.splice(0, 1, 'runner', 'start');
}
const child = spawn(hapi, args, { stdio: 'inherit', windowsHide: true,
  env: { ...process.env, PATH: launcherDir + delimiter + process.env.PATH } });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
