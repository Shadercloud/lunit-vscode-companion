// Long live-sync runs: the reclaim settings reach the Studio job, and
// lunit.studio.chunkSize / --chunk-size split a run into several Studio jobs
// whose results merge into one report. (What the job itself reclaims is
// checked under Lune: tests/liveSyncReclaim.luau.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LiveSyncBridge } = require('../out/liveSyncBridge');
const { CancelSource } = require('../out/cancelSignal');
const { buildConfig } = require('../out/config');
const { runViaStudio, planLiveSyncJobs, liveSyncTiming } = require('../out/studioRunner');
const { RESULT_MARKER, parseResultLines } = require('../out/resultProtocol');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const b64 = text => Buffer.from(text).toString('base64');
const resultLine = (cls, label, status) => `${RESULT_MARKER}${b64(cls)}\t${b64(label)}\t${status}\t1\t`;

test('a run is split into whole test modules of about chunkSize tests, or not at all', () => {
 const files = ['src/a.test.ts', 'src/a.test.ts', 'src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/c.test.ts'];
 assert.deepEqual(planLiveSyncJobs(0, files), [{modules: undefined, strict: false, tests: 6}], '0: one job, as before');
 assert.deepEqual(planLiveSyncJobs(10, files), [{modules: undefined, strict: false, tests: 6}], 'a run within one chunk is one job');
 assert.deepEqual(planLiveSyncJobs(4, files), [
  {modules: ['a.test', 'b.test'], strict: true, tests: 4},
  {modules: ['c.test'], strict: true, tests: 2},
 ]);
 // A module bigger than a chunk is never split; it gets a chunk of its own.
 assert.deepEqual(planLiveSyncJobs(2, files).map(job => job.modules), [['a.test'], ['b.test'], ['c.test']]);
});

function workspace(t, settings) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lunit-reclaim-'));
 t.after(() => fs.rmSync(root, {recursive: true, force: true}));
 fs.writeFileSync(path.join(root, 'default.project.json'), JSON.stringify({name: 'game', tree: {$className: 'DataModel'}}));
 fs.mkdirSync(path.join(root, 'out'), {recursive: true});
 for (const name of ['a', 'b']) fs.writeFileSync(path.join(root, 'out', `${name}.test.luau`), 'return nil');
 const all = {skipCompile: true, 'studio.liveSync.syncDelaySeconds': 0, ...settings};
 return {root, config: buildConfig(root, path.join(root, '.storage'), (key, fallback) => (key in all ? all[key] : fallback))};
}

async function bridgeFixture(t) {
 const bridge = new LiveSyncBridge(0);
 bridge.start();
 await new Promise(resolve => bridge.server.on('listening', resolve));
 const url = `http://127.0.0.1:${bridge.server.address().port}`;
 t.after(() => { bridge.server.closeAllConnections(); bridge.stop(); });
 const session = 'studio';
 await fetch(`${url}/register?session=${session}`, {method: 'POST', body: JSON.stringify({
  placeId: 1, placeName: 'Game', dataModel: 'edit', testModules: ['a.test', 'b.test'], testModuleCount: 2, hasLunit: true, stamps: [],
 })});
 // A plugin that answers each job it is handed with `answer(code)`.
 const serve = async (answer, jobs) => {
  const codes = [];
  while (codes.length < jobs) {
   const job = await (await fetch(`${url}/poll?session=${session}`)).json();
   if (!job.jobId) { await sleep(10); continue; }
   codes.push(job.code);
   await fetch(url + '/result', {method: 'POST', body: JSON.stringify({jobId: job.jobId, output: answer(job.code)})});
  }
  return codes;
 };
 return {bridge, serve};
}

const files = root => [path.join(root, 'src', 'a.test.ts'), path.join(root, 'src', 'a.test.ts'), path.join(root, 'src', 'b.test.ts')];

test('a chunked run sends one Studio job per chunk and merges their results into one report', async t => {
 liveSyncTiming.chunkPauseMs = 10;
 t.after(() => { liveSyncTiming.chunkPauseMs = 2000; });
 const {root, config} = workspace(t, {'studio.chunkSize': 2});
 const {bridge, serve} = await bridgeFixture(t);
 let output = '';
 const run = runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {runFiles: files(root)});
 const codes = await serve(code => code.includes('["a.test"] = true')
  ? [resultLine('A', 'one', 'passed'), resultLine('A', 'two', 'passed'), '[lunit] LEAK A > two: 1 thread(s) still alive, cancelled (at a.test:3)'].join('\n')
  : resultLine('B', 'only', 'failed'), 2);
 const outcome = await run;
 // Each chunk loads exactly its own modules, and nothing else.
 assert.match(codes[0], /local SELECTED_MODULES = \{ \["a\.test"\] = true \}/);
 assert.match(codes[1], /local SELECTED_MODULES = \{ \["b\.test"\] = true \}/);
 for (const code of codes) assert.match(code, /local STRICT_MODULES = true/);
 // One report: every chunk's results, in order.
 assert.deepEqual(parseResultLines(outcome.output).map(r => `${r.className}.${r.label}:${r.status}`), ['A.one:passed', 'A.two:passed', 'B.only:failed']);
 assert.equal(outcome.code, 1);
 assert.match(output, /\[lunit\] chunk 1\/2: 1 test module\(s\), 2 test\(s\)/);
 assert.match(output, /\[lunit\] letting Studio collect garbage before the next chunk/);
 assert.match(output, /\[lunit\] chunk 2\/2: 1 test module\(s\), 1 test\(s\)/);
 assert.match(output, /\[lunit\] ran 2 chunks\. 1 test\(s\) or test module\(s\) left something behind across them; see the LEAK lines\./);
});

test('--chunk-size (routing) overrides the setting, and an unchunked run sends one job as before', async t => {
 const {root, config} = workspace(t, {'studio.chunkSize': 2});
 const {bridge, serve} = await bridgeFixture(t);
 let output = '';
 const run = runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {runFiles: files(root), chunkSize: 0});
 const [code] = await serve(() => resultLine('A', 'one', 'passed'), 1);
 const outcome = await run;
 assert.equal(outcome.code, 0);
 assert.match(code, /local SELECTED_MODULES = nil/);
 assert.match(code, /local STRICT_MODULES = false/);
 assert.doesNotMatch(output, /chunk/);
});

test('the reclaim settings reach the job, and turning them off builds the job as before', async t => {
 const defaults = workspace(t, {});
 const off = workspace(t, {'studio.reclaim.enabled': false, 'studio.memoryLogEveryTests': 0});
 const tuned = workspace(t, {'studio.reclaim.modules': false, 'studio.reclaim.threads': 'report', 'studio.reclaim.instances': 'destroy', 'studio.reclaim.failOnLeak': true, 'studio.memoryLogEveryTests': 100});
 const jobFor = async ({root, config}) => {
  const {bridge, serve} = await bridgeFixture(t);
  const run = runViaStudio(config, new CancelSource().token, () => {}, bridge, undefined, undefined, undefined, undefined, {runFiles: files(root)});
  const [code] = await serve(() => '', 1);
  await run;
  return code;
 };
 const byDefault = await jobFor(defaults);
 for (const line of ['RECLAIM_MODULES = true', 'THREAD_POLICY = "on"', 'RECLAIM_RENDER_STEPS = true', 'INSTANCE_POLICY = "report"', 'FAIL_ON_LEAK = false', 'MEMORY_LOG_EVERY = 500']) {
  assert.ok(byDefault.includes(`local ${line}\n`), `default job lacks ${line}`);
 }
 const disabled = await jobFor(off);
 for (const line of ['RECLAIM_MODULES = false', 'THREAD_POLICY = "off"', 'RECLAIM_RENDER_STEPS = false', 'INSTANCE_POLICY = "off"', 'FAIL_ON_LEAK = false', 'MEMORY_LOG_EVERY = 0']) {
  assert.ok(disabled.includes(`local ${line}\n`), `disabled job lacks ${line}`);
 }
 const custom = await jobFor(tuned);
 for (const line of ['RECLAIM_MODULES = false', 'THREAD_POLICY = "report"', 'INSTANCE_POLICY = "destroy"', 'FAIL_ON_LEAK = true', 'MEMORY_LOG_EVERY = 100']) {
  assert.ok(custom.includes(`local ${line}\n`), `tuned job lacks ${line}`);
 }
});

test('a thread policy setting resolves to on, report or off', () => {
 const {threadPolicy} = require('../out/liveSyncScriptTemplate');
 assert.equal(threadPolicy('report'), 'report');
 assert.equal(threadPolicy('off'), 'off');
 assert.equal(threadPolicy(false), 'off');
 assert.equal(threadPolicy(true), 'on');
 assert.equal(threadPolicy(undefined), 'on');
 assert.equal(threadPolicy('bogus'), 'on');
});

test('the command line accepts --chunk-size for Studio runs only', () => {
 const cli = path.join(__dirname, '..', 'out', 'cli.js');
 assert.match(spawnSync(process.execPath, [cli, '--help'], {encoding: 'utf8'}).stdout, /--chunk-size <n>/);
 const lune = spawnSync(process.execPath, [cli, '--lune', '--chunk-size', '100'], {encoding: 'utf8'});
 assert.equal(lune.status, 2);
 assert.match(lune.stderr, /--chunk-size splits a Roblox Studio run/);
 const bad = spawnSync(process.execPath, [cli, '--chunk-size', 'lots'], {encoding: 'utf8'});
 assert.equal(bad.status, 2);
 assert.match(bad.stderr, /--chunk-size must be a whole number/);
});
