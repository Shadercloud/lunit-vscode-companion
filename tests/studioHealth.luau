-- The Studio health check of a live-sync job: a 0.1 s tween must finish and a
-- layout pass must update a property, or the job runs nothing and says
-- "Studio's tweens have stalled; restart Studio and rerun".
--   args[1]: the check on its own (returns lunitStudioHealth), 0.3 s wait
--   args[2]: a job with healthCheck "failures" (a single-job run)
--   args[3]: a job with healthCheck "always" and reclaim on (a chunk)
--   args[4]: a job without the check (lunit.studio.healthCheck off)
local fs = require('@lune/fs')
local luau = require('@lune/luau')
local roblox = require('@lune/roblox')
local task = require('@lune/task')
local process = require('@lune/process')

local function has(output, text)
	assert(output:find(text, 1, true), 'output lacks: ' .. text .. '\n---\n' .. output)
end
local function lacks(output, text)
	assert(not output:find(text, 1, true), 'output must not contain: ' .. text .. '\n---\n' .. output)
end

-- 1. The check itself, against a stand-in engine.
-- options: tween and layout are "ok", "stalled" or "none"; render = false
-- stops render frames while Heartbeat goes on (a hidden window).
local function engine(options)
	local heartbeat, render, layouts = {}, {}, {}
	local shown = false
	local function signal(listeners)
		return { Connect = function(_, fn)
			listeners[fn] = true
			return { Disconnect = function() listeners[fn] = nil end }
		end }
	end
	local pump = task.spawn(function()
		while true do
			task.wait(0.01)
			for fn in heartbeat do fn() end
			if options.render ~= false then
				for fn in render do fn() end
			end
			if shown and options.layout == 'ok' then
				for _, layout in layouts do layout.AbsoluteContentSize = { X = 40, Y = 40 } end
			end
		end
	end)
	local services = {
		RunService = {
			Heartbeat = signal(heartbeat), RenderStepped = signal(render),
			IsEdit = function() return true end, IsRunning = function() return false end,
		},
		TweenService = options.tween ~= 'none' and { Create = function(_, target, info, goals)
			return {
				Play = function()
					if options.tween == 'ok' then
						task.delay(info.Time, function() target.Value = goals.Value end)
					end
				end,
				Cancel = function() end, Destroy = function() end,
			}
		end } or nil,
		CoreGui = options.layout ~= 'none' and {} or nil,
	}
	local coreGui = services.CoreGui
	local Instance = { new = function(class)
		local instance = { ClassName = class, Destroy = function() end }
		if class == 'NumberValue' then instance.Value = 0 end
		if class == 'UIListLayout' then
			instance.AbsoluteContentSize = { X = 0, Y = 0 }
			table.insert(layouts, instance)
		end
		if class == 'ScreenGui' then
			return setmetatable(instance, { __newindex = function(self, key, value)
				if key == 'Parent' and value == coreGui then shown = true end
				rawset(self, key, value)
			end })
		end
		return instance
	end }
	local environment = {
		Instance = Instance, task = task,
		TweenInfo = { new = function(time) return { Time = time } end },
		UDim2 = { fromOffset = function(x, y) return { x, y } end },
	}
	local check = luau.load(fs.readFile(process.args[1]), { environment = environment, injectGlobals = true })()
	local began = os.clock()
	local health = check(function(name)
		local service = services[name]
		if service == nil then error(name .. ' is not a valid Service name') end
		return service
	end)
	task.cancel(pump)
	return health, os.clock() - began
end

do
	local health, took = engine({ tween = 'ok', layout = 'ok' })
	assert(health.status == 'ok', 'a working Studio passes: ' .. tostring(health.detail))
	has(health.detail, 'a 0.1 s tween finished in ')
	has(health.detail, 'a layout pass ran within ')
	has(health.detail, 'RunService: edit, not running')
	assert(took < 0.29, 'a working Studio is not kept waiting: ' .. took)

	health, took = engine({ tween = 'stalled', layout = 'ok' })
	assert(health.status == 'stalled')
	assert(health.message == "Studio's tweens have stalled; restart Studio and rerun", health.message)
	has(health.detail, 'a 0.1 s tween had not finished after ')
	has(health.detail, '(its value reached 0 of 1)')
	has(health.detail, 'Heartbeat frame(s)')
	assert(took >= 0.3 and took < 1, 'the check waits its limit, no longer: ' .. took)

	health = engine({ tween = 'ok', layout = 'stalled' })
	assert(health.status == 'stalled')
	assert(health.message == "Studio's layout pass has stalled; restart Studio and rerun", health.message)
	has(health.detail, 'no layout pass ran in ')

	-- Frames but no render frame: more likely a hidden window; the message says so.
	health = engine({ tween = 'stalled', layout = 'stalled', render = false })
	assert(health.status == 'stalled')
	has(health.message, "Studio's tweens have stalled; restart Studio and rerun (Studio ran ")
	has(health.message, 'frame(s) without rendering one: first check that its window is not minimized')
	has(health.detail, ', 0 render frame(s)')

	-- No CoreGui to show a ScreenGui in: only the tween is judged.
	health = engine({ tween = 'ok', layout = 'none' })
	assert(health.status == 'ok', tostring(health.detail))
	has(health.detail, 'layout not checked')

	-- No TweenService (Lune, an unknown host): no verdict, never a failure.
	health = engine({ tween = 'none', layout = 'ok' })
	assert(health.status == 'unavailable', health.status)
	print('Studio health check: stand-in engine checks passed')
end

-- 2. The check inside the job.
local game = roblox.Instance.new('Folder')
game.Name = 'game'
local function node(class, name, parent, source)
	local inst = roblox.Instance.new(class)
	inst.Name = name
	inst.Parent = parent
	if source then inst.Source = source end
	return inst
end
local rs = node('Folder', 'ReplicatedStorage', game)
node('ModuleScript', 'RuntimeLib', rs, [[
local TS = {}
function TS.import(context, module, ...)
	for i = 1, select('#', ...) do module = module:FindFirstChild((select(i, ...))) end
	return require(module)
end
return TS
]])
node('ModuleScript', 'lunit', node('Folder', '@rbxts', node('Folder', 'node_modules', rs)), [[
return { TestRunner = { fromClasses = function(self, classes)
	return { run = function(self, options)
		local cls, failed, names = classes[1], 0, {}
		for key, method in cls["lunit:method:test"] do table.insert(names, method.name or key) end
		table.sort(names)
		for _, name in names do
			options.reporter:onTestStart(name)
			local ok, err = pcall(cls[name])
			if not ok then failed += 1 end
			options.reporter:onTestEnd(name, { passed = ok, label = name, elapsedTimeMs = 0, errorMessage = (not ok) and tostring(err) or nil })
		end
		return { expect = function() return { numTestsFailed = failed } end }
	end }
end } }
]])
node('ModuleScript', 'pop.test', rs, [[
local Pop = setmetatable({}, { __tostring = function() return "Pop" end })
local function test(name) return { name = name, options = { isTest = true } } end
Pop["lunit:method:test"] = { a_passes = test("a_passes"), b_pops = test("b_pops") }
function Pop.a_passes() HARNESS.ran += 1 end
function Pop.b_pops()
	HARNESS.ran += 1
	if HARNESS.fail then error("the pop tween never finished") end
end
return Pop
]])

local HARNESS = { ran = 0, fail = false }
local environment = {
	game = game, Instance = roblox.Instance, task = task, print = function() end, warn = function() end,
	HARNESS = HARNESS, TweenInfo = { new = function(time) return { Time = time } end },
}
environment.loadstring = function(source, name)
	local ok, result = pcall(luau.load, source, { debugName = name, environment = environment, injectGlobals = true })
	return ok and result or nil, not ok and result or nil
end

-- A Studio whose tweens work for the first `healthyChecks` checks, then stall.
local function run(path, healthyChecks, fail)
	HARNESS.ran, HARNESS.fail = 0, fail == true
	local created = 0
	local services = {
		RunService = {
			Heartbeat = { Connect = function() return { Disconnect = function() end } end },
			IsEdit = function() return true end, IsRunning = function() return false end,
		},
		TweenService = { Create = function(_, target, info, goals)
			created += 1
			local works = created <= healthyChecks
			return {
				Play = function()
					if works then task.delay(info.Time, function() target.Value = goals.Value end) end
				end,
				Cancel = function() end, Destroy = function() end,
			}
		end },
	}
	local owner = { protocol = 3, getService = function(name)
		return services[name] or error(name .. ' is not a valid Service name')
	end }
	local fn = luau.load(fs.readFile(path), { environment = environment, injectGlobals = true })
	local finished, succeeded, output = false, false, nil
	task.spawn(function()
		succeeded, output = pcall(fn, owner)
		finished = true
	end)
	local began = os.clock()
	while not finished and os.clock() - began < 15 do task.wait(0.01) end
	assert(finished, 'the job hung')
	assert(succeeded, output)
	return output, owner, created
end

do
	-- Stalled before the tests: a clear message, and no test runs.
	local output, owner = run(process.args[2], 0)
	has(output, "[lunit] ERROR: Studio's tweens have stalled; restart Studio and rerun. Health check before the tests: a 0.1 s tween had not finished after ")
	has(output, '@@LUNIT_HEALTH@@before\tstalled\t')
	lacks(output, '@@LUNIT_RESULT@@')
	lacks(output, '@@LUNIT_START@@')
	assert(HARNESS.ran == 0, 'no test may run in a stalled Studio, ran ' .. HARNESS.ran)
	assert(owner.root == nil and owner.cleanup == nil, 'the job leaves nothing behind')

	-- Healthy, all passing: one quick check before, none after, nothing said.
	local created
	output, owner, created = run(process.args[2], math.huge)
	has(output, '@@LUNIT_HEALTH@@before\tok\t')
	lacks(output, '@@LUNIT_HEALTH@@after')
	lacks(output, 'Studio health')
	lacks(output, '[lunit] ERROR:')
	assert(HARNESS.ran == 2 and created == 1)

	-- A failing test: checked again after. Still healthy: the failure is the test's.
	output, owner, created = run(process.args[2], math.huge, true)
	has(output, '@@LUNIT_HEALTH@@after\tok\t')
	lacks(output, 'have stalled')
	assert(created == 2)

	-- A failing test, and Studio stalled by then: the job says so.
	output = run(process.args[2], 1, true)
	has(output, '@@LUNIT_HEALTH@@before\tok\t')
	has(output, '@@LUNIT_HEALTH@@after\tstalled\t')
	has(output, "[lunit] ERROR: Studio's tweens have stalled; restart Studio and rerun. Health check after the tests: ")
	has(output, '@@LUNIT_RESULT@@')
	assert(HARNESS.ran == 2, 'the tests ran before the stall was found')
	print('Studio health check: single-job checks passed')
end

do
	-- A chunk: checked before and after whatever happened, and both are shown,
	-- with what the job reclaimed.
	local output, _, created = run(process.args[3], math.huge)
	has(output, '[lunit] Studio health before the tests: ok (a 0.1 s tween finished in ')
	has(output, '[lunit] Studio health after the tests: ok (')
	has(output, '[lunit] reclaimed in this job: 0 thread(s) cancelled at a test\'s end and 0 at a test module\'s end (0 of those started by shared libraries), 0 left running; 0 render step(s) unbound; 0 leftover instance(s); 1 module(s) dropped from the require cache.')
	assert(created == 2 and HARNESS.ran == 2)
	-- Stalled during the chunk, with every test passing: still found.
	output = run(process.args[3], 1)
	has(output, '@@LUNIT_HEALTH@@after\tstalled\t')
	print('Studio health check: chunk checks passed')
end

do
	-- lunit.studio.healthCheck off: the job never checks.
	local output, _, created = run(process.args[4], 0, true)
	lacks(output, 'LUNIT_HEALTH')
	lacks(output, 'stalled')
	assert(created == 0 and HARNESS.ran == 2)
	print('Studio health check: off checks passed')
end
print('Studio health checks passed')
process.exit(0)
