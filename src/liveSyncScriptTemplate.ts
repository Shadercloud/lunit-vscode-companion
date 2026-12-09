import { buildLuauEmitHelpers } from './luauEmitHelpers';
import { buildLuauTestFilterHelpers, luauString, SlowTestFilter, TestSelection } from './luauTestFilterTemplate';
import { buildLuauStudioHealthHelpers } from './luauStudioHealthTemplate';
import { HEALTH_MARKER, LIBRARY_THREADS_MARKER, LIVE_RESULT_MARKER, LIVE_START_MARKER } from './resultProtocol';

export interface LiveSyncJobOptions {
	/** Narrows the run to an explicit Test Explorer request; undefined runs everything. */
	selection?: TestSelection;
	/** Slow tests to leave out unless named explicitly; see luauTestFilterTemplate.ts. */
	slow?: SlowTestFilter;
	/** Whole-run watchdog (the extension's live-sync timeout): no new module starts, and a running class is cancelled, after this. */
	deadlineSeconds?: number;
	/** One test module's load (with its imports) is abandoned after this long. */
	loadTimeoutSeconds?: number;
	/** A test that holds Studio at least this long gets a WARNING line; 0 turns the warning off. */
	slowTestWarningSeconds?: number;
	/** A test still running (yielded, not resumed) after this long fails on its own; the run goes on. */
	testTimeoutSeconds?: number;
	/**
	 * ModuleScript names (file basenames without extension) holding the
	 * selected tests. Other test modules are never loaded at all. Undefined
	 * loads every test module.
	 */
	selectedModules?: readonly string[];
	/**
	 * With `selectedModules`, load exactly those modules, none when none of
	 * them is in the place (a chunk of a chunked run), rather than all of them.
	 */
	strictModules?: boolean;
	/** What the job reclaims after each test and test module; undefined reclaims nothing (the job as it was before reclaiming existed). */
	reclaim?: ReclaimOptions;
	/** Log Studio and Lua heap memory every this many tests (and where it climbs between modules); 0 or undefined: never. */
	memoryLogEveryTests?: number;
	/**
	 * The Studio health check (luauStudioHealthTemplate.ts): a 0.1 s tween must
	 * finish and a layout pass must run. Always before the tests; a job that
	 * finds Studio stalled runs none. "failures": again after the tests when
	 * one failed. "always": again after the tests whatever happened, with a line
	 * for each check and for what the job reclaimed (the jobs of a chunked run).
	 * Undefined: never.
	 */
	healthCheck?: 'failures' | 'always';
}

/** See docs/live-sync.md, "Reclaiming what tests leave behind". */
export interface ReclaimOptions {
	/** Drop each finished test module, and the modules only it loaded, from the require cache. */
	modules: boolean;
	/**
	 * Threads still alive once a test (and its afterEach) ended. "on": cancel the ones
	 * the test module's own code started, and at the end of the module the ones started
	 * by modules leaving the require cache with it; report the rest, left running.
	 * "report": report them all, cancel none. "off": neither.
	 */
	threads: 'on' | 'report' | 'off';
	/** Unbind render steps a test bound through @rbxts/services' RunService and never unbound. */
	renderSteps: boolean;
	/** New children of Workspace and the other services: destroy them, only report them, or ignore them. */
	instances: 'destroy' | 'report' | 'off';
	/** Fail a passing test that left something behind. */
	failOnLeak: boolean;
}

/** The ReclaimOptions a setting value resolves to; anything unknown is "report". */
export function instancePolicy(value: unknown): ReclaimOptions['instances'] {
	return value === 'destroy' || value === 'off' ? value : 'report';
}

/** The thread policy a setting value resolves to; anything unknown is "on" (true/false from older settings: on/off). */
export function threadPolicy(value: unknown): ReclaimOptions['threads'] {
	if (value === 'report' || value === 'off') return value;
	if (value === false) return 'off';
	return 'on';
}

/** The ModuleScript name a test file compiles to: its basename without the source extension. */
export function moduleNameForTestFile(file: string): string {
	const base = file.replace(/\\/g, '/').split('/').pop() ?? file;
	return base.replace(/\.(tsx?|luau|lua)$/i, '');
}

function seconds(value: number | undefined, fallback: number, min: number): number {
	return value !== undefined && Number.isFinite(value) ? Math.max(min, value) : fallback;
}

/**
 * One detached snapshot and one require cache per job. See docs/live-sync.md.
 * Tests tagged @Tag("Lune") are left out; see luauTestFilterTemplate.ts.
 */
export function buildLiveSyncJobScript(options: LiveSyncJobOptions = {}): string {
	const selected = options.selectedModules
		? `{ ${[...new Set(options.selectedModules)].map((name) => `[${luauString(name)}] = true`).join(', ')} }`
		: 'nil';
	return `--!strict
local owner = ...
-- Protocol 3: the plugin streams owner.output and owner.currentTest in its
-- heartbeats and provides owner.announce (see studioPluginTemplate.ts).
if owner == nil or type(owner.protocol) ~= "number" or owner.protocol < 3 then
	return "[lunit] ERROR: the loaded Studio bridge is outdated. Run Lunit: Install Roblox Studio Live-Sync Plugin in VS Code, then reload LunitStudioBridge in Studio (PluginDebugService > Save and Reload Plugin)."
end
${buildLuauEmitHelpers()}
${buildLuauTestFilterHelpers('Lune', options.selection, options.slow)}
local DEADLINE_SECONDS = ${Math.floor(seconds(options.deadlineSeconds, 30, 0))}
local LOAD_TIMEOUT_SECONDS = ${seconds(options.loadTimeoutSeconds, 10, 0.05)}
local SLOW_TEST_WARNING_SECONDS = ${seconds(options.slowTestWarningSeconds, 5, 0)}
local TEST_TIMEOUT_SECONDS = ${seconds(options.testTimeoutSeconds, 120, 0.05)}
local SELECTED_MODULES = ${selected}
local STRICT_MODULES = ${options.strictModules ? 'true' : 'false'}
-- What finished tests leave behind is reclaimed (see docs/live-sync.md):
local RECLAIM_MODULES = ${options.reclaim?.modules ? 'true' : 'false'}
local THREAD_POLICY = ${luauString(options.reclaim ? threadPolicy(options.reclaim.threads) : 'off')}
local RECLAIM_RENDER_STEPS = ${options.reclaim?.renderSteps ? 'true' : 'false'}
local INSTANCE_POLICY = ${luauString(options.reclaim?.instances ?? 'off')}
local FAIL_ON_LEAK = ${options.reclaim?.failOnLeak ? 'true' : 'false'}
local MEMORY_LOG_EVERY = ${Math.max(0, Math.floor(options.memoryLogEveryTests ?? 0))}
-- Between memory lines, a module boundary where the Lua heap grew this much gets one too.
local MEMORY_CLIMB_MB = 25
local HEALTH_CHECK = ${luauString(options.healthCheck ?? 'off')}
local started = os.clock()
local root = Instance.new("Folder")
root.Name = "LunitRun"
owner.root = root
-- The plugin streams new lines from this buffer with each heartbeat, so a run
-- VS Code has to release still keeps the results that came in before.
owner.output = LUNIT_OUTPUT_BUFFER
-- Reported in heartbeats: "loading" during setup, "tests" once test modules
-- load and run. A silence in "tests" is read as a busy test, not a dead Studio.
owner.phase = "loading"
local copies, sources, cache, loading = {}, {}, {}, {}
-- Modules being loaded, outermost first: names where a timed-out load stalled.
local loadOrder = {}
-- Stand-ins for what the snapshot leaves out, so code that finds a child by
-- name (WaitForChild, TS.import) gets an answer instead of yielding for ever:
-- a stub ModuleScript per skipped module (requiring it fails with the reason)
-- and a Folder per unsupported ancestor such a stub needs.
local stubs, standIns = {}, {}
-- Engine containers that hold project code but are neither Folders nor direct
-- DataModel children. roblox-ts game projects keep all client code (and so all
-- client tests) under StarterPlayer.StarterPlayerScripts. A same-named Folder
-- stands in for them so require-by-path still resolves. Deliberately a closed
-- list: a Model or Script ancestor stays unsupported.
local NESTED_CONTAINERS = {StarterPlayerScripts = true, StarterCharacterScripts = true}
-- Modules left out of the snapshot, by original instance, with the reason.
local skipped, skippedOrder = {}, {}
local SKIPPED_REPORT_LIMIT = 5
local globals, sharedGlobals = {}, {}
local closed = false
-- Weak: a finished (or forever-yielded, unreachable) thread is not kept
-- alive, with everything it references, for the rest of a long run.
local threads = setmetatable({}, { __mode = "k" })
-- Reclaim state (see the LEAK helpers below), declared here for cleanup().
-- importedBy: module -> the modules that import it. boundRenderSteps: render
-- step name -> who bound it. currentModuleRecord: the test module running.
local importedBy, boundRenderSteps, currentModuleRecord = {}, {}, nil
-- Which snapshot module's code created a thread (THREAD_POLICY): chunk name
-- -> module, and thread -> module. Only a thread the test module's own code
-- (or a module leaving the cache with it) started is ever cancelled: a
-- scheduler a shared library starts on first use (React's) must keep running.
local chunkModules = {}
local threadCreator = setmetatable({}, { __mode = "k" })
local reportedThreads = setmetatable({}, { __mode = "k" })
-- Which running test owns a thread: set for each test's own thread (see
-- runGuardedTest) and inherited by every thread created from one through the
-- task/coroutine shims. A test that times out takes its threads with it, and
-- a bridge error in one of them fails that test.
local threadGuard = setmetatable({}, { __mode = "k" })
-- A failed test or an ERROR line: the health check runs again after the tests.
local sawFailure = false
local function log(message)
	if message:sub(1, 6) == "ERROR:" then sawFailure = true end
	local line = "[lunit] " .. message
	print(line)
	table.insert(LUNIT_OUTPUT_BUFFER, line)
end
${buildLuauStudioHealthHelpers()}
-- Studio can stop running tweens and layout passes late in a long session
-- while still running frames. Every tween- or layout-driven test then fails,
-- and looks like a real bug. So the job checks first, and runs nothing in a
-- Studio that fails the check. (owner.getService: a seam for the checks under Lune.)
local LUNIT_HEALTH_MARKER = "${HEALTH_MARKER}"
local function checkHealth(phase)
	local ran, health = pcall(lunitStudioHealth, function(name)
		if type(owner.getService) == "function" then return owner.getService(name) end
		return game:GetService(name)
	end)
	if not ran or type(health) ~= "table" or health.status == "unavailable" then return true end
	table.insert(LUNIT_OUTPUT_BUFFER, LUNIT_HEALTH_MARKER .. table.concat({
		phase, health.status, lunitB64Encode(health.message or ""), lunitB64Encode(health.detail or ""),
	}, "\\t"))
	if health.status == "stalled" then
		log("ERROR: " .. health.message .. ". Health check " .. phase .. " the tests: " .. health.detail
			.. ". (lunit.studio.healthCheck)")
		return false
	end
	if HEALTH_CHECK == "always" then log("Studio health " .. phase .. " the tests: ok (" .. health.detail .. ")") end
	return true
end
if HEALTH_CHECK ~= "off" and not checkHealth("before") then
	root:Destroy()
	owner.root = nil
	return table.concat(LUNIT_OUTPUT_BUFFER, "\\n")
end
-- A snapshot instance's path as the place names it (without "LunitRun.").
local function displayName(instance)
	local name = instance:GetFullName()
	if name:sub(1, 9) == "LunitRun." then return name:sub(10) end
	return name
end
-- Runs fn(...) on its own thread and waits for it at most timeout seconds,
-- so nothing it yields on -- a WaitForChild that never returns, an await that
-- never resolves -- can hold this job. Returns "ok" or "error" with the value,
-- or "timeout" with the cancelled thread's traceback.
-- The job thread is woken through the host task.defer, never resumed inside
-- the worker's (or a Promise resolver's) stack, and only once. One watchdog
-- thread, alive only while a wait is pending, enforces every timeout, rather
-- than a timer per call.
local pendingWaits = {}
local watchdogThread = nil
local function watchdog()
	while not closed and next(pendingWaits) ~= nil do
		task.wait(0.05)
		local now = os.clock()
		for state, deadline in pendingWaits do
			if now >= deadline then
				pendingWaits[state] = nil
				state.wake()
			end
		end
	end
	threads[coroutine.running()] = nil
	watchdogThread = nil
end
-- With a guard (a running test), guard.fail(message) ends the wait at once:
-- "failed" with that message.
local function boundedWith(timeout, guard, fn, ...)
	local args = table.pack(...)
	local waiter = coroutine.running()
	local state = { done = false, ok = false, value = nil, waiting = false, woken = false, failure = nil }
	function state.wake()
		if state.waiting and not state.woken then
			state.woken = true
			task.defer(waiter)
		end
	end
	local thread = coroutine.create(function()
		state.ok, state.value = pcall(fn, table.unpack(args, 1, args.n))
		state.done = true
		state.wake()
	end)
	threads[thread] = true
	if guard then
		threadGuard[thread] = guard
		guard.fail = function(message)
			if state.done or state.failure ~= nil then return end
			state.failure = message
			pendingWaits[state] = nil
			state.wake()
		end
	end
	task.spawn(thread)
	if not state.done and state.failure == nil then
		state.waiting = true
		pendingWaits[state] = os.clock() + timeout
		if watchdogThread == nil then
			watchdogThread = coroutine.create(watchdog)
			threads[watchdogThread] = true
			task.spawn(watchdogThread)
		end
		coroutine.yield()
		pendingWaits[state] = nil
	end
	threads[thread] = nil
	if guard then guard.fail = nil end
	if not state.done then
		local trace = debug.traceback(thread)
		pcall(task.cancel, thread)
		if state.failure ~= nil then return "failed", state.failure, trace end
		return "timeout", trace
	end
	return state.ok and "ok" or "error", state.value
end
local function bounded(timeout, fn, ...)
	return boundedWith(timeout, nil, fn, ...)
end
-- Names where a cancelled thread stalled: the snapshot module and line its
-- traceback points at, and the child it waits for when that line calls
-- WaitForChild.
local function describeStall(trace)
	local byName = {}
	for copy, source in sources do byName[copy:GetFullName()] = source end
	for line in string.gmatch(tostring(trace or ""), "[^\\n]+") do
		-- Roblox prints "LunitRun.A.b:12"; plain Luau wraps it as [string "..."]:12.
		local chunk, lineNumber = line:match('^%s*%[string "(.-)"%]:(%d+)')
		if not chunk then chunk, lineNumber = line:match("^%s*(.-):(%d+)") end
		local source = chunk and byName[chunk]
		if source then
			local wanted, current, text = tonumber(lineNumber), 0, nil
			for sourceLine in (source .. "\\n"):gmatch("([^\\n]*)\\n") do
				current += 1
				if current == wanted then text = sourceLine break end
			end
			local where = (chunk:sub(1, 9) == "LunitRun." and chunk:sub(10) or chunk) .. ":" .. lineNumber
			local child = text and text:match([=[WaitForChild%(%s*["']([^"']+)["']]=])
			if child then return 'waiting on child "' .. child .. '" at ' .. where end
			return "stalled at " .. where
		end
	end
	if #loadOrder > 0 then return "stalled in " .. displayName(loadOrder[#loadOrder]) end
	return "stalled"
end
-- After a load timed out: every module still mid-load belongs to it (loads
-- run one at a time). Cache them as failed, so another test importing one
-- fails at once instead of waiting out the same timeout again.
local function abandonLoads(message)
	for module in loading do
		cache[module] = { ok = false, value = displayName(module) .. ": " .. message }
	end
	table.clear(loading)
	table.clear(loadOrder)
end
local function cleanup()
	closed = true
	for thread in threads do
		if thread ~= coroutine.running() and coroutine.status(thread) ~= "dead" then
			pcall(task.cancel, thread)
		end
	end
	table.clear(threads)
	table.clear(threadGuard)
	table.clear(threadCreator)
	table.clear(chunkModules)
	root:Destroy()
	owner.root = nil
	table.clear(copies)
	table.clear(sources)
	table.clear(skipped)
	table.clear(skippedOrder)
	table.clear(stubs)
	table.clear(standIns)
	table.clear(cache)
	table.clear(loading)
	table.clear(loadOrder)
	table.clear(pendingWaits)
	watchdogThread = nil
	table.clear(globals)
	table.clear(sharedGlobals)
	for name, entry in boundRenderSteps do pcall(function() entry.real:UnbindFromRenderStep(name) end) end
	table.clear(boundRenderSteps)
	table.clear(importedBy)
	currentModuleRecord = nil
end
owner.cleanup = cleanup
-- The task/coroutine shims only *track* threads (for cleanup, and for the
-- test that owns them); scheduling is always the engine's own task/coroutine
-- functions. Nothing here throws where the engine would not. The one gap
-- filled in is Roblox refusing task.defer/task.delay of a thread that is not
-- suspended when arguments are passed ("cannot defer non-suspended coroutine
-- with arguments"): the resume is relayed until the thread has yielded, which
-- is what code deferring its own thread (then yielding) relies on.
-- The innermost frame on the creating stack that is a snapshot module's code:
-- a test calling into React, which spawns its scheduler, makes React the
-- creator, not the test.
local function creatingModule()
	for level = 2, 64 do
		local ok, source = pcall(debug.info, level, "s")
		if not ok or type(source) ~= "string" then break end
		local name = source:match('^%[string "(.-)"%]$') or (source:gsub("^[=@]", ""))
		local module = chunkModules[name]
		if module then return module end
	end
	return nil
end
local function adopt(thread)
	threads[thread] = true
	if threadGuard[thread] == nil then
		threadGuard[thread] = threadGuard[coroutine.running()]
	end
	-- The test's threads, so the ones still alive when it ends are reported
	-- (and, by THREAD_POLICY, cancelled), with the module that created them.
	if THREAD_POLICY ~= "off" then
		if threadCreator[thread] == nil then threadCreator[thread] = creatingModule() or false end
		local guard = threadGuard[thread]
		if guard and guard.threads then guard.threads[thread] = true end
	end
	return thread
end
-- An error raised in a shim fails the test that owns the calling thread, with
-- the error and its stack, instead of only reaching Output while that test
-- waits for ever. The error is still raised, as the engine would.
local function shim(name, body)
	return function(...)
		local result = table.pack(xpcall(body, function(err)
			return { err = err, trace = debug.traceback(tostring(err), 2) }
		end, ...))
		if not result[1] then
			local info = result[2]
			local guard = threadGuard[coroutine.running()]
			if guard and guard.fail then
				guard.fail("error in " .. name .. " (bridge task shim): " .. tostring(info.trace))
			end
			error(info.err, 0)
		end
		return table.unpack(result, 2, result.n)
	end
end
local function resumeOnceSuspended(target, args)
	return function()
		while coroutine.status(target) ~= "suspended" do
			if coroutine.status(target) == "dead" then return end
			task.wait()
		end
		task.spawn(target, table.unpack(args, 1, args.n))
	end
end
local isolatedCoroutine = table.clone(coroutine)
isolatedCoroutine.create = function(callback)
	if closed then error("isolation: run has ended") end
	return adopt(coroutine.create(callback))
end
isolatedCoroutine.wrap = function(callback)
	local thread = isolatedCoroutine.create(callback)
	return function(...)
		local result = table.pack(coroutine.resume(thread, ...))
		-- Propagate the error value as it was raised, as coroutine.wrap does.
		if not result[1] then error(result[2], 0) end
		return table.unpack(result, 2, result.n)
	end
end
local function snapshot(instance)
	if instance == game then return root end
	if copies[instance] then return copies[instance] end
	local parent = instance.Parent
	if parent == nil then error("isolation: module hierarchy was removed during snapshot") end
	local parentCopy = snapshot(parent)
	local copy
	if instance:IsA("ModuleScript") then
		copy = Instance.new("ModuleScript")
		-- Source is deliberately not copied onto the clone: Roblox refuses large
		-- Source assignments (around 200,000 characters), and the loader compiles
		-- sources[] directly, so the clone never needs it.
		sources[copy] = instance.Source
	elseif instance:IsA("Folder") or parent == game or NESTED_CONTAINERS[instance.ClassName]
		or instance:IsA("LuaSourceContainer") then
		-- A Script/LocalScript holding helper ModuleScripts is ordinary Roblox.
		-- The snapshot never copies or activates one, so a same-named Folder
		-- stand-in preserves the hierarchy require-by-path needs without
		-- changing execution semantics.
		copy = Instance.new("Folder")
	else
		error("isolation: unsupported module ancestor " .. instance:GetFullName() .. " (" .. instance.ClassName .. "); use Folder/ModuleScript module roots", 0)
	end
	copy.Name = instance.Name
	copies[instance] = copy
	for key, value in instance:GetAttributes() do copy:SetAttribute(key, value) end
	copy.Parent = parentCopy
	return copy
end
local isolatedRequire
-- RECLAIM_MODULES: which module imported which, and the modules the running
-- test module loaded first, so finished ones can leave the require cache.
local hookServices
local importContext = setmetatable({}, { __mode = "k" })
local runtimeCopy = nil
local base = getfenv()
-- task.cancel, task.wait and the rest stay the engine's own (table.clone).
local isolatedTask = table.clone(task)
isolatedTask.spawn = shim("task.spawn", function(callback, ...)
	if closed then error("isolation: run has ended") end
	local thread = adopt(type(callback) == "thread" and callback or coroutine.create(callback))
	task.spawn(thread, ...)
	return thread
end)
isolatedTask.defer = shim("task.defer", function(callback, ...)
	if closed then error("isolation: run has ended") end
	if type(callback) == "thread" then
		adopt(callback)
		if select("#", ...) > 0 and coroutine.status(callback) ~= "suspended" then
			task.defer(adopt(coroutine.create(resumeOnceSuspended(callback, table.pack(...)))))
		else
			task.defer(callback, ...)
		end
		return callback
	end
	local thread = adopt(coroutine.create(callback))
	task.defer(thread, ...)
	return thread
end)
isolatedTask.delay = shim("task.delay", function(seconds, callback, ...)
	if closed then error("isolation: run has ended") end
	if type(callback) == "thread" then
		adopt(callback)
		if select("#", ...) > 0 and coroutine.status(callback) ~= "suspended" then
			task.delay(seconds, adopt(coroutine.create(resumeOnceSuspended(callback, table.pack(...)))))
		else
			task.delay(seconds, callback, ...)
		end
		return callback
	end
	local thread = adopt(coroutine.create(callback))
	task.delay(seconds, thread, ...)
	return thread
end)
-- Legacy globals: spawn(fn) runs fn later, not at once (like task.defer);
-- delay(t, fn) is task.delay.
local function legacySpawn(callback)
	return isolatedTask.defer(callback)
end
-- Match Roblox require-by-string paths, resolving only inside the snapshot.
local function resolvePath(context, path)
	local current, rest
	if path:sub(1, 6) == "@self/" then
		current, rest = context, path:sub(7)
	elseif path:sub(1, 6) == "@game/" then
		current, rest = root, path:sub(7)
	elseif path:sub(1, 2) == "./" then
		current, rest = context.Parent, path:sub(3)
	elseif path:sub(1, 3) == "../" then
		current, rest = context.Parent, path
	else
		error("isolation: unsupported require path " .. path, 0)
	end
	for _, part in string.split(rest, "/") do
		if current == nil or part == "" then error("isolation: missing require path " .. path, 0) end
		if part == ".." then
			current = current.Parent
		elseif part ~= "." then
			current = current:FindFirstChild(part)
		end
	end
	if current == nil then error("isolation: missing require path " .. path, 0) end
	return current
end
isolatedRequire = function(target, importer)
	if closed then error("isolation: run has ended") end
	if typeof(target) ~= "Instance" or not target:IsA("ModuleScript") then
		error("isolation: only snapshotted ModuleScript imports are supported (no asset require); received " .. typeof(target) .. " " .. tostring(target), 0)
	end
	-- Absolute game:GetService paths still return real Instances. Canonicalize
	-- their module targets here; never fall back to Roblox's session cache.
	local module = copies[target] or target
	if RECLAIM_MODULES and importer ~= nil then
		-- An import through RuntimeLib's own require is the importing script's.
		if importer == runtimeCopy then importer = importContext[coroutine.running()] or importer end
		local set = importedBy[module]
		if set == nil then set = {} importedBy[module] = set end
		set[importer] = true
	end
	if sources[module] == nil then
		-- A module the pre-pass had to leave out is only an error once something
		-- actually imports it -- report it here, against the importer, with the
		-- reason it was skipped. Its stub is what WaitForChild/TS.import found.
		local reason = skipped[target] or stubs[module]
		if reason ~= nil then error("isolation: " .. displayName(module) .. " is outside the snapshot: " .. reason, 0) end
		error("isolation: import outside snapshot: " .. target:GetFullName())
	end
	while loading[module] do
		if loading[module] == coroutine.running() then error("isolation: circular require: " .. module:GetFullName()) end
		task.wait()
		if closed then error("isolation: run has ended") end
	end
	local entry = cache[module]
	if entry then
		if not entry.ok then error(entry.value, 0) end
		return entry.value
	end
	loading[module] = coroutine.running()
	table.insert(loadOrder, module)
	if RECLAIM_MODULES and currentModuleRecord then table.insert(currentModuleRecord.loaded, module) end
	local ok, value = pcall(function()
		local chunkName = module:GetFullName()
		local fn, err = loadstring(sources[module], "=" .. chunkName)
		if not fn then error(err) end
		chunkModules[chunkName] = module
		local env = setmetatable({
			script = module, require = function(target)
				return isolatedRequire(type(target) == "string" and resolvePath(module, target) or target, module)
			end, _G = globals, shared = sharedGlobals,
			task = isolatedTask, coroutine = isolatedCoroutine,
			spawn = legacySpawn, delay = isolatedTask.delay,
		}, { __index = base })
		setfenv(fn, env)
		local result = table.pack(fn())
		-- A single nil is a valid cached export (e.g. UI Labs type modules).
		if result.n ~= 1 then error("ModuleScript must return exactly one value; got " .. result.n, 0) end
		if RECLAIM_RENDER_STEPS then hookServices(module, result[1]) end
		return result[1]
	end)
	loading[module] = nil
	local position = table.find(loadOrder, module)
	if position then table.remove(loadOrder, position) end
	if not ok then value = module:GetFullName() .. ": " .. tostring(value) end
	cache[module] = { ok = ok, value = value }
	if not ok then error(value, 0) end
	return value
end
-- Per-test hooks for one class. Before each test (and @Each row) the job
-- yields if it has held Studio past the yield budget, so the plugin can get a
-- heartbeat out, then records the test as owner.currentTest and announces it:
-- VS Code then knows a silence that follows is a busy test, not a dead Studio,
-- and which test it is. After the test it warns when the test took long
-- enough to matter.
-- Both also stream a line (start, and this try's result) into the output the
-- plugin sends with its heartbeats, so VS Code can tick each test off as it
-- finishes. These lines are not printed, and the per-class result lines stay
-- the final word.
local LIVE_START_MARKER = "${LIVE_START_MARKER}"
local LIVE_RESULT_MARKER = "${LIVE_RESULT_MARKER}"
-- Per-test guard. Each test method runs on its own thread under
-- TEST_TIMEOUT_SECONDS, so a test that yields and is never resumed (or
-- awaits a promise that never settles) fails on its own: its threads are
-- cancelled and the failure is raised on Lunit's thread, where Lunit records
-- it, runs afterEach and moves on to the next test. A bridge error in one of
-- the test's threads (see shim) fails it the same way, at once.
local currentGuard = nil
local function isPromise(value)
	return type(value) == "table" and type(value.await) == "function" and type(value.andThen) == "function"
end
local function yieldedAt(trace)
	local frames = {}
	for line in string.gmatch(tostring(trace or ""), "[^\\n]+") do
		local chunk, lineNumber = line:match('%[string "(LunitRun%.[^"]+)"%]:(%d+)')
		if not chunk then chunk, lineNumber = line:match("(LunitRun%.[^:%s]+):(%d+)") end
		if chunk and #frames < 3 then table.insert(frames, chunk:sub(10) .. ":" .. lineNumber) end
	end
	if #frames == 0 then return describeStall(trace) end
	return table.concat(frames, " <- ")
end
local function runGuardedTest(original, instance, ...)
	local guard = { threads = setmetatable({}, { __mode = "k" }) }
	-- The test's hooks sweep what this guard owns once the test has ended.
	currentGuard = guard
	local status, value = boundedWith(TEST_TIMEOUT_SECONDS, guard, function(...)
		local result = original(instance, ...)
		if isPromise(result) then
			local settled, reason = result:await()
			if not settled then error(reason, 0) end
		end
	end, ...)
	if status == "ok" then return end
	if status ~= "error" then
		for thread, owner in threadGuard do
			if owner == guard and thread ~= coroutine.running() and coroutine.status(thread) ~= "dead" then
				pcall(task.cancel, thread)
			end
		end
	end
	if status == "timeout" then
		error(string.format("timed out after %s s (lunit.studio.testTimeoutSeconds): still yielded at %s",
			tostring(TEST_TIMEOUT_SECONDS), yieldedAt(value)), 0)
	end
	-- "failed" (a bridge error, with its stack) or the test's own error, as raised.
	error(value, 0)
end
local function guardTests(cls)
	local methods = cls["lunit:method:test"]
	if type(methods) ~= "table" then return end
	for key, method in methods do
		local name = type(method) == "table" and (method.name or key) or nil
		local original = name and rawget(cls, name) or (name and cls[name])
		if type(method) == "table" and type(method.options) == "table" and method.options.isTest
			and type(original) == "function" then
			cls[name] = function(instance, ...)
				return runGuardedTest(original, instance, ...)
			end
		end
	end
end
-- What a test (or a test module) leaves behind: threads still alive, render
-- steps still bound, new children of the services below. Each is reclaimed
-- per the settings and reported on one "[lunit] LEAK" line, so it can be fixed
-- at the source.
local leakTotals = { tests = 0, modules = 0, threads = 0, renderSteps = 0, instances = 0 }
local LEAK_CONTAINERS = { "Workspace", "StarterGui", "ReplicatedStorage", "ServerStorage", "Lighting", "SoundService" }
local containers = {}
local reportedInstances = setmetatable({}, { __mode = "k" })
local function findContainers()
	table.clear(containers)
	for _, name in LEAK_CONTAINERS do
		local ok, service = pcall(function() return game:GetService(name) end)
		if not ok or typeof(service) ~= "Instance" then service = game:FindFirstChild(name) end
		if service then table.insert(containers, service) end
	end
	pcall(function()
		local player = game:GetService("Players").LocalPlayer
		local gui = player and player:FindFirstChildOfClass("PlayerGui")
		if gui then table.insert(containers, gui) end
	end)
end
local function snapshotContainers()
	local seen = {}
	for _, container in containers do
		local ok, children = pcall(function() return container:GetChildren() end)
		if ok then for _, child in children do seen[child] = true end end
	end
	return seen
end
-- Never touch anything that holds code: it may be the live-synced project
-- tree (Rojo adding a script mid-run), not something a test made.
local function holdsScripts(instance)
	local ok, result = pcall(function()
		if instance:IsA("LuaSourceContainer") then return true end
		for _, descendant in instance:GetDescendants() do
			if descendant:IsA("LuaSourceContainer") then return true end
		end
		return false
	end)
	return not ok or result
end
local function sweepInstances(before, leaks)
	if before == nil then return end
	for _, container in containers do
		local ok, children = pcall(function() return container:GetChildren() end)
		if ok then
			local names, count = {}, 0
			for _, child in children do
				if not before[child] and not reportedInstances[child] then
					reportedInstances[child] = true
					count += 1
					local label = child.ClassName .. ' "' .. child.Name .. '"'
					if holdsScripts(child) then
						label ..= " (kept: holds scripts)"
					elseif INSTANCE_POLICY == "destroy" then
						if pcall(function() child:Destroy() end) then label ..= " (destroyed)" end
					end
					if #names < 3 then table.insert(names, label) end
				end
			end
			if count > 0 then
				leakTotals.instances += count
				table.insert(leaks, count .. " instance(s) in " .. container.Name .. ": " .. table.concat(names, ", ")
					.. (count > #names and ", ..." or ""))
			end
		end
	end
end
-- Threads a shared library starts (a module under node_modules or
-- rbxts_include, outside the test module's own package) are not the test's
-- leak: React's scheduler (@rbxts-js, which Rojo names Scheduler) re-arms
-- itself on every frame of work, ripple spawns its own. They get no LEAK
-- line and are not counted as leaks; the job counts them once, for one line
-- at the end of the run. They still go when their module leaves the cache.
local LIBRARY_ROOTS = { node_modules = true, rbxts_include = true }
local packages = setmetatable({}, { __mode = "k" })
-- The package folder a module belongs to (node_modules.<name> or
-- node_modules.@scope.<name>, or rbxts_include itself); false for project code.
local function packageOf(module)
	local known = packages[module]
	if known ~= nil then return known end
	local found, child, ancestor = false, module, module.Parent
	local below = nil
	while ancestor ~= nil and ancestor ~= root do
		if ancestor.Name == "node_modules" then
			-- child is the package, or its @scope folder (then the package is below it).
			found = (child.Name:sub(1, 1) == "@" and below ~= nil) and below or child
			break
		end
		if LIBRARY_ROOTS[ancestor.Name] then found = ancestor break end
		below, child, ancestor = child, ancestor, ancestor.Parent
	end
	packages[module] = found
	return found
end
local function libraryModule(module, testModule)
	if not module then return false end
	local owning = packageOf(module)
	return owning ~= false and (testModule == nil or owning ~= packageOf(testModule))
end
local libraryThreads = { threads = 0, cancelled = 0, creators = {}, names = {} }
local libraryCounted = setmetatable({}, { __mode = "k" })
local function noteLibraryThread(thread, creator)
	if libraryCounted[thread] then return end
	libraryCounted[thread] = true
	libraryThreads.threads += 1
	local name = displayName(creator)
	if not libraryThreads.creators[name] then
		libraryThreads.creators[name] = true
		if #libraryThreads.names < 5 then table.insert(libraryThreads.names, name) end
	end
end
-- What the job reclaimed, for the line a chunked run prints after each job.
local reclaimStats = { testThreads = 0, moduleThreads = 0, keptThreads = 0, evicted = 0 }
local function creatorNames(creators)
	local names = {}
	for module in creators do
		if #names < 3 then table.insert(names, module and displayName(module) or "unknown code") end
	end
	return table.concat(names, ", ")
end
-- At a test's end: cancel (THREAD_POLICY "on") the alive threads the test
-- module's own code started; report the others and leave them running. One a
-- module loaded only by this test module started is cancelled when the module
-- ends and that module leaves the cache (cancelModuleThreads).
local function sweepThreads(set, testModule, leaks, notes)
	if THREAD_POLICY == "off" or set == nil then return end
	local cancelled, where = 0, {}
	local kept, keptWhere, keptBy = 0, {}, {}
	for thread in set do
		if thread ~= coroutine.running() and coroutine.status(thread) ~= "dead" then
			local creator = threadCreator[thread]
			reportedThreads[thread] = true
			if libraryModule(creator, testModule) then
				-- A shared library's own thread: not this test's leak.
				noteLibraryThread(thread, creator)
			elseif THREAD_POLICY == "on" and creator ~= nil and creator == testModule then
				cancelled += 1
				if #where < 2 then table.insert(where, yieldedAt(debug.traceback(thread))) end
				pcall(task.cancel, thread)
			else
				kept += 1
				if #keptWhere < 2 then table.insert(keptWhere, yieldedAt(debug.traceback(thread))) end
				keptBy[creator or false] = true
			end
		end
	end
	table.clear(set)
	reclaimStats.testThreads += cancelled
	reclaimStats.keptThreads += kept
	if cancelled > 0 then
		leakTotals.threads += cancelled
		table.insert(leaks, cancelled .. " thread(s) still alive, cancelled (at " .. table.concat(where, "; ") .. ")")
	end
	if kept > 0 then
		leakTotals.threads += kept
		local own = THREAD_POLICY == "report" and keptBy[testModule]
		local why = THREAD_POLICY == "on" and "started by " .. creatorNames(keptBy) .. ", not this test's code"
			or "lunit.studio.reclaim.threads is report"
		-- Threads another module started are not the test's to fix: reported,
		-- but never what failOnLeak fails it for.
		table.insert(own and leaks or notes, kept .. " thread(s) still alive, left running (" .. why .. "; at " .. table.concat(keptWhere, "; ") .. ")")
	end
end
-- At a test module's end (THREAD_POLICY "on"): cancel every alive thread
-- that the module, or a module leaving the require cache with it, started.
-- Nothing can reach those modules again, so nothing needs their threads.
local function cancelModuleThreads(creators, testModule, leaks)
	if THREAD_POLICY ~= "on" then return end
	local count, fresh, where, by = 0, 0, {}, {}
	for thread in threads do
		local creator = threadCreator[thread]
		if creator and creators[creator] and thread ~= coroutine.running() and thread ~= watchdogThread
			and coroutine.status(thread) ~= "dead" then
			reclaimStats.moduleThreads += 1
			if libraryModule(creator, testModule) then
				noteLibraryThread(thread, creator)
				libraryThreads.cancelled += 1
			else
				count += 1
				if not reportedThreads[thread] then fresh += 1 end
				if #where < 2 then table.insert(where, yieldedAt(debug.traceback(thread))) end
				by[creator] = true
			end
			pcall(task.cancel, thread)
			threads[thread] = nil
		end
	end
	if count > 0 then
		leakTotals.threads += fresh
		table.insert(leaks, count .. " thread(s) started by " .. creatorNames(by)
			.. " (leaving the require cache) still alive, cancelled (at " .. table.concat(where, "; ") .. ")")
	end
end
-- Render steps bound through RunService as @rbxts/services hands it out,
-- by name, with the test (guard) or test module (record) that bound them.
local function renderStepOwner()
	return threadGuard[coroutine.running()] or currentModuleRecord or false
end
local function proxyRunService(real)
	local proxy
	proxy = setmetatable({}, {
		__index = function(_, key)
			if key == "BindToRenderStep" then
				return function(_, name, ...)
					local result = real:BindToRenderStep(name, ...)
					boundRenderSteps[name] = { owner = renderStepOwner(), real = real }
					return result
				end
			elseif key == "UnbindFromRenderStep" then
				return function(_, name, ...)
					boundRenderSteps[name] = nil
					return real:UnbindFromRenderStep(name, ...)
				end
			end
			local value = real[key]
			if type(value) == "function" then
				return function(self, ...)
					if self == proxy then self = real end
					return value(self, ...)
				end
			end
			return value
		end,
		__newindex = function(_, key, value) real[key] = value end,
		__tostring = function() return tostring(real) end,
	})
	return proxy
end
-- roblox-ts code reaches RunService through @rbxts/services, which caches
-- each service on its table the first time it is asked for. Hand out the
-- tracking RunService there instead. (game:GetService("RunService") called
-- directly is not tracked.)
hookServices = function(module, exports)
	if type(exports) ~= "table" or module.Name ~= "services" or module.Parent == nil or module.Parent.Name ~= "@rbxts" then return end
	pcall(function()
		local existing = rawget(exports, "RunService")
		if existing ~= nil then
			rawset(exports, "RunService", proxyRunService(existing))
			return
		end
		local meta = getmetatable(exports)
		if type(meta) ~= "table" then return end
		local index = meta.__index
		meta.__index = function(self, name)
			local value
			if type(index) == "function" then value = index(self, name) elseif type(index) == "table" then value = index[name] end
			if name == "RunService" and value ~= nil then
				value = proxyRunService(value)
				rawset(self, name, value)
			end
			return value
		end
	end)
end
local function sweepRenderSteps(owner, leaks)
	if not RECLAIM_RENDER_STEPS then return end
	local names = {}
	for name, entry in boundRenderSteps do
		if entry.owner == owner then
			boundRenderSteps[name] = nil
			pcall(function() entry.real:UnbindFromRenderStep(name) end)
			table.insert(names, '"' .. tostring(name) .. '"')
		end
	end
	if #names > 0 then
		leakTotals.renderSteps += #names
		table.insert(leaks, #names .. " render step(s) still bound, unbound: " .. table.concat(names, ", "))
	end
end
local testsRun, lastMemoryHeapMb = 0, nil
local function heapMb()
	local ok, kb = pcall(collectgarbage, "count")
	if not ok or type(kb) ~= "number" then ok, kb = pcall(gcinfo) end
	return (ok and type(kb) == "number") and kb / 1024 or nil
end
local function memoryLine(where)
	local heap = heapMb()
	local totalOk, total = pcall(function() return game:GetService("Stats"):GetTotalMemoryUsageMb() end)
	if heap then lastMemoryHeapMb = heap end
	log(string.format("memory %s: total %s, Lua heap %s", where,
		(totalOk and type(total) == "number") and string.format("%.1f MB", total) or "n/a",
		heap and string.format("%.1f MB", heap) or "n/a"))
end
-- After a test module: the modules it loaded first leave the require cache,
-- so their module-level state (caches, fixtures, the test class and its
-- instances) can be collected. A module that something loaded earlier (and
-- kept) also imports is kept, with everything it imports: dropping it would
-- give later tests a second copy of it.
local function evictableModules(record)
	local evictable = { [record.module] = true }
	for _, module in record.loaded do evictable[module] = true end
	local changed = true
	while changed do
		changed = false
		for module in evictable do
			for importer in importedBy[module] or {} do
				if not evictable[importer] and importer ~= runtimeCopy then
					evictable[module] = nil
					changed = true
					break
				end
			end
		end
	end
	return evictable
end
local function evictModules(evictable)
	for module in evictable do
		if cache[module] ~= nil then reclaimStats.evicted += 1 end
		cache[module] = nil
		importedBy[module] = nil
	end
	for _, importers in importedBy do
		for importer in importers do
			if evictable[importer] then importers[importer] = nil end
		end
	end
end
local function finishModule(record, original)
	currentModuleRecord = nil
	local leaks = {}
	sweepRenderSteps(record, leaks)
	sweepInstances(record.instances, leaks)
	-- Without module reclaim nothing leaves the cache: only the test module's
	-- own threads go.
	local evictable = RECLAIM_MODULES and evictableModules(record) or { [record.module] = true }
	cancelModuleThreads(evictable, record.module, leaks)
	if #leaks > 0 then
		leakTotals.modules += 1
		log("LEAK " .. displayName(original) .. " (module load, BeforeAll or AfterAll): " .. table.concat(leaks, "; "))
	end
	if RECLAIM_MODULES then evictModules(evictable) end
	if MEMORY_LOG_EVERY > 0 then
		local heap = heapMb()
		if heap and lastMemoryHeapMb and heap - lastMemoryHeapMb >= MEMORY_CLIMB_MB then
			memoryLine("after module " .. original.Name)
		end
	end
end
-- The hooks of the class running now, for Lunit's runOnce (wrapRunOnce).
local activeHooks = nil
-- With no leak check, a test settles at onTestEnd, as before reclaiming.
local LEAK_CHECKS = RECLAIM_RENDER_STEPS or INSTANCE_POLICY ~= "off" or THREAD_POLICY ~= "off"
local function testHooks(className, testModule)
	local testStarted = os.clock()
	local instancesBefore, pending = nil, nil
	-- The test that just ended, once its afterEach has run: what is still here
	-- was left behind. Lunit (4.x) calls onTestEnd from runTestMethod, before
	-- runOnce runs afterEach, so this waits for the end of runOnce (wrapRunOnce).
	-- Without that hook it waits for the next test's start, or the class's end.
	-- The test's live result goes out here, so failOnLeak shows in it.
	local function settle()
		local ended = pending
		pending = nil
		if ended == nil then return end
		local label, testResult, guard = ended.label, ended.result, ended.guard
		local leaks, notes = {}, {}
		if guard then
			sweepThreads(guard.threads, testModule, leaks, notes)
			sweepRenderSteps(guard, leaks)
		end
		if INSTANCE_POLICY ~= "off" then sweepInstances(ended.instancesBefore, leaks) end
		if #leaks + #notes > 0 then
			leakTotals.tests += 1
			local all = table.clone(leaks)
			table.move(notes, 1, #notes, #all + 1, all)
			log("LEAK " .. className .. " > " .. tostring(label) .. ": " .. table.concat(all, "; "))
		end
		if #leaks > 0 and FAIL_ON_LEAK and type(testResult) == "table" and testResult.passed and not testResult.skipped then
			testResult.passed = false
			testResult.errorMessage = "left something behind (lunit.studio.reclaim.failOnLeak): " .. table.concat(leaks, "; ")
		end
		testsRun += 1
		if type(testResult) == "table" and not testResult.passed and not testResult.skipped then sawFailure = true end
		if MEMORY_LOG_EVERY > 0 and testsRun % MEMORY_LOG_EVERY == 0 then
			memoryLine("after " .. testsRun .. " test(s), in " .. className)
		end
		if type(testResult) == "table" then
			local status = testResult.skipped and "skipped" or (testResult.passed and "passed" or "failed")
			table.insert(LUNIT_OUTPUT_BUFFER, LIVE_RESULT_MARKER .. table.concat({
				lunitB64Encode(className),
				lunitB64Encode(testResult.label or label),
				status,
				tostring(math.floor((testResult.elapsedTimeMs or 0) + 0.5)),
				testResult.errorMessage ~= nil and lunitB64Encode(testResult.errorMessage) or "",
			}, "\\t"))
		end
	end
	local function settleSafely()
		local settled, err = pcall(settle)
		if not settled then log("ERROR: leak check failed: " .. tostring(err)) end
	end
	return {
		-- From wrapRunOnce: before beforeEach, and after afterEach.
		beforeRun = function()
			settleSafely()
			if INSTANCE_POLICY ~= "off" then instancesBefore = snapshotContainers() end
		end,
		afterRun = settleSafely,
		-- After the class (and the fallback's last test).
		finish = settleSafely,
		onTestStart = function(label)
			settleSafely()
			lunitYieldBetweenClasses()
			if INSTANCE_POLICY ~= "off" and instancesBefore == nil then instancesBefore = snapshotContainers() end
			owner.currentTest = className .. " > " .. tostring(label)
			table.insert(LUNIT_OUTPUT_BUFFER, LIVE_START_MARKER .. lunitB64Encode(className) .. "\\t" .. lunitB64Encode(label))
			testStarted = os.clock()
			owner.currentTestStarted = testStarted
			if type(owner.announce) == "function" then pcall(owner.announce) end
		end,
		onTestEnd = function(label, testResult)
			local took = os.clock() - testStarted
			owner.currentTest = nil
			pending = { label = label, result = testResult, guard = currentGuard, instancesBefore = instancesBefore }
			currentGuard = nil
			instancesBefore = nil
			if not LEAK_CHECKS then settleSafely() end
			if SLOW_TEST_WARNING_SECONDS > 0 and took >= SLOW_TEST_WARNING_SECONDS then
				log(string.format("WARNING: slow test %s > %s took %.1f s. A test that runs this long without yielding blocks Studio (and the bridge heartbeat); tag it Slow or make it yield. (lunit.studio.slowTestWarningSeconds)",
					className, tostring(label), took))
			end
		end,
	}
end
-- Lunit's TestClassRunner.runOnce runs beforeEach, the test (whose
-- runTestMethod calls the reporter's onTestEnd), then afterEach. Wrapped, the
-- running class's hooks get the leak check after afterEach. Lunit's runner
-- module is already in the cache once Lunit has loaded; anything else
-- (another layout, a runOnce that is gone) leaves the fallback in testHooks.
local function wrapRunOnce(frameworkCopy)
	pcall(function()
		local lib = frameworkCopy and frameworkCopy:FindFirstChild("lib")
		local runner = lib and lib:FindFirstChild("runner")
		local classModule = runner and runner:FindFirstChild("class")
		local entry = classModule and cache[classModule]
		local exports = entry and entry.ok and entry.value
		local TestClassRunner = type(exports) == "table" and exports.TestClassRunner
		if type(TestClassRunner) ~= "table" or type(TestClassRunner.runOnce) ~= "function" then return end
		local original = TestClassRunner.runOnce
		TestClassRunner.runOnce = function(self, ...)
			local hooks = activeHooks
			if hooks then hooks.beforeRun() end
			local result = original(self, ...)
			if hooks == nil then return result end
			if isPromise(result) and type(result.finally) == "function" then
				-- finally passes the result (or the rejection) on unchanged.
				return result:finally(function() hooks.afterRun() end)
			end
			hooks.afterRun()
			return result
		end
	end)
end
local loadSeconds, executionSeconds = 0, 0
local ok, failure = xpcall(function()
	log("isolation: Folder/ModuleScript trees; real services remain live. Tests must disconnect service events and dispose external resources in teardown.")
	local tests, runtimes, frameworks = {}, {}, {}
	-- Only original DataModel instances are discovered. The snapshot is detached.
	local originals = {}
	for _, instance in game:GetDescendants() do
		local ancestor = instance
		local projectInstance = true
		while ancestor and ancestor ~= game do
			if ancestor:IsA("Plugin") or (ancestor.Parent == game and ancestor.Name == "PluginDebugService") then
				projectInstance = false
				break
			end
			ancestor = ancestor.Parent
		end
		if projectInstance then table.insert(originals, instance) end
	end
	for _, instance in originals do
		if instance:IsA("ModuleScript") then
			if instance.Name == "RuntimeLib" then table.insert(runtimes, instance) end
			if (instance.Name:match("%.test$") or instance.Name:match("%.spec$"))
				and (instance.Parent == nil or instance.Parent.Name ~= "forks") then
				table.insert(tests, instance)
			end
		end
		if instance.Name == "lunit" and instance.Parent and instance.Parent.Name == "@rbxts" then
			table.insert(frameworks, instance)
		end
	end
	if #runtimes ~= 1 or #frameworks ~= 1 then
		error("isolation: expected exactly one RuntimeLib and @rbxts/lunit; found " .. #runtimes .. " and " .. #frameworks .. "; multiple runtime/package layouts are unsupported")
	end
	if #tests == 0 then error("no *.test / *.spec ModuleScripts found anywhere in this place") end
	-- A selected run loads only the modules holding the selected tests, so a
	-- module elsewhere that cannot load (or hangs loading) cannot touch it. If
	-- no module name matches, load them all rather than run nothing.
	if SELECTED_MODULES ~= nil then
		local narrowed = {}
		for _, test in tests do
			if SELECTED_MODULES[test.Name] then table.insert(narrowed, test) end
		end
		if #narrowed > 0 or STRICT_MODULES then
			if #narrowed < #tests then
				log("loading " .. #narrowed .. " of " .. #tests .. " test module(s): the ones holding the selected tests.")
			end
			tests = narrowed
		end
	end
	-- Snapshotting every module in the place is what makes an unrelated tree
	-- able to break a run, so a failure here only takes that module out of the
	-- snapshot. Anything the run actually needs still fails hard below, where
	-- the recorded reason is reported against whatever asked for it.
	for _, instance in originals do
		if instance:IsA("ModuleScript") then
			local snapshotOk, failure = pcall(snapshot, instance)
			if not snapshotOk then
				local lengthOk, length = pcall(function() return #instance.Source end)
				skipped[instance] = tostring(failure) .. (lengthOk and (" [" .. length .. " characters of source]") or "")
				table.insert(skippedOrder, instance)
			end
		end
	end
	-- Include empty folders used by package lookup, without Scripts or world assets.
	for _, instance in originals do
		if instance:IsA("Folder") and copies[instance.Parent] then snapshot(instance) end
	end
	-- A stub stands where each skipped module was, so WaitForChild and
	-- TS.import find it and requiring it fails with the reason. A stub under
	-- an unsupported ancestor gets Folder stand-ins for that ancestry.
	local function standInFor(instance)
		if instance == game then return root end
		local existing = copies[instance] or standIns[instance]
		if existing then return existing end
		local parent = instance.Parent
		if parent == nil then return nil end
		local parentCopy = standInFor(parent)
		if parentCopy == nil then return nil end
		local folder = Instance.new("Folder")
		folder.Name = instance.Name
		folder.Parent = parentCopy
		standIns[instance] = folder
		return folder
	end
	for _, instance in skippedOrder do
		local parentCopy = instance.Parent and standInFor(instance.Parent)
		if parentCopy then
			local stub = Instance.new("ModuleScript")
			stub.Name = instance.Name
			stub.Parent = parentCopy
			stubs[stub] = skipped[instance]
		end
	end
	-- Every other child of a snapshotted container (a LocalScript, Script,
	-- Actor, value object, RemoteEvent, Model...) gets an empty same-class,
	-- same-name placeholder, so code waiting for it by name gets an answer.
	-- Scripts among them are disabled and have no source; nothing is copied
	-- from the world beyond name, attributes and a value object's Value.
	local placeholders = 0
	for _, instance in originals do
		local parentCopy = copies[instance.Parent]
		if parentCopy ~= nil and copies[instance] == nil and standIns[instance] == nil
			and not instance:IsA("ModuleScript") then
			local created, placeholder = pcall(Instance.new, instance.ClassName)
			if not created then placeholder = Instance.new("Folder") end
			pcall(function() if placeholder:IsA("BaseScript") then placeholder.Enabled = false end end)
			pcall(function() if placeholder:IsA("ValueBase") then placeholder.Value = instance.Value end end)
			pcall(function() for key, value in instance:GetAttributes() do placeholder:SetAttribute(key, value) end end)
			placeholder.Name = instance.Name
			placeholder.Parent = parentCopy
			placeholders += 1
		end
	end
	if #skippedOrder > 0 then
		-- One capped line, not one per module: a large place can carry many.
		local names = {}
		for index = 1, math.min(#skippedOrder, SKIPPED_REPORT_LIMIT) do
			local instance = skippedOrder[index]
			table.insert(names, instance:GetFullName() .. " (" .. skipped[instance] .. ")")
		end
		local remaining = #skippedOrder - #names
		log("WARNING: " .. #skippedOrder .. " module(s) skipped: "
			.. table.concat(names, "; ") .. (remaining > 0 and ("; and " .. remaining .. " more") or "")
			.. ". Each is left in the snapshot as a stub; a test that requires one fails with that reason.")
	end
	log(string.format("live-sync setup %.2f ms (%d tests, %d non-module placeholder(s))", (os.clock() - started) * 1000, #tests, placeholders))
	-- Loads one module tree with the load timeout. A load that times out is
	-- cancelled; its modules are cached as failed with where it stalled.
	local function boundedLoad(label, fn, ...)
		local status, value = bounded(LOAD_TIMEOUT_SECONDS, fn, ...)
		if status == "timeout" then
			local message = "timed out after " .. LOAD_TIMEOUT_SECONDS .. " s loading " .. label .. " (" .. describeStall(value) .. ")"
			abandonLoads(message)
			return false, message
		end
		return status == "ok", value
	end
	local framework = frameworks[1]:FindFirstChild("out") or frameworks[1]
	-- The runtime and the framework are needed by every test, so a skip here is
	-- fatal rather than a warning.
	for _, required in { runtimes[1], framework } do
		if copies[required] == nil then
			error("isolation: " .. required:GetFullName() .. " could not be snapshotted: "
				.. tostring(skipped[required] or "it is outside the snapshot"))
		end
	end
	runtimeCopy = copies[runtimes[1]]
	if INSTANCE_POLICY ~= "off" then findContainers() end
	local loadStart = os.clock()
	local runtimeLoaded, runtime = boundedLoad(runtimes[1]:GetFullName(), isolatedRequire, runtimes[1])
	if not runtimeLoaded then error(runtime, 0) end
	-- Normalize import contexts/targets BEFORE RuntimeLib touches _G or its
	-- registeredLibraries table, preserving a single identity for absolute imports.
	-- The path is resolved here too: RuntimeLib reaches each part through
	-- WaitForChild, and nothing is ever added to the snapshot, so a missing
	-- part fails now instead of waiting for ever.
	local import = runtime.import
	runtime.import = function(context, target, ...)
		local resolved = copies[target] or target
		if typeof(resolved) == "Instance" and (resolved == root or resolved:IsDescendantOf(root)) then
			local current = resolved
			for index = 1, select("#", ...) do
				local name = select(index, ...)
				local child = current:FindFirstChild(name)
				if child == nil then
					error('isolation: ' .. displayName(current) .. ' has no child "' .. tostring(name)
						.. '" in the snapshot, so importing it would wait for ever', 0)
				end
				current = child
			end
		end
		if not RECLAIM_MODULES then
			return import(copies[context] or context, resolved, ...)
		end
		-- Remember whose import this is, for the require it makes.
		local thread = coroutine.running()
		local previous = importContext[thread]
		importContext[thread] = copies[context] or context
		local result = table.pack(pcall(import, copies[context] or context, resolved, ...))
		importContext[thread] = previous
		if not result[1] then error(result[2], 0) end
		return table.unpack(result, 2, result.n)
	end
	local lunitLoaded, lunit = boundedLoad("@rbxts/lunit", runtime.import, copies[runtimes[1]], copies[framework])
	if not lunitLoaded then error(lunit, 0) end
	if LEAK_CHECKS then wrapRunOnce(copies[framework]) end
	loadSeconds += os.clock() - loadStart
	owner.phase = "tests"
	local classesLeftOut, testsLeftOut, slowLeftOut = 0, 0, 0
	for index, original in tests do
		-- Whole-run watchdog: VS Code stops waiting a little after this, so
		-- stop starting modules by then too.
		if os.clock() - started >= DEADLINE_SECONDS then
			log(string.format("ERROR: stopped after %d s, the live-sync timeout; %d test module(s) not run.",
				DEADLINE_SECONDS, #tests - index + 1))
			break
		end
		loadStart = os.clock()
		-- A test under an unsupported ancestor is reported as that test failing
		-- to load, never quietly dropped from the results.
		local loaded, cls
		local copy = copies[original]
		local record = nil
		if RECLAIM_MODULES or RECLAIM_RENDER_STEPS or INSTANCE_POLICY ~= "off" or THREAD_POLICY == "on" then
			record = { module = copy, loaded = {}, instances = INSTANCE_POLICY ~= "off" and snapshotContainers() or nil }
			currentModuleRecord = record
		end
		if copy ~= nil and lunitSourceHasClassTag(sources[copy]) then
			-- Class-level @Tag("Lune"): never loaded.
			classesLeftOut += 1
			loaded, cls = true, nil
		elseif copy == nil then
			loaded, cls = false, tostring(skipped[original] or "isolation: module is outside the snapshot")
		else
			loaded, cls = boundedLoad(original:GetFullName(), runtime.import, copies[runtimes[1]], copy)
		end
		loadSeconds += os.clock() - loadStart
		if not loaded then
			log("ERROR: failed to load test module " .. original:GetFullName() .. ": " .. tostring(cls))
		elseif type(cls) == "table" then
			local className = tostring(cls)
			local run, classLeftOut, methodsLeftOut, slowMethodsLeftOut = lunitFilterClass(cls, className)
			if classLeftOut then classesLeftOut += 1 end
			testsLeftOut += methodsLeftOut
			slowLeftOut += slowMethodsLeftOut
			if run then
				local executionStart = os.clock()
				local remaining = DEADLINE_SECONDS - (os.clock() - started)
				guardTests(cls)
				local hooks = testHooks(className, copy)
				activeHooks = hooks
				local status, err = bounded(math.max(remaining, 0), lunitRunClass, lunit, cls, className, hooks)
				activeHooks = nil
				hooks.finish()
				owner.currentTest = nil
				executionSeconds += os.clock() - executionStart
				if status == "timeout" then
					log(string.format("ERROR: test class %s was still running at the %d s live-sync timeout and was cancelled (%s); %d test module(s) not run.",
						className, DEADLINE_SECONDS, describeStall(err), #tests - index))
					break
				elseif status == "error" then
					log("ERROR: test runner failed: " .. tostring(err))
				end
				-- Host task API: yield to Studio between classes.
				lunitYieldBetweenClasses()
			end
		end
		if record then finishModule(record, original) end
	end
	if classesLeftOut > 0 or testsLeftOut > 0 then
		log("left out " .. classesLeftOut .. " " .. LUNIT_EXCLUDED_TAG .. "-tagged test class(es) and "
			.. testsLeftOut .. " " .. LUNIT_EXCLUDED_TAG .. "-tagged test(s): run them with the Lune profile.")
	end
	if slowLeftOut > 0 then log(lunitSlowLeftOutNote(slowLeftOut)) end
end, debug.traceback)
if not ok then log("ERROR: " .. tostring(failure)) end
if leakTotals.tests + leakTotals.modules > 0 then
	log(string.format("leaks: %d test(s) and %d test module(s) left something behind: %d thread(s), %d render step(s), %d instance(s). Fix them at the source; see the LEAK lines.",
		leakTotals.tests, leakTotals.modules, leakTotals.threads, leakTotals.renderSteps, leakTotals.instances))
end
if MEMORY_LOG_EVERY > 0 and testsRun >= MEMORY_LOG_EVERY then memoryLine("at the end of the run (" .. testsRun .. " tests)") end
if libraryThreads.threads > 0 then
	table.insert(LUNIT_OUTPUT_BUFFER, "${LIBRARY_THREADS_MARKER}" .. table.concat({
		tostring(libraryThreads.threads), tostring(libraryThreads.cancelled), lunitB64Encode(table.concat(libraryThreads.names, "\\n")),
	}, "\\t"))
end
if HEALTH_CHECK == "always" and (RECLAIM_MODULES or LEAK_CHECKS) then
	log(string.format("reclaimed in this job: %d thread(s) cancelled at a test's end and %d at a test module's end (%d of those started by shared libraries), %d left running; %d render step(s) unbound; %d leftover instance(s); %d module(s) dropped from the require cache.",
		reclaimStats.testThreads, reclaimStats.moduleThreads, libraryThreads.cancelled, reclaimStats.keptThreads,
		leakTotals.renderSteps, leakTotals.instances, reclaimStats.evicted))
end
if HEALTH_CHECK == "always" or (HEALTH_CHECK == "failures" and sawFailure) then checkHealth("after") end
local cleanupStart = os.clock()
-- Promise awaiters can resume this job synchronously inside _resolve. Yield
-- out of that resume stack before closing the environment: the resolver still
-- needs to run its finally callbacks and schedule its own thread disposal.
-- Use the host task API, not the run-owned scheduler that cleanup will cancel.
task.wait()
cleanup()
owner.cleanup = nil
log(string.format("live-sync loading %.2f ms; execution %.2f ms; cleanup %.2f ms",
	loadSeconds * 1000, executionSeconds * 1000, (os.clock() - cleanupStart) * 1000))
return table.concat(LUNIT_OUTPUT_BUFFER, "\\n")
`;
}
