-- What a long live-sync run reclaims after each test and test module:
-- threads a test left running, render steps it left bound, instances it left
-- in the services, and the require cache of finished modules; each reported
-- on a "[lunit] LEAK" line, plus memory lines.
--   args[1]: job with every reclaim on, instances "destroy", memory every 2 tests
--   args[2]: job with every reclaim on, instances "report", failOnLeak
--   args[3]: job with reclaim off (the job as it was before reclaiming)
--   args[4]: job with every reclaim on but threads "report"
--   (run 5 reuses args[1] with Lunit's runOnce out of reach: the fallback)
-- Threads: only the ones a test module's own code started are cancelled when
-- a test ends. A scheduler a library starts on first use (React's) runs on:
-- cancelled when the module that loaded it leaves the cache, never when the
-- library is shared.
local fs = require('@lune/fs')
local luau = require('@lune/luau')
local roblox = require('@lune/roblox')
local task = require('@lune/task')
local process = require('@lune/process')

local game = roblox.Instance.new('Folder')
game.Name = 'game'
local function node(class, name, parent, source)
	local inst = roblox.Instance.new(class)
	inst.Name = name
	inst.Parent = parent
	if source then inst.Source = source end
	return inst
end
local workspace = node('Folder', 'Workspace', game)
local lighting = node('Folder', 'Lighting', game)
node('Part', 'Baseplate', workspace)
local rs = node('Folder', 'ReplicatedStorage', game)
node('ModuleScript', 'RuntimeLib', rs, [[
local TS = {}
function TS.import(context, module, ...)
	for i = 1, select('#', ...) do module = module:FindFirstChild((select(i, ...))) end
	return require(module)
end
return TS
]])
local scope = node('Folder', '@rbxts', node('Folder', 'node_modules', rs))
-- Like Lunit 4.0.2: each test method in name order through
-- TestClassRunner.runOnce (lib/runner/class), which runs beforeEach, the test
-- (whose runTestMethod calls the reporter's onTestEnd), then afterEach, and
-- returns a promise. It loads a helper of its own first, so that helper is
-- shared by every test.
local lunitModule = node('ModuleScript', 'lunit', scope, [[
require(script.Parent.lunitShared)
-- (Run 5 renames lib, so the job cannot find runOnce to wrap.)
local TestClassRunner = require((script:FindFirstChild("lib") or script:FindFirstChild("internal")).runner.class).TestClassRunner
return { TestRunner = { fromClasses = function(self, classes)
	return { run = function(self, options)
		local cls = classes[1]
		local names = {}
		for key, method in cls["lunit:method:test"] do
			if method.options.isTest then table.insert(names, method.name or key) end
		end
		table.sort(names)
		local runner = { cls = cls, instance = setmetatable({}, { __index = cls }) }
		for _, name in names do
			TestClassRunner.runOnce(runner, name, options):await()
		end
		return { expect = function() return { numTestsFailed = 0 } end }
	end }
end } }
]])
local lunitLib = node('Folder', 'lib', lunitModule)
node('ModuleScript', 'class', node('Folder', 'runner', lunitLib), [[
local function resolved(...)
	local values = table.pack(...)
	local promise
	promise = {
		await = function() return true, table.unpack(values, 1, values.n) end,
		andThen = function(_, fn) return resolved(fn(table.unpack(values, 1, values.n))) end,
		finally = function(_, fn) fn() return promise end,
	}
	return promise
end
local TestClassRunner = {}
function TestClassRunner.runTestMethod(self, name, options)
	options.reporter:onTestStart(name)
	local ok, err = pcall(function() return self.cls[name](self.instance) end)
	local result = { passed = ok, label = name, elapsedTimeMs = 0, errorMessage = (not ok) and tostring(err) or nil }
	options.reporter:onTestEnd(name, result)
	return result
end
function TestClassRunner.runOnce(self, name, options)
	if self.cls.beforeEach then self.cls.beforeEach(self.instance) end
	local result = TestClassRunner.runTestMethod(self, name, options)
	if self.cls.afterEach then self.cls.afterEach(self.instance) end
	return resolved(result)
end
return { TestClassRunner = TestClassRunner }
]])
node('ModuleScript', 'lunitShared', scope, [[
HARNESS.sharedLoads += 1
local loop
return { startLoop = function()
	if loop then return end
	loop = task.spawn(function()
		while true do
			HARNESS.sharedTicks += 1
			task.wait(0.01)
		end
	end)
end }
]])
-- @rbxts-js/scheduler (React's): re-arms itself with task.delay for every
-- frame of work. A shared library's threads are not a test's leak: never on a
-- LEAK line. Named and nested as Rojo syncs the real package (its nested
-- project file renames the folder to "Scheduler").
node('ModuleScript', 'default', node('Folder', 'SchedulerHostConfig', node('Folder', 'forks', node('Folder', 'Scheduler', node('Folder', '@rbxts-js', scope.Parent)))), [[
local armed = false
local function work()
	HARNESS.schedulerTicks += 1
	task.delay(0.01, work)
end
return { schedule = function()
	if armed then return end
	armed = true
	task.delay(0, work)
end }
]])
-- Like React's scheduler: one thread, started by the first mount, renders
-- every later mount too.
node('ModuleScript', 'reactLike', rs, [[
local queue, scheduler = {}, nil
return { mount = function(name)
	local root = { name = name, mounted = false }
	table.insert(queue, root)
	if scheduler == nil then
		scheduler = task.spawn(function()
			while true do
				for _, pending in queue do pending.mounted = true end
				table.clear(queue)
				task.wait(0.01)
			end
		end)
	end
	return root
end }
]])
node('ModuleScript', 'react.test', rs, [[
local TS = require(script.Parent:FindFirstChild("RuntimeLib"))
local React = TS.import(script, script.Parent, "reactLike")
local shared = TS.import(script, script.Parent:FindFirstChild("node_modules"):FindFirstChild("@rbxts"), "lunitShared")
local Scheduler = TS.import(script, script.Parent:FindFirstChild("node_modules"):FindFirstChild("@rbxts-js"), "Scheduler", "forks", "SchedulerHostConfig", "default")
local Mounts = setmetatable({}, { __tostring = function() return "Mounts" end })
local function test(name) return { name = name, options = { isTest = true } } end
Mounts["lunit:method:test"] = {
	a_mount_one = test("a_mount_one"), b_mount_two = test("b_mount_two"),
	c_shared = test("c_shared"), d_shared_runs = test("d_shared_runs"),
	e_scheduler = test("e_scheduler"),
}
function Mounts.e_scheduler()
	Scheduler.schedule()
	local before = HARNESS.schedulerTicks
	task.wait(0.05)
	assert(HARNESS.schedulerTicks > before, "the scheduler runs")
end
local function mounts(name)
	local root = React.mount(name)
	local begin = os.clock()
	while not root.mounted and os.clock() - begin < 0.5 do task.wait(0.01) end
	assert(root.mounted, name .. " never mounted")
end
function Mounts.a_mount_one() mounts("One") end
function Mounts.b_mount_two() mounts("Two") end
function Mounts.c_shared() shared.startLoop() end
function Mounts.d_shared_runs()
	local before = HARNESS.sharedTicks
	task.wait(0.05)
	assert(HARNESS.sharedTicks > before, "a loop a shared module started must keep running")
end
return Mounts
]])
-- @rbxts/services, as published: caches each service on first lookup.
node('ModuleScript', 'services', scope, [[
return setmetatable({}, { __index = function(self, name)
	local service = HARNESS_SERVICES[name]
	self[name] = service
	return service
end })
]])
-- Module-level state shared by two test modules: with module reclaim it is
-- loaded afresh for the second, so the first one's copy can be collected.
node('ModuleScript', 'cacheHolder', rs, 'HARNESS.cacheLoads += 1\nreturn { items = {} }')
node('ModuleScript', 'leaky.test', rs, [[
local TS = require(script.Parent:FindFirstChild("RuntimeLib"))
local scope = script.Parent:FindFirstChild("node_modules"):FindFirstChild("@rbxts")
local Services = TS.import(script, scope, "services")
local holder = TS.import(script, script.Parent, "cacheHolder")
TS.import(script, scope, "lunitShared")
table.insert(holder.items, "leaky")
HARNESS.maxItems = math.max(HARNESS.maxItems, #holder.items)
-- roblox-ts classes print as their name; the job names tests by it.
local Leaky = setmetatable({}, { __tostring = function() return "Leaky" end })
local function test(name) return { name = name, options = { isTest = true } } end
Leaky["lunit:method:test"] = {
	a_thread = test("a_thread"), b_render = test("b_render"), c_instance = test("c_instance"),
	d_clean = test("d_clean"), e_script = test("e_script"), f_teardown = test("f_teardown"),
}
-- Leaves a part and a loop for its afterEach to clean up: nothing to report,
-- and the loop is still running when afterEach comes to stop it.
function Leaky.f_teardown(self)
	local part = Instance.new("Part")
	part.Name = "Fixture"
	part.Parent = game:FindFirstChild("Workspace")
	self.fixture = part
	self.loop = task.spawn(function()
		while true do task.wait(0.01) end
	end)
end
function Leaky.afterEach(self)
	if self.loop then
		HARNESS.teardownSawLoop = coroutine.status(self.loop)
		task.cancel(self.loop)
		self.loop = nil
	end
	if self.fixture then
		self.fixture:Destroy()
		self.fixture = nil
	end
end
-- A background loop nobody stops.
function Leaky.a_thread()
	task.spawn(function()
		while true do
			HARNESS.ticks += 1
			task.wait(0.02)
		end
	end)
end
function Leaky.b_render()
	Services.RunService:BindToRenderStep("LeakyStep", 1, function() end)
end
function Leaky.c_instance()
	local part = Instance.new("Part")
	part.Name = "Ball"
	part.Parent = game:FindFirstChild("Workspace")
end
-- Cleans up after itself: nothing to report.
function Leaky.d_clean()
	assert(Services.RunService:IsStudio(), "other RunService members still work")
	Services.RunService:BindToRenderStep("CleanStep", 1, function() end)
	Services.RunService:UnbindFromRenderStep("CleanStep")
	task.spawn(function() end)
	local part = Instance.new("Part")
	part.Parent = game:FindFirstChild("Workspace")
	part:Destroy()
end
-- Something holding a script appears in ReplicatedStorage: it may be Rojo
-- syncing the project, so it is reported but never destroyed.
function Leaky.e_script()
	local folder = Instance.new("Folder")
	folder.Name = "Synced"
	folder.Parent = game:FindFirstChild("ReplicatedStorage")
	Instance.new("Script").Parent = folder
end
return Leaky
]])
node('ModuleScript', 'moduleLeak.test', rs, [[
local folder = Instance.new("Folder")
folder.Name = "FromLoad"
folder.Parent = game:FindFirstChild("Lighting")
local Loaded = setmetatable({}, { __tostring = function() return "Loaded" end })
Loaded["lunit:method:test"] = { only = { name = "only", options = { isTest = true } } }
function Loaded.only() end
return Loaded
]])
node('ModuleScript', 'stateB.test', rs, [[
local TS = require(script.Parent:FindFirstChild("RuntimeLib"))
local holder = TS.import(script, script.Parent, "cacheHolder")
TS.import(script, script.Parent:FindFirstChild("node_modules"):FindFirstChild("@rbxts"), "lunitShared")
table.insert(holder.items, "stateB")
HARNESS.maxItems = math.max(HARNESS.maxItems, #holder.items)
local StateB = setmetatable({}, { __tostring = function() return "StateB" end })
StateB["lunit:method:test"] = { sees = { name = "sees", options = { isTest = true } } }
function StateB.sees() end
return StateB
]])

local HARNESS = { ticks = 0, cacheLoads = 0, sharedLoads = 0, maxItems = 0, sharedTicks = 0, schedulerTicks = 0, teardownSawLoop = nil }
local bound = {}
local RunService = {}
function RunService:BindToRenderStep(name, _priority, fn) bound[name] = fn end
function RunService:UnbindFromRenderStep(name) bound[name] = nil end
function RunService:IsStudio() return true end

local environment = {
	game = game, Instance = roblox.Instance, task = task, print = function() end, warn = function() end,
	HARNESS = HARNESS, HARNESS_SERVICES = { RunService = RunService },
}
environment.loadstring = function(source, name)
	local ok, result = pcall(luau.load, source, { debugName = name, environment = environment, injectGlobals = true })
	return ok and result or nil, not ok and result or nil
end

local B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
local function b64decode(data)
	data = data:gsub('[^%w%+/=]', '')
	local out, bits, count = {}, 0, 0
	for i = 1, #data do
		local c = data:sub(i, i)
		if c == '=' then break end
		bits = bits * 64 + (B64:find(c, 1, true) - 1)
		count += 6
		if count >= 8 then
			count -= 8
			table.insert(out, string.char(math.floor(bits / 2 ^ count) % 256))
			bits %= 2 ^ count
		end
	end
	return table.concat(out)
end
local function results(output)
	local byLabel = {}
	for line in output:gmatch('[^\n]+') do
		local payload = line:match('^@@LUNIT_RESULT@@(.*)$')
		if payload then
			local fields = string.split(payload, '\t')
			byLabel[b64decode(fields[2])] = { status = fields[3], message = fields[5] ~= '' and b64decode(fields[5]) or nil }
		end
	end
	return byLabel
end

-- The job's count of threads shared libraries started (@@LUNIT_LIBRARY_THREADS@@).
local function libraryThreads(output)
	for line in output:gmatch('[^\n]+') do
		local payload = line:match('^@@LUNIT_LIBRARY_THREADS@@(.*)$')
		if payload then
			local fields = string.split(payload, '\t')
			return { threads = tonumber(fields[1]), cancelled = tonumber(fields[2]), names = b64decode(fields[3]) }
		end
	end
	return nil
end

local function reset()
	HARNESS.ticks, HARNESS.cacheLoads, HARNESS.sharedLoads, HARNESS.maxItems, HARNESS.sharedTicks = 0, 0, 0, 0, 0
	HARNESS.schedulerTicks, HARNESS.teardownSawLoop = 0, nil
	table.clear(bound)
	for _, container in { workspace, lighting, rs } do
		for _, name in { 'Ball', 'FromLoad', 'Synced' } do
			local leftover = container:FindFirstChild(name)
			if leftover then leftover.Parent = nil end
		end
	end
end

local function run(path)
	reset()
	local owner = { protocol = 3 }
	local fn = luau.load(fs.readFile(path), { environment = environment, injectGlobals = true })
	local finished, succeeded, output = false, false, nil
	task.spawn(function()
		succeeded, output = pcall(fn, owner)
		finished = true
	end)
	local begin = os.clock()
	while not finished and os.clock() - begin < 10 do task.wait(0.01) end
	assert(finished, 'the job hung')
	assert(succeeded, output)
	assert(not output:find('[lunit] ERROR:', 1, true), 'the run itself must not fail:\n' .. output)
	return output, results(output)
end

local function has(output, text)
	assert(output:find(text, 1, true), 'output lacks: ' .. text .. '\n---\n' .. output)
end
local function lacks(output, text)
	assert(not output:find(text, 1, true), 'output must not contain: ' .. text .. '\n---\n' .. output)
end

-- 1. Everything reclaimed, instances destroyed.
do
	local output, byLabel = run(process.args[1])
	for _, label in { 'a_thread', 'b_render', 'c_instance', 'd_clean', 'e_script', 'only', 'sees', 'a_mount_one', 'b_mount_two', 'c_shared', 'd_shared_runs', 'e_scheduler', 'f_teardown' } do
		assert(byLabel[label] and byLabel[label].status == 'passed', label .. ' must pass: ' .. tostring(byLabel[label] and byLabel[label].message))
	end
	-- Threads: the loop is cancelled once the test ends, and named.
	has(output, '[lunit] LEAK Leaky > a_thread: 1 thread(s) still alive, cancelled (at ReplicatedStorage.leaky.test:')
	local ticks = HARNESS.ticks
	task.wait(0.15)
	assert(HARNESS.ticks == ticks, 'a cancelled thread must not run again')
	-- Render steps: unbound and named; one the test unbound itself is not reported.
	has(output, '[lunit] LEAK Leaky > b_render: 1 render step(s) still bound, unbound: "LeakyStep"')
	assert(bound.LeakyStep == nil and bound.CleanStep == nil, 'leftover render steps must be unbound')
	-- Instances: destroyed, except one holding a script (possibly Rojo's).
	has(output, '[lunit] LEAK Leaky > c_instance: 1 instance(s) in Workspace: Part "Ball" (destroyed)')
	assert(workspace:FindFirstChild('Ball') == nil and workspace:FindFirstChild('Baseplate') ~= nil, 'only the new part is destroyed')
	has(output, '[lunit] LEAK Leaky > e_script: 1 instance(s) in ReplicatedStorage: Folder "Synced" (kept: holds scripts)')
	assert(rs:FindFirstChild('Synced') ~= nil, 'a tree holding scripts is never destroyed')
	lacks(output, 'LEAK Leaky > d_clean')
	-- The leak check runs after afterEach (Lunit calls onTestEnd before it):
	-- what afterEach cleans up is no leak, and is not cancelled before it runs.
	lacks(output, 'LEAK Leaky > f_teardown')
	assert(HARNESS.teardownSawLoop == 'suspended', 'afterEach must find its loop still running, got ' .. tostring(HARNESS.teardownSawLoop))
	assert(workspace:FindFirstChild('Fixture') == nil)
	-- Threads shared libraries (modules under node_modules) started are not a
	-- test's leak: no LEAK line names them, in a test or at the module's end.
	lacks(output, 'LEAK Mounts > e_scheduler')
	lacks(output, 'LEAK Mounts > c_shared')
	lacks(output, 'SchedulerHostConfig.default (leaving')
	lacks(output, 'SchedulerHostConfig.default, not this test')
	lacks(output, 'lunitShared, not this test')
	-- They are counted once per job instead, for one line at the end of the run.
	local library = libraryThreads(output)
	assert(library, 'the job must count the library threads:\n' .. output)
	assert(library.threads >= 2 and library.cancelled >= 1, 'counted ' .. library.threads .. ', cancelled ' .. library.cancelled)
	assert(library.names:find('@rbxts-js.Scheduler.forks.SchedulerHostConfig.default', 1, true), library.names)
	assert(library.names:find('@rbxts.lunitShared', 1, true), library.names)
	-- Made while the module loaded: reported against the module.
	-- (Studio names it ReplicatedStorage.moduleLeak.test; this harness's game is a Folder.)
	has(output, 'ReplicatedStorage.moduleLeak.test (module load, BeforeAll or AfterAll): 1 instance(s) in Lighting: Folder "FromLoad" (destroyed)')
	assert(lighting:FindFirstChild('FromLoad') == nil)
	-- A scheduler another module started: reported, left running for the next
	-- mount, and cancelled with the module that only this test module loaded.
	has(output, '[lunit] LEAK Mounts > a_mount_one: 1 thread(s) still alive, left running (started by ')
	has(output, 'reactLike, not this test\'s code; at ')
	lacks(output, 'LEAK Mounts > b_mount_two')
	has(output, 'react.test (module load, BeforeAll or AfterAll): 1 thread(s) started by ')
	has(output, 'reactLike (leaving the require cache) still alive, cancelled (at ')
	-- A loop a shared module started is never cancelled (d_shared_runs passed).
	lacks(output, 'lunitShared (leaving the require cache)')
	has(output, '[lunit] leaks: 5 test(s) and 2 test module(s) left something behind: 2 thread(s), 1 render step(s), 3 instance(s).')
	-- Modules: the helper only test modules loaded is fresh for the next one;
	-- the one Lunit loaded first stays shared.
	assert(HARNESS.cacheLoads == 2, 'a finished module\'s helpers must be reloaded, got ' .. HARNESS.cacheLoads)
	assert(HARNESS.maxItems == 1, 'a module must not see the module state the previous one left')
	assert(HARNESS.sharedLoads == 1, 'a module Lunit itself loaded stays shared, got ' .. HARNESS.sharedLoads)
	-- Memory, every 2 tests.
	has(output, '[lunit] memory after 2 test(s), in ')
	has(output, ': total n/a, Lua heap ')
	has(output, '[lunit] memory after 6 test(s)')
	print('reclaim (destroy) checks passed')
end

-- 2. Instances only reported; a leaking test fails.
do
	local output, byLabel = run(process.args[2])
	has(output, '[lunit] LEAK Leaky > c_instance: 1 instance(s) in Workspace: Part "Ball"')
	lacks(output, '(destroyed)')
	assert(workspace:FindFirstChild('Ball') ~= nil, 'report-only must leave the part')
	local leaked = byLabel.a_thread
	assert(leaked.status == 'failed' and leaked.message:find('left something behind (lunit.studio.reclaim.failOnLeak): 1 thread(s) still alive', 1, true), tostring(leaked.message))
	assert(byLabel.d_clean.status == 'passed', 'a clean test still passes')
	-- A thread another module started is not the test's leak to fix.
	assert(byLabel.a_mount_one.status == 'passed' and byLabel.c_shared.status == 'passed',
		'failOnLeak must not fail a test for a thread a library started: ' .. tostring(byLabel.a_mount_one.message))
	assert(byLabel.b_mount_two.status == 'passed', tostring(byLabel.b_mount_two.message))
	assert(byLabel.f_teardown.status == 'passed', 'cleaned up in afterEach is no leak: ' .. tostring(byLabel.f_teardown.message))
	assert(byLabel.e_scheduler.status == 'passed', tostring(byLabel.e_scheduler.message))
	lacks(output, '[lunit] memory')
	print('reclaim (report, failOnLeak) checks passed')
end

-- 3. Off: nothing reclaimed or reported, as before.
do
	local output, byLabel = run(process.args[3])
	lacks(output, 'LEAK')
	lacks(output, 'LIBRARY_THREADS')
	lacks(output, '[lunit] leaks:')
	lacks(output, '[lunit] memory')
	assert(byLabel.a_thread.status == 'passed')
	assert(bound.LeakyStep ~= nil, 'with reclaim off, render steps are not touched')
	assert(workspace:FindFirstChild('Ball') ~= nil, 'with reclaim off, instances are not touched')
	assert(HARNESS.cacheLoads == 1 and HARNESS.maxItems == 2, 'with reclaim off, modules stay cached for the whole run')
	assert(byLabel.b_mount_two.status == 'passed')
	print('reclaim off checks passed')
end

-- 4. Threads only reported: nothing cancelled; modules and instances are
-- still reclaimed.
do
	local output, byLabel = run(process.args[4])
	for _, label in { 'a_thread', 'a_mount_one', 'b_mount_two', 'd_shared_runs' } do
		assert(byLabel[label].status == 'passed', label .. ': ' .. tostring(byLabel[label].message))
	end
	has(output, '[lunit] LEAK Leaky > a_thread: 1 thread(s) still alive, left running (lunit.studio.reclaim.threads is report; at ReplicatedStorage.leaky.test:')
	lacks(output, 'cancelled')
	has(output, 'Part "Ball" (destroyed)')
	assert(HARNESS.cacheLoads == 2, 'module reclaim still runs with threads on report')
	print('reclaim (threads report) checks passed')
end
-- 5. Lunit's runOnce out of reach (another Lunit layout): each test's check
-- waits for the next test's start, or the class's end; still after afterEach.
do
	lunitLib.Name = 'internal'
	local output, byLabel = run(process.args[1])
	lunitLib.Name = 'lib'
	assert(byLabel.f_teardown.status == 'passed' and byLabel.b_mount_two.status == 'passed')
	lacks(output, 'LEAK Leaky > f_teardown')
	assert(HARNESS.teardownSawLoop == 'suspended', 'afterEach must find its loop still running, got ' .. tostring(HARNESS.teardownSawLoop))
	has(output, '[lunit] LEAK Leaky > a_thread: 1 thread(s) still alive, cancelled (at ReplicatedStorage.leaky.test:')
	has(output, '[lunit] LEAK Leaky > c_instance: 1 instance(s) in Workspace: Part "Ball" (destroyed)')
	lacks(output, 'LEAK Mounts > e_scheduler')
	print('reclaim (runOnce fallback) checks passed')
end
print('Live-sync reclaim checks passed')
process.exit(0)
