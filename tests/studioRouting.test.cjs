// Several Roblox Studio windows on one bridge (0.11.0): each plugin registers
// what its place holds, the run picks one window, only that window can claim
// the job, and a window that has not synced the build just compiled runs nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LiveSyncBridge } = require('../out/liveSyncBridge');
const { CancelSource } = require('../out/cancelSignal');
const { buildConfig } = require('../out/config');
const { runViaStudio } = require('../out/studioRunner');
const { STALE_MARKER } = require('../out/resultProtocol');
const { chooseStudio, formatBuildStamp, workspaceKeyFor } = require('../out/studioRouting');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture(t) {
 const bridge = new LiveSyncBridge(0);
 bridge.start();
 await new Promise(resolve => bridge.server.on('listening', resolve));
 const url = `http://127.0.0.1:${bridge.server.address().port}`;
 t.after(() => { bridge.server.closeAllConnections(); bridge.stop(); });
 return {
  bridge,
  register: async (session, identity) => (await fetch(`${url}/register?session=${session}`, {method: 'POST', body: JSON.stringify(identity)})).json(),
  poll: async session => (await fetch(`${url}/poll?session=${session}`)).json(),
  heartbeat: async (job, session) => (await fetch(`${url}/heartbeat?jobId=${job.jobId}&session=${session}`, {method: 'POST', body: '{}'})).json(),
  unregister: async session => fetch(`${url}/unregister?session=${session}`, {method: 'POST'}),
  result: async (job, output) => fetch(url + '/result', {method: 'POST', body: JSON.stringify({jobId: job.jobId, output})}),
  studios: async () => (await (await fetch(url + '/studios')).json()).studios,
 };
}

const identity = (placeName, placeId, testModules, extra = {}) => ({
 placeId, placeName, gameId: 1, dataModel: 'edit', testModules, testModuleCount: testModules.length,
 testRoots: testModules.length ? ['ReplicatedStorage.Tests'] : [], hasLunit: true, stamps: [], ...extra,
});
const GAME_MODULES = ['combat.test', 'inventory.test', 'shared.test'];
const LOBBY_MODULES = ['shared.test'];

test('two windows, one holding the tests: the job goes to that one, and only it can claim the job', async t => {
 const {bridge, register, poll, result, studios} = await fixture(t);
 await register('lobby', identity('Lobby', 111, LOBBY_MODULES));
 await register('game', identity('Game', 222, GAME_MODULES));
 const listed = await studios();
 assert.deepEqual(listed.map(s => s.identity.placeName).sort(), ['Game', 'Lobby']);

 const choice = chooseStudio({studios: bridge.listStudios(), modules: ['combat.test'], allModules: GAME_MODULES, workspaceKey: 'ws'});
 assert.equal(choice.kind, 'chosen');
 assert.equal(choice.studio.session, 'game');
 assert.match(choice.reason, /holds 1 of the 1 test module/);
 // A run of everything: the Lobby holds one of its modules, the Game all of them.
 const all = chooseStudio({studios: bridge.listStudios(), modules: GAME_MODULES, workspaceKey: 'ws'});
 assert.equal(all.kind === 'chosen' && all.studio.session, 'game');

 const run = bridge.runJob('code', 5000, undefined, {target: 'game', stamp: 'S1', stampTimeoutSeconds: 7});
 // No more first-poll-wins: the Lobby polls first and gets nothing.
 assert.equal((await poll('lobby')).jobId, null);
 assert.equal((await poll('lobby')).jobId, null);
 const job = await poll('game');
 assert.equal(job.code, 'code');
 assert.equal(job.stamp, 'S1', 'the job carries the build stamp the window must have synced');
 assert.equal(job.stampTimeoutSeconds, 7);
 await result(job, 'game result');
 assert.equal(await run, 'game result');
});

test('two windows both holding the tests: a clear ambiguity error, unless the flag or setting decides', async t => {
 const {bridge, register} = await fixture(t);
 const latest = {workspace: workspaceKeyFor('/ws'), build: 'b2', project: 'game.project.json', port: 34872};
 await register('one', identity('Game', 222, GAME_MODULES, {stamps: [formatBuildStamp({...latest, build: 'b1'})]}));
 await register('two', identity('Game Copy', 333, GAME_MODULES));
 const request = {studios: bridge.listStudios(), modules: ['combat.test'], allModules: GAME_MODULES, workspaceKey: 'other', latestStamp: latest};
 const ambiguous = chooseStudio(request);
 assert.equal(ambiguous.kind, 'error');
 assert.match(ambiguous.message, /2 connected Roblox Studio windows hold the tests/);
 assert.match(ambiguous.message, /--studio-place <PlaceId\|name>/, 'it says how to pick one');
 assert.match(ambiguous.message, /lunit\.studio\.placeId/);
 // Every window is listed with its name, PlaceId, test-module count and Rojo state.
 assert.match(ambiguous.message, /"Game" -- PlaceId 222, 3 test module\(s\) under ReplicatedStorage\.Tests, Rojo: synced from a different workspace/);
 assert.match(ambiguous.message, /"Game Copy" -- PlaceId 333, 3 test module\(s\).*Rojo: no Lunit build stamp seen/);

 const byId = chooseStudio({...request, place: '333', placeSource: '--studio-place'});
 assert.equal(byId.kind === 'chosen' && byId.studio.session, 'two');
 assert.match(byId.reason, /chosen by --studio-place "333"/);
 const byName = chooseStudio({...request, place: 'game', placeSource: 'lunit.studio.placeId'});
 assert.equal(byName.kind === 'chosen' && byName.studio.session, 'one');
 const missing = chooseStudio({...request, place: 'Arena', placeSource: '--studio-place'});
 assert.equal(missing.kind, 'error');
 assert.match(missing.message, /no connected Roblox Studio window matches --studio-place "Arena"/);
 // With this workspace's key, the stamp tells which window is synced to it, and that it is behind.
 const synced = chooseStudio({...request, workspaceKey: latest.workspace});
 assert.equal(synced.kind === 'chosen' && synced.studio.session, 'one');
 assert.match(synced.reason, /synced to this workspace/);
});

test('never runs in a window that lacks the tests; one window alone behaves as before', async t => {
 const {bridge, register} = await fixture(t);
 await register('lobby', identity('Lobby', 111, []));
 const alone = chooseStudio({studios: bridge.listStudios(), modules: ['combat.test'], workspaceKey: 'ws'});
 assert.equal(alone.kind, 'error');
 assert.match(alone.message, /only connected Roblox Studio window, "Lobby", holds no test modules/);
 await register('game', identity('Game', 222, GAME_MODULES));
 // A test file created a moment ago is in no place yet: the window holding the test root is used.
 const fresh = chooseStudio({studios: bridge.listStudios(), modules: ['brandNew.test'], allModules: [...GAME_MODULES, 'brandNew.test'], workspaceKey: 'ws'});
 assert.equal(fresh.kind === 'chosen' && fresh.studio.session, 'game');
 // A Play session's server and client copies never compete with the Edit window.
 await register('play-server', identity('Game', 222, GAME_MODULES, {dataModel: 'server'}));
 const play = chooseStudio({studios: bridge.listStudios(), modules: GAME_MODULES, workspaceKey: 'ws'});
 assert.equal(play.kind === 'chosen' && play.studio.session, 'game');
 // Plugins older than 0.11.0 never register: the job goes to whoever polls, as before.
 assert.deepEqual(chooseStudio({studios: [{session: 'old', lastSeenMs: 0, busy: false}], workspaceKey: 'ws'}), {kind: 'legacy'});
});

test('a window that disconnects mid-job releases the run at once, keeping a busy second window\'s job alive', async t => {
 const {bridge, register, poll, heartbeat, unregister} = await fixture(t);
 await register('lobby', identity('Lobby', 111, LOBBY_MODULES));
 await register('game', identity('Game', 222, GAME_MODULES));

 // Delivered, then the Game window unloads (Studio closed): released now, named.
 const first = bridge.runJob('code', 30000, undefined, {target: 'game'});
 const firstRejected = assert.rejects(first, /Roblox Studio "Game" disconnected while running the job/);
 const job = await poll('game');
 assert.deepEqual(await heartbeat(job, 'game'), {active: true});
 await unregister('game');
 await firstRejected;
 assert.equal(bridge.hasActiveJob, false);
 assert.deepEqual(await heartbeat(job, 'game'), {active: false}, 'the plugin learns to abandon the job');
 assert.deepEqual(bridge.listStudios().map(s => s.session), ['lobby']);

 // Assigned, but the window goes quiet before it takes the job.
 bridge.studioStaleMs = 150;
 await register('game', identity('Game', 222, GAME_MODULES));
 const second = bridge.runJob('code', 30000, undefined, {target: 'game'});
 await assert.rejects(second, /Roblox Studio "Game" disconnected before it took the job.*Nothing was run there/);
 bridge.studioStaleMs = 5000;

 // A long test holds the Game window's thread: the Lobby polling meanwhile is
 // another window, not a restart of this one, so the job is not released.
 await register('game', identity('Game', 222, GAME_MODULES));
 const third = bridge.runJob('code', 30000, undefined, {target: 'game'});
 const busy = await poll('game');
 await sleep(2700);
 assert.equal((await poll('lobby')).jobId, null);
 assert.equal(bridge.hasActiveJob, true, 'another window polling must not release a busy job');
 const thirdRejected = assert.rejects(third, /new plugin session/);
 // A restarted Game window (same place, new session) does release it.
 await register('game-restarted', identity('Game', 222, GAME_MODULES));
 await poll('game-restarted');
 await thirdRejected;
 assert.ok(busy.jobId);
});

// --- End to end through runViaStudio, with a simulated plugin --------------

function workspace(t) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lunit-routing-'));
 t.after(() => fs.rmSync(root, {recursive: true, force: true}));
 fs.writeFileSync(path.join(root, 'default.project.json'), JSON.stringify({name: 'game', servePort: 34999, tree: {$className: 'DataModel'}}));
 fs.mkdirSync(path.join(root, 'out', 'tests'), {recursive: true});
 fs.writeFileSync(path.join(root, 'out', 'tests', 'combat.test.luau'), 'return nil');
 const settings = {skipCompile: true, 'studio.liveSync.syncDelaySeconds': 0, 'studio.liveSync.syncTimeoutSeconds': 2};
 const config = buildConfig(root, path.join(root, '.storage'), (key, fallback) => (key in settings ? settings[key] : fallback));
 return {root, config};
}

test('a stale build stamp is a clear failure, and nothing runs', async t => {
 const {bridge, register, poll, result} = await fixture(t);
 const {root, config} = workspace(t);
 await register('game', identity('Game', 222, ['combat.test']));
 let output = '';
 const run = runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {
  runFiles: [path.join(root, 'src', 'combat.test.ts')],
 });
 let job;
 for (let i = 0; i < 200 && !job?.jobId; i++) {
  job = await poll('game');
  if (!job.jobId) await sleep(25);
 }
 // The stamp was written beside the compiled test, and the job demands exactly it.
 const written = fs.readFileSync(path.join(root, 'out', 'tests', 'lunit-build-stamp.txt'), 'utf8');
 assert.equal(job.stamp, written);
 const stamp = JSON.parse(written);
 assert.equal(stamp.workspace, workspaceKeyFor(root));
 assert.equal(stamp.project, 'default.project.json');
 assert.equal(stamp.port, 34999);
 assert.equal(job.stampTimeoutSeconds, 2);
 // The plugin waited and the place never showed that build.
 await result(job, `${STALE_MARKER}Studio "Game" has not synced the latest build (Rojo disconnected?): after 2 s it still shows build old, not build ${stamp.build}. Nothing was run.`);
 const outcome = await run;
 assert.equal(outcome.code, 2);
 assert.match(outcome.error, /^\[lunit\] ERROR: Studio "Game" has not synced the latest build \(Rojo disconnected\?\)/);
 assert.match(output, /has not synced the latest build/);
 assert.doesNotMatch(output, /window\(s\) connected/, 'one window and no flag: no routing line, as before');
});

test('with two windows each run logs the windows and where the job went; a routing error stops before running', async t => {
 const {bridge, register, poll, result} = await fixture(t);
 const {root, config} = workspace(t);
 await register('lobby', identity('Lobby', 111, LOBBY_MODULES));
 await register('game', identity('Game', 222, ['combat.test']));
 let output = '';
 const run = runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {
  runFiles: [path.join(root, 'src', 'combat.test.ts')],
 });
 let job;
 for (let i = 0; i < 200 && !job?.jobId; i++) {
  assert.equal((await poll('lobby')).jobId, null, 'the Lobby never gets the job');
  job = await poll('game');
  if (!job.jobId) await sleep(25);
 }
 await result(job, 'ran');
 const outcome = await run;
 assert.equal(outcome.code, 0);
 assert.match(output, /\[lunit\] 2 Roblox Studio window\(s\) connected:\n  - "Lobby" -- PlaceId 111, 1 test module\(s\)/);
 assert.match(output, /\[lunit\] running in Studio "Game" \(PlaceId 222\): holds 1 of the 1 test module/);

 let refused = '';
 const wrong = await runViaStudio(config, new CancelSource().token, text => { refused += text; }, bridge, undefined, undefined, undefined, undefined, {
  place: 'Arena', runFiles: [path.join(root, 'src', 'combat.test.ts')],
 });
 assert.equal(wrong.code, 2);
 assert.match(wrong.error, /no connected Roblox Studio window matches --studio-place "Arena"/);
 assert.equal(bridge.hasActiveJob, false, 'no job is queued for a run with nowhere to go');
});

test('the command line accepts --studio-place and --list-studios, and refuses --studio-place with --lune', () => {
 const cli = path.join(__dirname, '..', 'out', 'cli.js');
 const help = spawnSync(process.execPath, [cli, '--help'], {encoding: 'utf8'});
 assert.match(help.stdout, /--studio-place <placeId\|name>/);
 assert.match(help.stdout, /--list-studios/);
 const bad = spawnSync(process.execPath, [cli, '--lune', '--studio-place', 'Game'], {encoding: 'utf8'});
 assert.equal(bad.status, 2);
 assert.match(bad.stderr, /--studio-place picks a Roblox Studio window/);
});
