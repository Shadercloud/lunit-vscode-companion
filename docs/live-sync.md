# Studio live-sync isolation

Each job takes one detached snapshot of the place's ModuleScripts and their
container ancestry, then maps original test candidates into it. Nothing is
parented to the DataModel, and no Script or LocalScript is copied or activated --
one standing in a module's ancestry becomes a plain same-named Folder. A clone's
`Source` property is left empty: the loader keeps each module's source in its own
table, so a module of any size (Studio refuses to assign a `Source` of more than
about 200,000 characters) is snapshotted like any other. Discovery
still scans original place descendants for `.test`/`.spec`, excluding immediate
children of `forks`. Plugin and PluginDebugService descendants are excluded. This preserves existing discovery scope, including nested
packages; it does not establish which VS Code workspace owns the open place.

The loader compiles snapshotted Source with `loadstring`, supplies the cloned
`script`, and caches one result (or load error) per module for the run. Relative
imports traverse the snapshot. Absolute imports may navigate real services;
`require` maps their original ModuleScript target into the same snapshot. Unknown
module targets and numeric asset requires fail rather than using native cached
exports. Services remain real Roblox services. Roblox string paths (`./`, `../`,
`@self/`, `@game/`) resolve against the calling module's snapshot, without falling
back to native require. A single `nil` export is cached normally, including
UI Labs type-only modules. Load errors name the dependency chain.
See [Roblox require semantics](https://create.roblox.com/docs/reference/engine/globals/LuaGlobals#require).

RuntimeLib itself and its Promise dependency use this loader. RuntimeLib's
`getModule` walks ancestor `node_modules` folders, while `import` registers
modules in `_G` and maintains its own loading/registration tables. The job gives
all modules one fresh `_G` and `shared`; its RuntimeLib import wrapper normalizes
original contexts and targets before registration. Lunit decorators and package
exports, including React wrappers and renderer dependencies, consequently use one
cache and one identity within the run. The implementation was traced against
[upstream RuntimeLib](https://github.com/roblox-ts/roblox-ts/blob/master/include/RuntimeLib.lua).
No consumer RuntimeLib or test files are rewritten.

## Boundaries

- Exactly one discovered RuntimeLib and one `@rbxts/lunit` are supported. Multiple
  independent runtimes/framework copies fail with an explicit diagnostic.
- Module ancestors must be Folders, ModuleScripts, Scripts/LocalScripts, direct
  DataModel children representing service roots, or the nested engine containers
  `StarterPlayerScripts` and `StarterCharacterScripts` (where roblox-ts game
  projects keep client code). Every one of these except a ModuleScript is
  snapshotted as a same-named Folder -- a Script holding helper modules is
  ordinary Roblox, and a Folder stand-in preserves the hierarchy require-by-path
  needs without copying or activating the Script itself. Require-by-path and
  absolute `game:GetService(...)` paths both resolve into the snapshot.
- A module under any other ancestor (a Model, a Tool, an arbitrary instance
  class) is left out of the snapshot rather than failing the run: the scan covers
  every module in the place, so an unrelated tree must not be able to abort a run
  that never needed it. Those modules are reported once as a capped warning
  (`N module(s) skipped: <path> (<the actual error> [<n> characters of source]); ...`).
  A stub ModuleScript with the same name stands in the module's place in the
  snapshot (with Folder stand-ins for the unsupported ancestry), so
  `WaitForChild` and `TS.import` find it and requiring it fails with that reason
  instead of waiting for ever. Being skipped is only ever
  a warning while nothing needs the module -- a test that sits under such an
  ancestor is reported as that test failing to load, an import of a skipped module
  fails with the explicit diagnostic and the dependency chain that reached it, and
  a skipped RuntimeLib or `@rbxts/lunit` still fails the whole run. Skipping never
  turns into a silently missing test.
- The snapshot contains module source, names, attributes and Folder structure;
  it is not a cloned world. Every other child of a snapshotted container -- a
  LocalScript or Script (smartbone's `Dependencies.Runtime`, say), an Actor, a
  value object, a RemoteEvent, a Model -- gets an empty placeholder of the same
  class and name (a Folder when the class cannot be created), so code that waits
  for it by name gets an answer. Placeholder scripts are disabled and have no
  source; a value object keeps its `Value`; nothing below a placeholder is copied.
  Tests reading assets through `script` ancestry, relying on service class
  identity in that ancestry, or expecting the cloned script to be a descendant of
  the real game are outside this supported layout. Real service paths remain
  available.
- `TS.import(context, parent, "a", "b")` resolves its path parts inside the
  snapshot before RuntimeLib sees them. Nothing is ever added to the snapshot, so
  a missing part fails at once (`<path> has no child "a" in the snapshot`) rather
  than through RuntimeLib's `WaitForChild`. Any other wait that cannot end is
  caught by the load timeout below.
- This is an import environment, not a sandbox. Modules must use the supplied
  require/global environment. Code deliberately retrieving another environment,
  external cached callbacks/exports, dynamically created modules, and native
  asset requires and unrecognized string-path prefixes are unsupported. Missing snapshot imports fail clearly.
- Real service mutations, event connections, Instances created by tests, and
  external resources still require normal test teardown. The loader cannot
  enumerate/disconnect arbitrary service callbacks. The job reports this boundary
  in its output. Scheduled tasks and coroutines created through the supplied
  task/coroutine APIs are tracked and cancelled at cleanup.
- The supplied `task.spawn`/`task.defer`/`task.delay` and `coroutine.create`/
  `coroutine.wrap` only *track* threads, for cleanup and for the test that owns
  them, and then call the engine's own functions; `task.cancel`, `task.wait` and the
  rest of `task`/`coroutine` are the engine's, untouched. The one gap filled in:
  Roblox refuses to defer or delay a thread that is not suspended when arguments
  are passed ("cannot defer non-suspended coroutine with arguments"). There the
  shim queues the resume and hands it over once the thread has yielded, which is
  what deferring your own thread and then yielding relies on. Legacy `spawn(fn)`
  runs `fn` later (as `task.defer`), and `delay` is `task.delay`. An error raised
  inside a shim fails the test whose thread raised it, with the error and its
  stack, and is still raised as the engine would.

## Ownership, cancellation and timeout

A live-sync run can never hang for ever, and recovering from one that goes wrong
never needs a restart of Studio or a reload of VS Code.

**Inside the job.** Every module load and every test class runs on its own thread
under a deadline, enforced by one watchdog thread that is alive only while
something is waiting:

- Each test module, with everything it imports, gets
  `lunit.studio.liveSync.loadTimeoutSeconds` (default 10). A load still running
  then is cancelled and that test module is reported as failing to load:
  `timed out after 10 s loading <module> (waiting on child "X" at <module>:<line>)`,
  naming the child when the stalled line calls `WaitForChild`. Every module that
  load had in flight is cached as failed, so another test importing one fails at
  once rather than waiting out the timeout again. The rest of the run continues.
- RuntimeLib and `@rbxts/lunit` load under the same timeout; a timeout there
  fails the run with the same message.
- Each test method gets `lunit.studio.testTimeoutSeconds` (default 120). The job
  wraps every test method of a class before it runs, so the method's body runs
  on its own thread. A test still yielded after that, never resumed or awaiting a
  promise that never settles, fails with `timed out after N s
  (lunit.studio.testTimeoutSeconds): still yielded at <module>:<line>`. Its threads
  are cancelled and the failure is raised on Lunit's thread, so Lunit records it,
  runs `afterEach` and goes on with the next test. A synchronous test that blocks
  Studio is the heartbeat's business instead (see "Studio gone, told apart from
  Studio busy" below), with the same limit.
- `lunit.studio.liveSync.timeoutSeconds` is each job's watchdog (the whole run's,
  when the run is one job). No test module
  starts after it (`ERROR: stopped after …`), and a test class still running at
  that point is cancelled (`ERROR: test class … was still running at the … s
  live-sync timeout and was cancelled`). Results already reported are kept.
- A selected run (a Test Explorer selection or CLI filters) loads only the test
  modules that hold the selected tests, so a module elsewhere that cannot load
  cannot affect it. If no module name matches, every test module is loaded.

The job is woken through the host `task.defer`, never inside a worker's or a
Promise resolver's stack. On normal completion (including caught load/test
errors) it still yields once through the host scheduler before cleanup, so
Promise resolvers that synchronously resumed an awaiter can finish their finally
callbacks before the environment is closed. Cleanup cancels owned tasks (load and
class threads included), destroys the detached tree, and clears loader maps,
caches and globals. A cancelled thread stops where it was; it is not unwound, so
a test interrupted mid-way does not run its own teardown. Real-service side
effects it made remain, as with any test that errors. Non-yielding infinite loops
cannot be interrupted by anything in Luau and are outside this guarantee.

**Between VS Code and Studio.** The bridge delivers a job once. While VS Code
waits for it, other runs are refused with a message naming the ways out, and a
busy Studio still counts as connected. The run lock never outlives that wait.
However the wait ends, the job is released at once:

- **Stop** in the Testing view, Ctrl+C on the CLI, or the timeout
  (`timeoutSeconds` plus 15 s for the job's own report).
- **`lunit-cli --cancel`** (`POST /cancel`) or **Lunit: Cancel and Release the
  Roblox Studio Live-Sync Run**: these cancel CLI runs in flight and release the job.
- **Studio gone, told apart from Studio busy.** While running a job the plugin
  sends a heartbeat about once a second, carrying its session id (one per loaded
  plugin), the job's phase (`loading`, `tests`), the test running and for how
  long, and the job's new output lines. Before each test and `@Each` row the job
  yields if it has held Studio past the 50 ms budget, then *announces* the test.
  The plugin sends a heartbeat naming it straight away, so it is on its way
  before a test that blocks Studio's main thread begins (announcements are at
  most 10 a second, one request at a time). A synchronous test blocks the
  plugin too, so a silent heartbeat means busy or gone. Once a heartbeat is 15 s
  overdue the bridge asks the OS whether a Roblox Studio process is still running
  (`tasklist`/`ps`, at most every 3 s):
  - no Studio process: released at once ("Roblox Studio is no longer running"),
    naming the last test it reported;
  - in the `tests` phase, or a Studio process is still running: a busy test, so
    the silence may last `lunit.studio.testTimeoutSeconds` (default 120). Past
    that the run is released, naming the test and how long it had run;
  - otherwise (setup, and the process list cannot be read): released at 15 s as
    "Roblox Studio stopped responding".

  A poll from a new session (Studio restarted, or the plugin reloaded) releases a
  job held by a session that has gone quiet at once. With several Studio
  windows open, closing the one running the tests leaves a Studio process
  behind, so that case is caught at `testTimeoutSeconds` instead of at once.

**Live results.** Every test start and every finished try go into the output
the heartbeats carry, as `@@LUNIT_START@@` and `@@LUNIT_LIVE@@` lines (not
printed in Studio, hidden from VS Code's output). The plugin sends them every
250 ms or every 50 lines. `liveResults.ts` maps them to tests with the
end-of-run rule (class plus display name, `@Each` rows "<name> (<args>)" folded
into their test, the latest try of a retried test standing). The Test Explorer
marks each test running when it starts and gives it its verdict as it finishes,
and the CLI prints its `PASS`/`FAIL` line. The per-class `@@LUNIT_RESULT@@`
lines stay the final word. At the end, a test whose final verdict matches what
streamed is not reported again. One that differs gets the final verdict, with
a note that it replaces the live one.

**A released run keeps what came in.** Tests that streamed a result keep it,
whether the run was cancelled, timed out or released. Only the tests that never
reported get the fallback: skipped for Stop/Ctrl+C, otherwise errored with the
reason (for example `run released after PlacePreviewOracleTests > renders ran
120s+ without a heartbeat`).

**Slow-test warning.** A test that takes `lunit.studio.slowTestWarningSeconds`
(default 5; 0 turns it off) or longer gets a `WARNING: slow test <class> > <test>
took N s` line in Studio's Output and the run output, so it can be tagged `Slow`
or made to yield before it causes trouble.

A released job's plugin learns at its next heartbeat (`active: false`), cancels
the job thread, runs cleanup and posts nothing. It then polls again, so the next
job never runs alongside the old one. If heartbeats to the selected VS Code window
*fail* for 10 s during a job, the plugin abandons the job too. A heartbeat delayed
by a blocking test is not a failure. It retries a result VS Code could not take
for 30 s, then goes back to polling. Plugin unload cancels the job thread before
invoking cleanup.

The job needs this plugin protocol (`owner.protocol` 3, from 0.10.0); an older loaded plugin
gets an explicit "bridge is outdated" error. Tests tagged `@Tag("Lune")` are left
out of the job entirely, so long Lune-only suites do not count against these
timeouts.

A snapshot holds the source present in Studio at snapshot time, which on its own
does not prove Rojo has finished syncing. Since 0.11.0 the build stamp does: see
below.

## Reclaiming what tests leave behind

One job runs every test in one Studio session, so whatever a test leaves alive
stays alive for the rest of the run. At around 17,500 tests that exhausted
Studio: render-step callbacks could no longer get a thread, then memory ran out
(and Rojo disconnected). Lune never sees this, since each block is a short-lived
process. With `lunit.studio.reclaim.enabled` the job (liveSyncScriptTemplate.ts)
reclaims as it goes. Off, the job is built exactly as before, except for one
change that is always on: the shim's thread registry is weak-keyed, so a
finished thread (with everything it references) is no longer kept for the run.

**Ownership.** Each test method already runs on its own thread with a guard
(the per-test timeout). Every thread created through the task/coroutine shims
inherits its creator's guard, and the guard now keeps a weak set of them. The
leak check runs once the test's `afterEach` has run, so anything still owned
then was left behind. Lunit (4.x) calls the reporter's `onTestEnd` from
`runTestMethod`, *before* `TestClassRunner.runOnce` runs `afterEach`, so the
check cannot run there. The job wraps `runOnce` (from Lunit's
`lib/runner/class`, already in the require cache once Lunit has loaded). The
instance snapshot is taken before `beforeEach`, and the check runs when the
promise `runOnce` returns settles, through `finally`, which passes the result
or rejection on unchanged. If `runOnce` cannot be found (another Lunit layout),
each test's check waits for the next test's start, or the end of its class.
That is still after `afterEach`, but anything the next test's `beforeEach`
creates is then counted against the previous test. The test's live result line
is sent after the check, so `failOnLeak` shows in it. With every check off, a
test settles at `onTestEnd`, as before reclaiming.

- **Threads** (`lunit.studio.reclaim.threads`). When a shim adopts a thread
  it also records the module that created it: the innermost frame on the
  creating stack whose chunk is a snapshot module (each module is compiled
  under its own chunk name). A test calling into React, which spawns its
  scheduler, makes React the creator, not the test. At test end, under `on`,
  alive threads the test module itself created are cancelled. The others are
  reported as `left running (started by <module>, not this test's code)` and
  keep running, since a later test in the module may need them (React's
  scheduler renders every later mount). Threads with no snapshot frame are
  left running too. At module end, alive threads created by any module
  leaving the require cache (the test module and the evictable set below,
  or just the test module when module reclaim is off) are cancelled, because
  nothing can reach those modules again. Threads a retained, shared module
  created are never cancelled before the run ends. Threads created by a
  shared library are not a test's leak: a module under `node_modules` or
  `rbxts_include` whose package folder (`node_modules.<name>`,
  `node_modules.@scope.<name>`, or `rbxts_include` itself) is not the test
  module's own, so a package project's own source is not a library. React's
  scheduler re-arms itself with `task.delay`/`task.defer` for every frame of
  work, and Rojo names its folder `Scheduler`, not `scheduler`, which is why
  the 0.12.2 name match never applied in a real place. Such threads get no
  LEAK line and are not counted as leaks, though they still go with their
  module when it leaves the cache. The job counts them on one
  `@@LUNIT_LIBRARY_THREADS@@` line (threads, how many were cancelled with
  their module, up to five creators), and the runner prints one line for the
  whole run from those. Under `report` nothing is
  cancelled. Under `off` threads are not tracked. `failOnLeak` ignores threads
  another module created. The LEAK line names where the first two were
  suspended.
- **Render steps.** When `@rbxts/services` loads, the job hooks its lazy
  `__index` so `Services.RunService` is a proxy: `BindToRenderStep` records the
  name with the binding test's guard (or the running test module),
  `UnbindFromRenderStep` forgets it, and everything else is forwarded to the
  real RunService. Unbound when the owner ends, and at cleanup. A direct
  `game:GetService("RunService")` is not proxied, because handing user code a
  proxied `game` breaks `IsDescendantOf(game)` and the like.
- **Instances.** The children of Workspace, StarterGui, ReplicatedStorage,
  ServerStorage, Lighting, SoundService and the local PlayerGui are recorded at
  each test start and each test module start. New ones at the end are the
  test's (or, for the module, its load, BeforeAll and AfterAll). Each is reported
  once. With `destroy` it is destroyed, unless it is or holds a
  LuaSourceContainer, which may be Rojo syncing the project mid-run; that is
  reported as kept. Existing children are never touched.
- **Modules.** Every require records its importer (an import made through
  RuntimeLib is attributed to the script that called `TS.import`). After a test
  module, it and every module first loaded while it ran leave the require cache,
  except one that a module outside that set imports, and everything such a
  module imports in turn: evicting those would give later code a second copy.

What stays loaded for the whole run, and so is never reclaimed:

- RuntimeLib, `@rbxts/lunit`, and every module loaded before the first test
  module (Lunit's own imports, the Promise library RuntimeLib loads);
- any module a module in that set (or kept for that reason) imports, even
  lazily during a test;
- whatever tests put in `_G` or `shared`, and connections to engine events
  (`Heartbeat:Connect` and the like), which the job cannot see;
- the snapshot itself: one sourceless ModuleScript per module and the source
  text, taken once per job. Its size is fixed and does not grow with the run.

Lunit keeps its test metadata on the class table itself, so a dropped test
module takes its class and instances with it.

**Reporting.** One `[lunit] LEAK <Class> > <test>: ...` line per test that left
something, one `[lunit] LEAK <module> (module load, BeforeAll or AfterAll): ...`
per module, and `[lunit] leaks: ...` with the totals at the end of the run.
`failOnLeak` turns a passing test that leaked into a failure, with the leaks as
its message (the per-test result object is changed before it is reported).
Memory (`Stats:GetTotalMemoryUsageMb()` and `collectgarbage("count")`) is logged
every `memoryLogEveryTests` tests, after a module boundary where the heap grew
25 MB since the last line, and at the end of a run that reached that many tests.

**Chunks.** `lunit.studio.chunkSize` / `--chunk-size` (studioRunner.ts
`planLiveSyncJobs`) splits the run's test modules, in order and never splitting
one, into jobs of about that many tests. `auto`, the default, is
`AUTO_CHUNK_TESTS` (2000): a larger run is split, a smaller one is one job as
before. The live-sync timeout is each job's deadline, so the run as a whole has
none. The extension reads settings through `explicitSettingReader` (config.ts):
a default always comes from `buildConfig`, never from the manifest VS Code has
registered, which after an update without a window reload can still be the
previous version's (0.12.3 then read the size as the old `0`). Each job is built with
`strictModules`, so it loads exactly its own modules (an unchunked selection
still falls back to all modules when none matches). The jobs go one after
another to the same window, with a 2 s pause between them. Each takes a fresh
snapshot of the place's scripts, so it starts from a clean require cache, and
Studio can collect the previous job's garbage. Outputs are concatenated, so
the results parse as one report. A release mid-chunk keeps every earlier
chunk's results.

**Health check** (`lunit.studio.healthCheck`, luauStudioHealthTemplate.ts).
`lunitStudioHealth(getService)` plays a 0.1 s tween on a detached NumberValue and
parents a ScreenGui holding a UIListLayout with one 40 px child to CoreGui, then
polls with `task.wait()` until the value reached its goal and
`AbsoluteContentSize.Y` is 40, for at most 2 s. It counts Heartbeat and
RenderStepped frames meanwhile and reads `RunService:IsEdit()`/`IsRunning()` for
the detail. Result: `ok`, `stalled` (the tween, or only the layout, did not get
there), or `unavailable` (no TweenService, as under Lune: never a failure).
Without CoreGui only the tween is judged. When no render frame fired but
Heartbeat did, the message adds that the window may be minimized or the 3D
view hidden.

The job runs it before taking its snapshot. Stalled: it logs
`ERROR: Studio's tweens have stalled; restart Studio and rerun. Health check
before the tests: <detail>` and returns without running a test. It runs it again
before cleanup when a test failed or an ERROR was logged (`healthCheck:
"failures"`, a single job), or always (`"always"`, every job of a chunked run,
which also logs both results and a `reclaimed in this job` line). Each check is a
`@@LUNIT_HEALTH@@<before|after>\t<ok|stalled>\t<b64 message>\t<b64 detail>` line.

The runner reads those lines after each job. On `stalled` it sends no further
job and returns `outcome.environment`: the message, where the stall began
(during a chunk when its before-check passed and its after-check failed, between
two chunks when the earlier one's after-check passed), and the tests that
failed in that job (`suspects`). `environmentVerdict` (runReport.ts) turns a
suspect's failure, and every test that never ran, into `errored` with
`environment: true`; cli.ts and extension.ts apply it after the usual
settling, so it replaces a FAIL that was streamed. With no result at all the
outcome is code 2 with `error` set. `owner.getService`, when the plugin's owner
table has one, replaces `game:GetService` for the check: the seam
tests/studioHealth.luau uses.

## Routing and build stamps (0.11.0)

Several Studio windows (and a Play session's server and client copies) can poll
one bridge. Each plugin session sends `POST /register` before its first poll and
again whenever what it holds changes: PlaceId, place name, GameId, DataModel
(`edit`/`server`/`client`), the `*.test`/`*.spec` ModuleScripts found by the job's
own discovery rules (names, count, top two path segments as test roots), whether
RuntimeLib and `@rbxts/lunit` are present, and the values of every synced
`lunit-build-stamp` StringValue. The place is rescanned at most every 2 s after a
ModuleScript or stamp is added or removed. `GET /studios` lists the windows seen
in the last 5 s (`studioStaleMs`), plus the one holding the job.

`studioRouting.ts` `chooseStudio` picks one session before compiling: a place
named by `--studio-place` or `lunit.studio.placeId`; else, among Edit windows (all
windows if none is in Edit), a lone window if it holds any test module, otherwise
the most of the run's modules, then the most of the workspace's, then the one whose
stamp names this workspace. A tie or no candidate is an error listing every
window. Plugins that never register (older than 0.11.0) leave the choice
`legacy`: the job is untargeted and the first poll takes it, as before.

`runJob({ target })` delivers only to that session's poll; other sessions get
`{ jobId: null }`. A target that stops polling for `studioStaleMs` before taking
the job releases it; `POST /unregister` (sent best-effort as the plugin unloads)
releases a job the session holds or was assigned. The restart rule (a new session
polling while the holder has been silent 2.5 s) now applies only when both
sessions report the same place and DataModel, so a second window polling no
longer releases a busy test's run.

After the compile, `writeBuildStamp` writes `lunit-build-stamp.txt` (JSON:
workspace key, unique build id, Rojo project name and serve port) beside the
compiled test modules the run needs. Rojo syncs it as a StringValue; a directory
holding the tests is by definition synced into the window that holds them. The
job carries the stamp text; the plugin waits (phase `syncing`, still
heartbeating) up to `syncTimeoutSeconds` for a stamp with exactly that text, and
otherwise returns `@@LUNIT_STALE@@<message>` without calling the job. The runner
turns that into a run error (exit code 2). The fixed `syncDelaySeconds` sleep is
kept only for the legacy (unregistered) case.

## Bridge update

Run **Lunit: Install Roblox Studio Live-Sync Plugin** after updating the extension.
The generated job requires the new plugin's ownership argument and reports an
error if the old plugin is still loaded. Reinstalling writes the plugin file;
it does not guarantee Studio hot-reloads an already-loaded local plugin. Reload
that plugin through Studio's plugin debugging tools with the same Studio open.
Enable **Plugin Debugging Enabled** in Studio settings. Replace the bridge script
in PluginDebugService with the newly generated source, then right-click its plugin
and select **Save and Reload Plugin**. Ensure only one Lunit bridge is polling.
Roblox documents this workflow in
[Studio plugins](https://create.roblox.com/docs/studio/plugins).
Do this while no run is executing; Studio and the place stay open, and no Play
mode is needed. This upgrade workflow still needs manual validation here.

## Automated validation

The repository previously had a TypeScript compile script and no test suite.

- `npm test`: compile plus three Node HTTP tests covering pre-cancellation,
  cancellation/timeout before and after delivery, duplicate polls, unrelated
  results, busy detection and subsequent runs after acknowledgement.
- `npm run test:luau`: compile plus the generated job in Lune with its Roblox
  Instance model and a synthetic RuntimeLib/Lunit fixture. Requires Lune 0.10.5;
  set `LUNE_EXE` to the executable path when the project has no Rokit manifest.
  The fixture runs 100 tests repeatedly in one VM, edits test/helper/transitive
  sources, checks absolute/relative dependency identity and fresh global/module
  state, tests load and runner failures, rejects unsupported imports/layouts,
  verifies background-task cancellation, unchanged original descendants, detached
  tree release and no discovery accumulation. It also compiles the plugin Luau.
  `tests/studioTags.cjs` runs both the job and the standalone bootstrap against
  `tests/fixtures/game` in a real `@lune/roblox` DataModel. It checks that
  class-level and method-level `@Tag("Lune")` tests are left out, for a whole-tree
  run and for an explicit selection, and that the job stops at its deadline.

- Hang recovery (added 2026-11-06). `tests/liveSyncHang.luau` gives Lune's
  Instance a `WaitForChild` that waits for ever, as Studio's does. It covers a
  300 KB module, a package module waiting on a LocalScript and a StringValue
  sibling, a module waiting on a child that never exists (two importers, one
  timeout), a `TS.import` of a missing path, a skipped module reached through
  `TS.import`, and a test class that never finishes under a selected run. Each
  scenario ends with errors reported, the other tests run, and a clean next run.
  `tests/pluginSelection.luau abandon-hung-job` checks that the plugin cancels,
  cleans up and keeps polling when VS Code drops a job that never returns.
  `tests/liveSyncBridge.test.cjs` covers Stop and timeout on a hung delivered
  job, `POST /cancel` with and without a CLI run waiting, a Studio restart (new
  session), lost heartbeats, and old session-less plugins.
- Busy vs dead (added 2026-11-06, 0.10.0), in `tests/liveSyncBridge.test.cjs`
  with time scaled down. A test that keeps Studio silent for 6x the heartbeat
  timeout completes, with or without a process probe. A Studio that really
  closed mid-run is released at the heartbeat timeout, and the results it had
  streamed keep their verdicts while the unfinished test gets the reason. A test
  past `testTimeoutSeconds` is released and named. The setup phase keeps the
  15 s rule. `pluginSelection.luau busy-job` checks that the announce goes out
  before a blocking job holds the thread, and that output lines are streamed
  once each. `liveSyncHang.luau` checks that each test is announced and the slow
  test warned about.

Both commands passed on 2026-09-11. The harness uses a small simulated framework;
it does not validate native Studio loadstring permissions, actual Lunit or React,
plugin unload/network behavior, or Roblox's native require cache.

Successful 100-test Lune harness runs with the string-path and nil-export
regressions measured setup 2.27-2.70 ms, loading 9.40-9.76 ms, execution
1.58-1.71 ms and cleanup 0.09-0.10 ms. These are synthetic
local measurements, not Studio estimates. No actual Studio before/after benchmark
was performed. Logs use `[lunit] live-sync` and report the four phases separately.
Loading is the time spent in initial framework/test imports; imports initiated
inside test methods are included in execution time. All timings are wall elapsed
`os.clock()` measurements and include waits within their phase.

## Studio import verification (2026-09-11)

Read-only project-source diagnostics in the existing Edit-mode Studio reproduced
two loader incompatibilities: Ripple imports `@self/config`, and UI Labs' Types
module returns a single nil. A detached native ModuleScript probe confirmed Roblox
accepts that nil export. After fixing these cases, all 42 test modules in the
synced React Clean UI project imported successfully on two consecutive jobs,
including actual RuntimeLib, Lunit, Ripple, UI Labs, React and renderer dependencies.
Test method execution was deliberately disabled for these import diagnostics;
this is not a claim that the full test suite passed. The second run measured
setup 23.19 ms, loading 89.73 ms and cleanup 0.55 ms.

The Lune regression fixture also covers all four string prefixes, repeated parent
traversal, alias/Instance identity, per-run nil caching, missing paths, module
names in errors, and rejection of zero/multiple return values.

## Pending manual Studio checks

1. Before upgrading, keep an approximately 100-test project synced into an open
   Studio in Edit mode. Record five repeated Test Explorer runs and total elapsed
   time. Record Studio, roblox-ts, Lunit, React/renderer versions and module count.
   Save the baseline output; old code has no phase timing instrumentation.
2. Install/activate the new bridge once. Leave Studio open and out of Play mode.
   Run the same suite five times. Record the four `[lunit] live-sync` phase timings
   and total VS Code elapsed time, reporting cold and warm runs separately.
3. Edit a test assertion, compile/sync, then rerun and verify the changed outcome.
   Repeat independently for its imported helper and a helper's dependency or
   component. Inspect Source in Studio before each run to separate sync latency.
4. Have two tests import the same helper by relative and absolute paths. Have it
   return a table and increment a module counter. Assert both see the same table
   and counter progression, then assert the next run starts the counter fresh.
   Repeat using roblox-ts package imports through `TS.getModule`.
5. Run a real React hook component through the project's normal renderer, update
   the component, rerun, and verify changed output with no duplicate-React/hook
   errors. Unmount in teardown. Verify Lunit decorators register each test once.
6. Introduce a syntax/load error, then an assertion failure and a runner exception.
   Check the output reports errors, correct the source, and verify the next run
   succeeds. Confirm selected tests, tags and reporting retain existing behavior.
7. Use a finite yielding test (e.g. five seconds). Cancel after delivery, then try
   another run immediately: it must report pending cleanup. After the first test
   finishes, rerun successfully. Repeat with a shorter live-sync timeout. Cancel
   during compile/sync delay and confirm no Studio job is submitted.
8. Exercise plugin unload during a yielding job and transient HTTP result failure.
   Confirm unload stops owned tasks before destroying the tree and result retries
   do not execute tests twice. Observe the documented lock on missing acknowledgement.
9. Across successes and failures verify original instance identity/Source is
   unchanged, test counts stay constant, and Studio memory does not grow from
   retained detached trees. Detached trees never appear in Explorer; inspect
   owner cleanup in a plugin debugger and use Studio memory tools for retention.
   Explicitly disconnect service callbacks/clean external resources in teardown.

### Promise finalization regression (2026-09-11)

A user's full Studio suite reached cleanup, then emitted `isolation: run has
ended` from RuntimeLib Promise `_finalize`. The awaiter had resumed the job
synchronously, allowing it to close its own environment before the resolver
returned. A scheduler yield before cleanup fixes that ordering without removing
the closed-run guards. The asynchronous Lune fixture resumes the job from an
owned coroutine and attempts coroutine/task finalization after that resume; it
reproduced the error before the fix and passes afterward. It also continues to
verify that pending background tasks are cancelled. Full Studio revalidation of
this finalization fix is pending because no Studio was connected to the inspection
tools during this check. The per-run script changes do not require another bridge
plugin reinstall; reload the extension debug session to use the rebuilt script.
