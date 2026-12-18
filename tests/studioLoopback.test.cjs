// Studio 0.751 and newer refuses HttpService requests to literal private or
// loopback IPs ("Request to private/reserved IP addresses is not allowed").
// The Luau that runs in Studio must reach VS Code by host name (localhost),
// and the bridge must answer on both loopback addresses localhost may
// resolve to.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { LiveSyncBridge } = require('../out/liveSyncBridge');
const { buildStudioPluginScript, STUDIO_PLUGIN_REVISION } = require('../out/studioPluginTemplate');
const { buildLiveSyncJobScript } = require('../out/liveSyncScriptTemplate');
const { buildStudioBootstrapScript } = require('../out/bootstrapTemplate');
const { buildLuauStudioHealthHelpers } = require('../out/luauStudioHealthTemplate');
const { readInstalledPluginSettings, updateOutdatedStudioPlugin } = require('../out/studioRunner');

const LOOPBACK_LITERAL = /127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|\[0*:(0*:)*0*:0*1\]/;

test('no generated Studio Luau names a loopback IP literal', () => {
 const generated = {
  plugin: buildStudioPluginScript(34873),
  'plugin (debug)': buildStudioPluginScript(34873, true),
  'live-sync job': buildLiveSyncJobScript(),
  'bootstrap (package)': buildStudioBootstrapScript(),
  'bootstrap (game)': buildStudioBootstrapScript(undefined, undefined, { layout: 'game' }),
  'health check': buildLuauStudioHealthHelpers(),
 };
 for (const [name, luau] of Object.entries(generated)) {
  const match = LOOPBACK_LITERAL.exec(luau);
  assert.equal(match, null, `${name} contains ${match?.[0]}: Studio 0.751+ refuses requests to it`);
 }
 assert.match(generated.plugin, /"http:\/\/localhost:" \.\. tostring\(candidate\)/, 'the plugin reaches VS Code by host name');
});

test('the plugin carries its revision, and the installer reads it back', () => {
 const settings = readInstalledPluginSettings(buildStudioPluginScript(34900, true));
 assert.deepEqual(settings, { revision: STUDIO_PLUGIN_REVISION, port: 34900, debug: true });
 assert.ok(STUDIO_PLUGIN_REVISION >= 1);
 // A plugin from before the stamp (0.12.4 and older) is revision 0.
 assert.deepEqual(readInstalledPluginSettings('--!strict\nlocal BASE_PORT = 34873\nlocal DEBUG = false\n'),
  { revision: 0, port: 34873, debug: false });
});

test('an outdated installed plugin is rewritten, keeping its port and debug value', { skip: !['win32', 'darwin'].includes(process.platform) }, t => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lunit-home-'));
 const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
 process.env.HOME = home;
 process.env.USERPROFILE = home;
 t.after(() => {
  for (const [key, value] of Object.entries(saved)) {
   if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
 });
 assert.deepEqual(updateOutdatedStudioPlugin(34873), { updated: false }, 'nothing installed: nothing to update');
 const dir = process.platform === 'win32'
  ? path.join(home, 'AppData', 'Local', 'Roblox', 'Plugins')
  : path.join(home, 'Documents', 'Roblox', 'Plugins');
 fs.mkdirSync(dir, { recursive: true });
 const file = path.join(dir, 'LunitStudioBridge.lua');
 fs.writeFileSync(file, '--!strict\nlocal BASE_PORT = 34900\nlocal DEBUG = true\nlocal baseUrl = "http://127.0.0.1:" .. tostring(candidate)\n');
 const result = updateOutdatedStudioPlugin(34873, false);
 assert.deepEqual(result, { updated: true, installedPath: file });
 const text = fs.readFileSync(file, 'utf8');
 assert.deepEqual(readInstalledPluginSettings(text), { revision: STUDIO_PLUGIN_REVISION, port: 34900, debug: true });
 assert.equal(LOOPBACK_LITERAL.exec(text), null);
 assert.deepEqual(updateOutdatedStudioPlugin(34873), { updated: false }, 'a current plugin is left alone');
});

async function ipv6Available() {
 const probe = net.createServer();
 try {
  probe.listen(0, '::1');
  await once(probe, 'listening');
  return true;
 } catch {
  return false;
 } finally {
  probe.close();
 }
}

/** A port free on both 127.0.0.1 and ::1, along with the next `extra` ports. */
async function freePortPair(extra = 0) {
 for (let attempt = 0; attempt < 50; attempt++) {
  const base = 40000 + Math.floor(Math.random() * 20000);
  const held = [];
  let free = true;
  for (let port = base; port <= base + extra && free; port++) {
   for (const host of ['127.0.0.1', '::1']) {
    const server = net.createServer();
    held.push(server);
    server.listen(port, host);
    const [event] = await Promise.race([once(server, 'listening').then(() => ['ok']), once(server, 'error')]);
    if (event !== 'ok') { free = false; break; }
   }
  }
  await Promise.all(held.map(server => new Promise(resolve => server.close(() => resolve()))));
  if (free) return base;
 }
 throw new Error('no free port pair found');
}

function info(host, port) {
 return new Promise((resolve, reject) => {
  const req = http.get({ host, port, path: '/info', agent: false }, res => {
   let body = '';
   res.setEncoding('utf8');
   res.on('data', chunk => { body += chunk; });
   res.on('end', () => resolve(JSON.parse(body)));
  });
  req.on('error', reject);
 });
}

async function until(check, what) {
 const deadline = Date.now() + 3000;
 while (!check()) {
  if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
  await new Promise(resolve => setTimeout(resolve, 10));
 }
}

test('/info answers on both 127.0.0.1 and ::1, on the same port', async t => {
 if (!(await ipv6Available())) { t.skip('IPv6 loopback is not available on this machine'); return; }
 const port = await freePortPair();
 const bridge = new LiveSyncBridge(port, undefined, 0, [{ name: 'A', path: '/a' }]);
 bridge.start();
 t.after(() => bridge.stop());
 await until(() => bridge.server6?.listening, 'the ::1 listener');
 assert.equal(bridge.server.address().port, port);
 const v4 = await info('127.0.0.1', port);
 const v6 = await info('::1', port);
 assert.equal(v4.protocol, 'lunit-bridge-1');
 assert.equal(v6.instanceId, v4.instanceId, 'both addresses reach the same bridge');
});

test('startup still succeeds when the ::1 bind is refused', async t => {
 const original = http.Server.prototype.listen;
 http.Server.prototype.listen = function (port, host, ...rest) {
  if (host === '::1') {
   process.nextTick(() => this.emit('error', Object.assign(new Error('listen EADDRNOTAVAIL: address not available ::1'), { code: 'EADDRNOTAVAIL' })));
   return this;
  }
  return original.call(this, port, host, ...rest);
 };
 t.after(() => { http.Server.prototype.listen = original; });
 const errors = [];
 const port = await freePortPair();
 const bridge = new LiveSyncBridge(port, err => errors.push(err), 0, [{ name: 'A', path: '/a' }]);
 bridge.start();
 t.after(() => bridge.stop());
 await once(bridge.server, 'listening');
 await new Promise(resolve => setTimeout(resolve, 50));
 assert.equal(bridge.server.listening, true);
 assert.equal(bridge.server.address().port, port, 'IPv4 keeps its port without IPv6');
 assert.equal(bridge.server6, undefined);
 assert.equal(bridge.connectionError, undefined);
 assert.deepEqual(errors, []);
 assert.equal((await info('127.0.0.1', port)).protocol, 'lunit-bridge-1');
});

test('a port whose ::1 side is taken counts as taken: the window moves on', async t => {
 if (!(await ipv6Available())) { t.skip('IPv6 loopback is not available on this machine'); return; }
 const port = await freePortPair(1);
 // Another process holds only the IPv6 side, as a dev server bound to
 // "localhost" can. Studio resolving localhost to ::1 would reach it.
 const squatter = http.createServer((req, res) => res.end('not lunit'));
 squatter.listen(port, '::1');
 await once(squatter, 'listening');
 t.after(() => squatter.close());
 const bridge = new LiveSyncBridge(port, undefined, 0, [{ name: 'A', path: '/a' }]);
 bridge.start();
 t.after(() => bridge.stop());
 await until(() => bridge.server6?.listening, 'the ::1 listener');
 assert.equal(bridge.server.address().port, port + 1);
 assert.equal(bridge.server6.address().port, port + 1);
 assert.equal((await info('::1', port + 1)).protocol, 'lunit-bridge-1');
});
