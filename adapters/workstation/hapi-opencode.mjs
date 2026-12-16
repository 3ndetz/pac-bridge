// ACP router: native OpenCode models stay native; PAC models use central Claude.
// The upstream Claude ACP adapter owns tools, streaming, permissions and cancellation.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { settings } from './runtime-config.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const config = settings();
const native = config.native;
const prefix = 'pac/';
const requestTimeoutMs = 60_000;
const resumeTimeoutMs = 180_000;
let centralOptions = [];
let nativeOptions = [];
let discovering;
const args = process.argv.slice(2);
if (args[0] !== 'acp') {
  const result = spawnSync(native, args, { stdio: 'inherit', windowsHide: true });
  process.exit(result.status ?? 1);
}
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const sessions = new Map();
const stateDir = resolve(config.runtimeRoot, 'hapi-opencode');
mkdirSync(stateDir, { recursive: true });
const stateFile = id => resolve(stateDir, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
let init;
let serial = 0;
let closed = false;
const peers = new Set();
const requests = new Map();

function peer(command, argv, options = {}) {
  const child = spawn(command, argv, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...options });
  const p = { child, pending: new Map(), session: null };
  peers.add(p);
  child.stderr.on('data', data => process.stderr.write(data));
  createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (p.pending.has(message.id)) {
      const item = p.pending.get(message.id);
      p.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) {
        const error = new Error(message.error.message);
        error.rpc = message.error;
        item.reject(error);
      } else item.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      const id = `pac-request-${++serial}`;
      requests.set(id, { peer: p, id: message.id });
      message.id = id;
    }
    if (!p.silent) send(p.session ? outward(message, p.session) : message);
  });
  const reject = error => {
    for (const item of p.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    p.pending.clear();
    for (const [id, request] of requests) if (request.peer === p) requests.delete(id);
    peers.delete(p);
  };
  child.on('error', reject);
  child.on('exit', code => reject(new Error(`ACP child exited (${code})`)));
  return p;
}
function call(p, method, params, timeout = requestTimeoutMs) {
  return new Promise((resolveCall, reject) => {
    const id = `pac-internal-${++serial}`;
    const timer = timeout ? setTimeout(() => {
      p.pending.delete(id);
      reject(new Error(`ACP request timed out: ${method}`));
    }, timeout) : null;
    p.pending.set(id, { resolve: resolveCall, reject, timer });
    p.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(p, method, params) {
  p.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}
async function discoverModels() {
  if (!discovering) discovering = (async () => {
    const probe = peer('docker', ['exec', '-i', '-u', 'abc', '-e', 'HOME=/config',
      '-e', 'CLAUDE_CONFIG_DIR=/config/.claude', config.controller, 'claude-agent-acp']);
    probe.silent = true;
    try {
      await call(probe, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
      const opened = await call(probe, 'session/new', { cwd: '/tmp', mcpServers: [] });
      centralOptions = opened.configOptions?.find(o => o.category === 'model')?.options || [];
      if (!centralOptions.length) throw new Error('Central Claude Code returned no selectable models');
    } finally { probe.child.stdin.end(); }
  })();
  return discovering;
}
function catalog(input, central = false) {
  const result = structuredClone(input);
  const option = result.configOptions?.find(o => o.category === 'model');
  const choices = centralOptions.map(o => ({ ...o, value: prefix + o.value, name: `${o.name} (PAC controller)` }));
  if (option) {
    if (central) {
      option.currentValue = option.currentValue?.startsWith(prefix) ? option.currentValue : prefix + option.currentValue;
      option.options = [...nativeOptions, ...choices];
    } else for (const choice of choices) if (!option.options.some(o => o.value === choice.value)) option.options.push(choice);
  }
  result.models ??= { currentModelId: option?.currentValue, availableModels: (option?.options || []).map(o => ({ modelId: o.value, name: o.name })) };
  if (central) result.models.currentModelId = option?.currentValue;
  for (const choice of choices) if (!result.models.availableModels.some(o => o.modelId === choice.value)) result.models.availableModels.push({ modelId: choice.value, name: choice.name });
  return result;
}
function outward(message, session) {
  // Native path-bearing notifications refer to the selected Windows project.
  const walk = value => {
    if (typeof value === 'string') return value === session.centralId ? session.id : value.replace(/\/repo(?=\/|$)/g, session.cwd.replaceAll('\\', '/'));
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  const converted = walk(message);
  if (converted.params?.update?.sessionUpdate === 'config_option_update') converted.params.update = catalog(converted.params.update, true);
  return converted.configOptions ? catalog(converted, true) : converted;
}
const base = peer(native, args);
async function freePort() {
  const server = createServer();
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const port = server.address().port;
  await new Promise(yes => server.close(yes));
  return port;
}
function attach(session) {
  if (!session.attaching) session.attaching = attachInner(session).catch(async error => {
    const children = [session.startingCentral?.child, session.body];
    delete session.startingCentral;
    delete session.body;
    await Promise.all(children.filter(Boolean).map(child => new Promise(resolveExit => {
      if (child.exitCode !== null || child.signalCode !== null) return resolveExit();
      const finish = () => { clearTimeout(timeout); child.off('exit', finish); resolveExit(); };
      const timeout = setTimeout(finish, 5000);
      child.once('exit', finish);
      child.kill();
    })));
    session.attaching = null;
    throw error;
  });
  return session.attaching;
}
async function attachInner(session) {
  if (session.central) return;
  const cwd = resolve(session.cwd);
  const repos = resolve(config.projectsRoot);
  const sub = relative(repos, cwd);
  if (sub.startsWith('..') || /^[A-Za-z]:/.test(sub)) throw new Error(`PAC requires a shared project under ${repos}`);
  const name = `hapi-${createHash('sha256').update(session.id).digest('hex').slice(0, 16)}`;
  const secretDir = resolve(config.runtimeRoot, 'bridge-secrets');
  if (!existsSync(resolve(secretDir, `${name}.token`))) {
    const issued = spawnSync(process.execPath, [resolve(here, '../../tokens.mjs'), 'add-client', name], {
      env: { ...process.env, PAC_SECRETS: secretDir, PAC_TOKENS_DIR: resolve(config.runtimeRoot, 'bridge') }, encoding: 'utf8', windowsHide: true,
    });
    if (issued.status !== 0) throw new Error('Could not register the scoped PAC client');
  }
  const port = await freePort();
  const clientToken = readFileSync(resolve(secretDir, `${name}.token`), 'utf8').trim();
  session.body = spawn(native, ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PAC_BRIDGE_URL: config.bridgeUrl.replace(/^http/, 'ws') + '/client', PAC_CLIENT_NAME: name,
      PAC_CLIENT_TOKEN: clientToken, PAC_EVENTS_PORT: '0', PAC_CLIENT_SHELL: config.shell,
      OPENCODE_DB: resolve(stateDir, `${name}.db`),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [pathToFileURL(resolve(here, 'plugin/pac-bridge.js')).href] }),
    },
  });
  let bodyError;
  session.body.on('error', error => { bodyError = error; });
  session.body.stderr.on('data', data => process.stderr.write(data));
  // Waking /config loads the plugin; /clients confirms its connection, not just HTTP readiness.
  const token = readFileSync(resolve(secretDir, `brain-${name}.token`), 'utf8').trim();
  let ready = false;
  const deadline = Date.now() + requestTimeoutMs;
  let wakePending = false;
  while (Date.now() < deadline && !closed) {
    if (bodyError) throw bodyError;
    if (session.body.exitCode !== null || session.body.signalCode !== null) throw new Error('The target OpenCode process exited before PAC connected');
    // The plugin can register while OpenCode is still building its config response.
    if (!wakePending) {
      wakePending = true;
      void fetch(`http://127.0.0.1:${port}/config`, { signal: AbortSignal.timeout(10000) })
        .then(response => response.body?.cancel())
        .catch(() => {})
        .finally(() => { wakePending = false; });
    }
    try {
      const clients = await (await fetch(config.bridgeUrl + '/clients', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })).json();
      const entries = Array.isArray(clients) ? clients : clients.clients || [];
      if (entries.some(x => x.client === name && x.info?.pid === session.body.pid)) { ready = true; break; }
    } catch {}
    await new Promise(yes => setTimeout(yes, 250));
  }
  if (!ready) throw new Error('The target OpenCode PAC plugin did not connect');
  const remoteRoot = cwd.replaceAll('\\', '/');
  const remoteTemp = tmpdir().replaceAll('\\', '/');
  const gitPath = path => path.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const mapping = `/repo=${remoteRoot};/repo=${gitPath(remoteRoot)};/tmp=${remoteTemp};/tmp=${gitPath(remoteTemp)}`;
  const central = peer('docker', ['exec', '-i', '-u', 'abc', '-e', 'HOME=/config', '-e', 'PAC_BRAIN_TOKEN',
    '-e', 'PAC_RW=/repo', '-e', `PAC_PATH_MAP=${mapping}`, config.controller,
    'claude-bridge', name, `${config.controllerProjectsRoot}/${sub.replaceAll('\\', '/')}`, '/repo', '/repo', '--acp'],
    { env: { ...process.env, PAC_BRAIN_TOKEN: token } });
  session.startingCentral = central;
  central.session = session;
  await call(central, 'initialize', { ...init, clientCapabilities: { ...init.clientCapabilities, fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  const opened = await call(central, session.savedCentralId ? 'session/load' : 'session/new', {
    cwd: '/repo', mcpServers: [], ...(session.savedCentralId ? { sessionId: session.savedCentralId } : {}),
    _meta: { claudeCode: { options: { model: (session.model || 'pac/default').slice(prefix.length) } } },
  }, session.savedCentralId ? resumeTimeoutMs : requestTimeoutMs);
  session.centralId = opened.sessionId ?? session.savedCentralId;
  session.centralConfig = opened.configOptions;
  saveSession(session);
  session.central = central;
  delete session.startingCentral;
}
function saveSession(session) {
  writeFileSync(stateFile(session.id), JSON.stringify({ cwd: session.cwd, centralId: session.centralId, model: session.model, selected: session.selected !== false }));
}
async function handle(message) {
  if (!message.method) {
    const destination = requests.get(message.id);
    if (destination) { requests.delete(message.id); destination.peer.child.stdin.write(JSON.stringify({ ...message, id: destination.id }) + '\n'); }
    return;
  }
  const { method, params = {} } = message;
  let result;
  if (method === 'initialize') { init = params; result = await call(base, method, params); }
  else if (method === 'session/new' || method === 'session/load') {
    [result] = await Promise.all([call(base, method, params), discoverModels()]);
    nativeOptions = structuredClone(result.configOptions?.find(o => o.category === 'model')?.options || []);
    const id = result.sessionId || params.sessionId;
    const session = { id, cwd: params.cwd };
    sessions.set(id, session);
    if (existsSync(stateFile(id))) {
      const saved = JSON.parse(readFileSync(stateFile(id), 'utf8'));
      session.savedCentralId = saved.centralId;
      session.selected = saved.selected !== false;
      session.model = saved.model;
    }
    result = catalog(result);
    if (session.selected) {
      result.models.currentModelId = session.model;
      const option = result.configOptions?.find(o => o.category === 'model');
      if (option) option.currentValue = session.model;
    }
  } else {
    const session = sessions.get(params.sessionId);
    const selection = method === 'session/set_model' ? params.modelId : method === 'session/set_config_option' && params.configId === 'model' ? params.value : null;
    if (session && selection?.startsWith(prefix)) {
      const centralModel = selection.slice(prefix.length);
      // Existing saved full Claude model IDs remain resumable after aliases change.
      if (!centralOptions.some(o => o.value === centralModel) && selection !== session.model) throw new Error('Model is not in the central Claude Code catalog');
      const alreadyAttached = !!session.central;
      session.model = selection;
      await attach(session);
      session.selected = true;
      if (alreadyAttached) {
        const updated = await call(session.central, 'session/set_config_option', { sessionId: session.centralId, configId: 'model', value: centralModel });
        session.centralConfig = updated.configOptions || session.centralConfig;
      }
      saveSession(session);
      result = method === 'session/set_model' ? {} : catalog({ configOptions: session.centralConfig }, true);
    } else if (session && selection) {
      session.selected = false;
      result = await call(base, method, params);
      if (existsSync(stateFile(session.id))) {
        const saved = JSON.parse(readFileSync(stateFile(session.id), 'utf8'));
        writeFileSync(stateFile(session.id), JSON.stringify({ ...saved, selected: false }));
      }
    } else if (session?.selected) {
      await attach(session);
      const mapped = { ...params, sessionId: session.centralId };
      if (method === 'session/set_mode') mapped.modeId = ({ build: 'default', plan: 'plan', yolo: 'bypassPermissions', default: 'default' })[params.modeId] || 'default';
      if (message.id === undefined) { notify(session.central, method, mapped); return; }
      result = await call(session.central, method, mapped, method === 'session/prompt' ? 0 : 60000);
      result = outward(result, session);
    } else {
      if (message.id === undefined) { notify(base, method, params); return; }
      result = await call(base, method, params, method === 'session/prompt' ? 0 : 60000);
      if (result.configOptions) result = catalog(result);
    }
  }
  if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result });
}
function shutdown() {
  if (closed) return;
  closed = true;
  for (const session of sessions.values()) session.body?.kill();
  for (const p of peers) p.child.kill();
  setTimeout(() => process.exit(0), 300).unref();
}
createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  handle(message).catch(error => {
    if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: error.rpc || { code: -32603, message: error.message } });
  });
}).on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
