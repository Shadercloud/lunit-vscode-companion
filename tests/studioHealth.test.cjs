// Live-sync runs and a Studio that stopped working: the job's health check
// stops the run with an environment verdict instead of test failures; long
// runs are split into jobs on their own; threads shared libraries started get
// one line per run. (The check itself runs under Lune: tests/studioHealth.luau.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LiveSyncBridge } = require('../out/liveSyncBridge');
const { CancelSource } = require('../out/cancelSignal');
const { buildConfig, chunkSizeSetting } = require('../out/config');
const { runViaStudio, planLiveSyncJobs, liveSyncTiming, AUTO_CHUNK_TESTS } = require('../out/studioRunner');
const { RESULT_MARKER, HEALTH_MARKER, LIBRARY_THREADS_MARKER, parseHealthLines, parseLibraryThreadLines, parseResultLines, createResultLineFilter } = require('../out/resultProtocol');
const { buildTestSelection } = require('../out/luauTestFilterTemplate');
const { buildSummary, environmentVerdict, withEnvironment, resolveVerdict, formatSummary, formatTestLines, summaryFailed } = require('../out/runReport');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const b64 = text => Buffer.from(text).toString('base64');
const resultLine = (cls, label, status, error = '') => `${RESULT_MARKER}${b64(cls)}\t${b64(label)}\t${status}\t1\t${error ? b64(error) : ''}`;
const healthLine = (phase, status, detail = 'a 0.1 s tween finished in 0.12 s') =>
 `${HEALTH_MARKER}${phase}\t${status}\t${status === 'stalled' ? b64(STALLED) : ''}\t${b64(detail)}`;
const STALLED = "Studio's tweens have stalled; restart Studio and rerun";
const STALL_DETAIL = 'a 0.1 s tween had not finished after 2.00 s (its value reached 0 of 1); 120 Heartbeat frame(s), 120 render frame(s)';

function workspace(t, settings) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lunit-health-'));
 t.after(() => fs.rmSync(root, {recursive: true, force: true}));
 fs.writeFileSync(path.join(root, 'default.project.json'), JSON.stringify({name: 'game', tree: {$className: 'DataModel'}}));
 fs.mkdirSync(path.join(root, 'out'), {recursive: true});
 for (const name of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, 'out', `${name}.test.luau`), 'return nil');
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
  placeId: 1, placeName: 'Game', dataModel: 'edit', testModules: ['a.test', 'b.test', 'c.test'], testModuleCount: 3, hasLunit: true, stamps: [],
 })});
 // A plugin that answers each job it is handed, until `stop()`.
 const codes = [];
 let stopped = false;
 const serving = (async answer => {
  while (!stopped) {
   const job = await (await fetch(`${url}/poll?session=${session}`)).json();
   if (!job.jobId) { await sleep(10); continue; }
   codes.push(job.code);
   await fetch(url + '/result', {method: 'POST', body: JSON.stringify({jobId: job.jobId, output: answer(job.code, codes.length)})});
  }
 });
 return {bridge, codes, serve: answer => { const done = serving(answer); return async () => { stopped = true; await done; }; }};
}

const files = root => ['a', 'a', 'b', 'c'].map(name => path.join(root, 'src', `${name}.test.ts`));
const identity = (root, name, className, methodName) => ({file: path.join(root, 'src', `${name}.test.ts`), className, methodName});

async function runWith(t, settings, answer, routing = {}) {
 liveSyncTiming.chunkPauseMs = 10;
 t.after(() => { liveSyncTiming.chunkPauseMs = 2000; });
 const {root, config} = workspace(t, settings);
 const {bridge, codes, serve} = await bridgeFixture(t);
 let output = '';
 const stop = serve(answer);
 const outcome = await runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {runFiles: files(root), ...routing});
 await stop();
 return {root, outcome, output, codes};
}

test('the health check is on by default: before every job, after a failing one, and after every chunk', async t => {
 const single = await runWith(t, {}, () => resultLine('A', 'one', 'passed'));
 assert.ok(single.codes[0].includes('local HEALTH_CHECK = "failures"\n'));
 const chunked = await runWith(t, {'studio.chunkSize': 2}, () => resultLine('A', 'one', 'passed'));
 assert.equal(chunked.codes.length, 2);
 for (const code of chunked.codes) assert.ok(code.includes('local HEALTH_CHECK = "always"\n'));
 const off = await runWith(t, {'studio.healthCheck': false}, () => resultLine('A', 'one', 'passed'));
 assert.ok(off.codes[0].includes('local HEALTH_CHECK = "off"\n'));
});

test('Studio stalled before the run: nothing runs, and the run could not be performed (not a test failure)', async t => {
 const {root, outcome, output, codes} = await runWith(t, {'studio.chunkSize': 2},
  () => [`[lunit] ERROR: ${STALLED}. Health check before the tests: ${STALL_DETAIL}. (lunit.studio.healthCheck)`, healthLine('before', 'stalled', STALL_DETAIL)].join('\n'));
 assert.equal(codes.length, 1, 'no further chunk is sent to a stalled Studio');
 assert.equal(outcome.code, 2);
 assert.match(outcome.error, /^Studio's tweens have stalled; restart Studio and rerun\. Studio was already stalled when the run began\./);
 assert.deepEqual(outcome.environment.suspects, []);
 assert.match(output, /\[lunit\] ENVIRONMENT: Studio's tweens have stalled; restart Studio and rerun\. Studio was already stalled when the run began\. 2 chunk\(s\) were not run\./);
 // The report: exit code 2, an environment verdict, no FAIL anywhere.
 const test = identity(root, 'a', 'A', 'one');
 const verdict = resolveVerdict(test, [], outcome);
 const entry = withEnvironment({...test, ...verdict}, outcome);
 assert.equal(entry.status, 'errored');
 assert.equal(entry.environment, true);
 assert.match(entry.message, /^Environment: Studio's tweens have stalled; restart Studio and rerun\. This test was not run\./);
 const summary = buildSummary('studio', [entry], false, outcome.error, outcome.environment);
 const text = formatSummary(summary, root);
 assert.match(text, /run via Roblox Studio did not complete: Studio's tweens have stalled; restart Studio and rerun/);
 assert.match(text, /\[lunit\] Verdict: environment\. No test was judged/);
 assert.doesNotMatch(text, /FAIL/);
});

test('Studio stalls during a chunk: its failures become environment errors, later chunks are not run, earlier results stand', async t => {
 const {root, outcome, output, codes} = await runWith(t, {'studio.chunkSize': 2}, (code, job) => job === 1
  ? [healthLine('before', 'ok'), resultLine('A', 'one', 'passed'), resultLine('A', 'two', 'failed', 'expected 1 to equal 2'), healthLine('after', 'ok')].join('\n')
  : [healthLine('before', 'ok'), resultLine('B', 'pops', 'failed', 'the pop tween never finished'), resultLine('B', 'plain', 'passed'),
     `[lunit] ERROR: ${STALLED}. Health check after the tests: ${STALL_DETAIL}. (lunit.studio.healthCheck)`, healthLine('after', 'stalled', STALL_DETAIL)].join('\n'),
 {chunkSize: 1});
 assert.equal(codes.length, 2, 'the third chunk is not sent');
 assert.equal(outcome.code, 1);
 assert.deepEqual(outcome.environment.suspects, [{className: 'B', label: 'pops'}]);
 assert.equal(outcome.unfinishedMessage, "Not run: Studio's tweens have stalled; restart Studio and rerun.");
 assert.match(outcome.environment.detail, /^Studio passed the check before chunk 2\/3 and failed it after, so the stall began while that chunk ran\. Measured: a 0\.1 s tween had not finished/);
 assert.match(output, /\[lunit\] ENVIRONMENT: .*1 test\(s\) that failed in chunk 2\/3 are reported as environment errors, not failures; 1 chunk\(s\) were not run\./);

 const records = parseResultLines(outcome.output);
 const judge = (name, cls, method) => {
  const test = identity(root, name, cls, method);
  return withEnvironment({...test, ...resolveVerdict(test, records, outcome)}, outcome);
 };
 // A failure from before the stall is a real failure; a pass during it stands.
 const real = judge('a', 'A', 'two');
 assert.equal(real.status, 'failed');
 assert.equal(real.environment, undefined);
 assert.equal(judge('b', 'B', 'plain').status, 'passed');
 // The failure in the stalled chunk keeps its message, as a symptom.
 const symptom = judge('b', 'B', 'pops');
 assert.equal(symptom.status, 'errored');
 assert.equal(symptom.environment, true);
 assert.equal(symptom.streamed, false, 'it is reported again, replacing the FAIL it streamed');
 assert.match(symptom.message, /^Environment: Studio's tweens have stalled; restart Studio and rerun\./);
 assert.match(symptom.message, /its failure may only be a symptom:\nthe pop tween never finished$/);
 // A test of the chunk that never ran.
 const notRun = judge('c', 'C', 'later');
 assert.equal(notRun.environment, true);
 assert.match(notRun.message, /This test was not run\./);

 const entries = [judge('a', 'A', 'one'), real, symptom, judge('b', 'B', 'plain'), notRun];
 const summary = buildSummary('studio', entries, false, undefined, outcome.environment);
 assert.deepEqual(summary.counts, {passed: 2, failed: 1, skipped: 0, errored: 2});
 assert.equal(summary.environment.tests, 2);
 assert.equal(summaryFailed(summary), true);
 const text = formatSummary(summary, root);
 assert.match(text, /^ENV {3}src\/b\.test\.ts > B > pops/m);
 assert.match(text, /^FAIL {2}src\/a\.test\.ts > A > two/m);
 assert.match(text, /5 tests via Roblox Studio: 2 passed, 1 failed, 2 errored \(2 environment\)\./);
 assert.match(text, /\[lunit\] Verdict: environment\. Studio's tweens have stalled; restart Studio and rerun\. 2 test\(s\) were not judged/);
 assert.equal(formatTestLines(symptom, root)[0], 'ENV   src/b.test.ts > B > pops (1 ms)');
});

test('a stall found between two chunks is placed there', async t => {
 const {outcome, codes} = await runWith(t, {}, (code, job) => job === 1
  ? [healthLine('before', 'ok'), resultLine('A', 'one', 'passed'), healthLine('after', 'ok')].join('\n')
  : healthLine('before', 'stalled', STALL_DETAIL),
 {chunkSize: 2});
 assert.equal(codes.length, 2);
 assert.equal(outcome.code, 1);
 assert.match(outcome.environment.detail, /^Studio passed the check after chunk 1 and failed it before chunk 2, so the stall began between them/);
 assert.deepEqual(outcome.environment.suspects, []);
});

test('without an environment problem, verdicts and the summary are as before', () => {
 const outcome = {code: 1, output: '', timedOut: false, cancelled: false};
 const test = {file: 'x.test.ts', className: 'A', methodName: 'one'};
 assert.equal(environmentVerdict(test, {status: 'failed', message: 'no'}, outcome), undefined);
 const summary = buildSummary('studio', [{...test, status: 'failed', message: 'no'}], false);
 assert.equal(summary.environment, undefined);
 assert.doesNotMatch(formatSummary(summary, '.'), /environment/i);
});

test('health and library-thread lines are parsed, and never shown', () => {
 const output = [healthLine('before', 'ok'), 'plain', healthLine('after', 'stalled', STALL_DETAIL), `${HEALTH_MARKER}sideways\tok\t\t`,
  `${LIBRARY_THREADS_MARKER}3\t1\t${b64('a.Scheduler\nb.spawn')}`, `${LIBRARY_THREADS_MARKER}2\t2\t${b64('a.Scheduler')}`].join('\n');
 assert.deepEqual(parseHealthLines(output), [
  {phase: 'before', status: 'ok', message: '', detail: 'a 0.1 s tween finished in 0.12 s'},
  {phase: 'after', status: 'stalled', message: STALLED, detail: STALL_DETAIL},
 ]);
 assert.deepEqual(parseLibraryThreadLines(output), {threads: 5, cancelled: 3, creators: ['a.Scheduler', 'b.spawn']});
 let shown = '';
 const filter = createResultLineFilter(text => { shown += text; });
 filter.feed(output + '\n');
 filter.flush();
 assert.equal(shown, 'plain\n');
});

test('threads shared libraries started get one line for the whole run, not one per test or chunk', async t => {
 const scheduler = 'ReplicatedStorage.rbxts_include.node_modules.@rbxts-js.Scheduler.forks.SchedulerHostConfig.default';
 const {output} = await runWith(t, {'studio.chunkSize': 2}, (code, job) => [resultLine('A', `t${job}`, 'passed'),
  `${LIBRARY_THREADS_MARKER}${job === 1 ? '19\t2' : '4\t1'}\t${b64(job === 1 ? scheduler : `${scheduler}\nReplicatedStorage.rbxts_include.node_modules.@rbxts.ripple.src.utils.spawn`)}`].join('\n'));
 const lines = output.split('\n').filter(line => line.includes('started by shared libraries'));
 assert.equal(lines.length, 1);
 assert.equal(lines[0], `[lunit] 23 thread(s) started by shared libraries (${scheduler}, ReplicatedStorage.rbxts_include.node_modules.@rbxts.ripple.src.utils.spawn) outlived a test. They are not leaks and are not listed as such; 3 were cancelled when their module left the require cache.`);
 assert.doesNotMatch(output, /LEAK/);
 assert.doesNotMatch(output, /left something behind/);
});

test('a long run is split into jobs without --chunk-size; the setting and the flag still decide', () => {
 assert.equal(chunkSizeSetting(undefined), 'auto');
 assert.equal(chunkSizeSetting('auto'), 'auto');
 assert.equal(chunkSizeSetting(0), 0);
 assert.equal(chunkSizeSetting(3000), 3000);
 assert.equal(buildConfig('.', '.', (key, fallback) => fallback).studio.chunkSize, 'auto');
 // 17,500 tests in modules of 25: jobs of about AUTO_CHUNK_TESTS, whole modules.
 const many = [];
 for (let module = 0; module < 700; module++) for (let i = 0; i < 25; i++) many.push(`src/m${module}.test.ts`);
 const auto = planLiveSyncJobs('auto', many);
 assert.equal(auto.length, Math.ceil(17500 / AUTO_CHUNK_TESTS));
 assert.ok(auto.every(job => job.strict && job.tests <= AUTO_CHUNK_TESTS));
 assert.equal(auto.reduce((sum, job) => sum + job.tests, 0), 17500);
 // A run that fits in one job is one job, exactly as before.
 assert.deepEqual(planLiveSyncJobs('auto', many.slice(0, AUTO_CHUNK_TESTS)), [{modules: undefined, strict: false, tests: AUTO_CHUNK_TESTS}]);
 // The overrides: 0 is one job whatever the size; a number is that size.
 assert.equal(planLiveSyncJobs(0, many).length, 1);
 assert.equal(planLiveSyncJobs(3000, many).length, 6);
});

test('the command line accepts --chunk-size auto, and explains the environment verdict', () => {
 const cli = path.join(__dirname, '..', 'out', 'cli.js');
 const help = spawnSync(process.execPath, [cli, '--help'], {encoding: 'utf8'}).stdout;
 assert.match(help, /by default \("auto"\) already splits/);
 assert.match(help, /Studio's tweens have stalled; restart Studio/);
 const bad = spawnSync(process.execPath, [cli, '--chunk-size', 'lots'], {encoding: 'utf8'});
 assert.equal(bad.status, 2);
 assert.match(bad.stderr, /--chunk-size must be a whole number of tests \(0 runs one job\) or "auto"/);
 const lune = spawnSync(process.execPath, [cli, '--lune', '--chunk-size', 'auto'], {encoding: 'utf8'});
 assert.match(lune.stderr, /--chunk-size splits a Roblox Studio run/);
});

// 0.12.3: the CLI handed an unfiltered run to the extension, which read
// lunit.studio.chunkSize through VS Code. A window still holding the previous
// version's registered default (0, "one job") then ran 17,536 tests as one job.
test('a default comes from the code, not from a stale registered manifest; a value the user set still decides', () => {
 const { explicitSettingReader } = require('../out/config');
 // VS Code as 0.12.2 registered it: chunkSize defaults to 0, healthCheck is unknown.
 const stale = {'studio.chunkSize': 0};
 const vscode = user => ({
  inspect: key => ({key: `lunit.${key}`, defaultValue: stale[key], ...(key in user ? {workspaceFolderValue: user[key]} : {})}),
  get: (key, fallback) => (key in user ? user[key] : key in stale ? stale[key] : fallback),
 });
 const configFor = user => {
  const cfg = vscode(user);
  return buildConfig('.', '.', explicitSettingReader(cfg.inspect, cfg.get));
 };
 const many = [];
 for (let module = 0; module < 700; module++) for (let i = 0; i < 25; i++) many.push(`src/m${module}.test.ts`);

 const unset = configFor({});
 assert.equal(unset.studio.chunkSize, 'auto');
 assert.equal(unset.studio.healthCheck, true);
 assert.equal(planLiveSyncJobs(unset.studio.chunkSize, many).length, 9, 'a long run is split');
 // Set by the user, at any level: 0 is one job, a number is that size.
 assert.equal(planLiveSyncJobs(configFor({'studio.chunkSize': 0}).studio.chunkSize, many).length, 1);
 assert.equal(planLiveSyncJobs(configFor({'studio.chunkSize': 3000}).studio.chunkSize, many).length, 6);
 assert.equal(configFor({'studio.liveSync.timeoutSeconds': 1800}).studio.liveSync.timeoutSeconds, 1800);
 for (const level of ['globalValue', 'workspaceValue', 'workspaceFolderLanguageValue']) {
  const read = explicitSettingReader(() => ({[level]: 5}), () => 5);
  assert.equal(read('studio.chunkSize', 'auto'), 5, level);
 }
 assert.equal(explicitSettingReader(() => undefined, () => 5)('studio.chunkSize', 'auto'), 'auto');
});

test('every default in package.json is the default the code uses', () => {
 const manifest = require('../package.json').contributes.configuration;
 const properties = manifest.properties ?? Object.assign({}, ...manifest.map(section => section.properties));
 const asked = new Map();
 buildConfig('.', '.', (key, fallback) => { asked.set(`lunit.${key}`, fallback); return fallback; });
 for (const [key, fallback] of asked) {
  assert.ok(key in properties, `${key} is read by the code but not declared in package.json`);
  assert.deepEqual(properties[key].default, fallback, `${key}: package.json and buildConfig disagree`);
 }
});

test('an unfiltered run handed to the extension (a selection naming every test) is sent as several jobs', async t => {
 liveSyncTiming.chunkPauseMs = 1;
 t.after(() => { liveSyncTiming.chunkPauseMs = 2000; });
 const {root, config} = workspace(t, {});
 assert.equal(config.studio.chunkSize, 'auto');
 const {bridge, codes, serve} = await bridgeFixture(t);
 // As extension.ts calls it for a CLI run: the same files as selection and as the run's tests.
 const run = [];
 for (const name of ['a', 'b', 'c']) for (let i = 0; i < 1500; i++) run.push(path.join(root, 'src', `${name}.test.ts`));
 let output = '';
 const stop = serve(() => resultLine('A', 'one', 'passed'));
 const outcome = await runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, buildTestSelection([{file: run[0], className: 'A', methodName: 'one'}]), undefined, run, undefined, {runFiles: run, allFiles: run});
 await stop();
 assert.equal(outcome.code, 0);
 assert.equal(codes.length, 3, output);
 assert.match(output, /\[lunit\] chunk 1\/3: 1 test module\(s\), 1500 test\(s\)/);
 for (const code of codes) assert.ok(code.includes('local HEALTH_CHECK = "always"\n'));
 assert.doesNotMatch(output, /as one Studio job/);
});

test('a long run that is one job because the size was set to 0 says so', async t => {
 const {root, config} = workspace(t, {'studio.chunkSize': 0});
 const {bridge, codes, serve} = await bridgeFixture(t);
 const run = [];
 for (let i = 0; i < 2001; i++) run.push(path.join(root, 'src', 'a.test.ts'));
 let output = '';
 const stop = serve(() => resultLine('A', 'one', 'passed'));
 await runViaStudio(config, new CancelSource().token, text => { output += text; }, bridge, undefined, undefined, undefined, undefined, {runFiles: run});
 await stop();
 assert.equal(codes.length, 1);
 assert.match(output, /\[lunit\] running 2001 tests as one Studio job: lunit\.studio\.chunkSize is 0\. lunit\.studio\.liveSync\.timeoutSeconds \(30 s\) bounds the whole run\./);
});
