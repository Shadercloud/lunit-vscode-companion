/**
 * The companion Roblox Studio plugin for the live-sync fast path (see
 * liveSyncBridge.ts, liveSyncScriptTemplate.ts). Installed once via the
 * "Lunit: Install Roblox Studio Plugin" command, which copies this file into
 * Studio's Plugins folder -- from then on it loads automatically whenever
 * Studio opens and polls a local HTTP server the extension starts.
 *
 * Deliberately a *plugin*, not a normal Script: Roblox only runs ordinary
 * Scripts while a place is actually simulating (Play/Run), but plugins run
 * continuously the whole time Studio is open, in Edit mode too -- which is
 * exactly what makes running tests without ever pressing Play possible.
 *
 * Protocol (loopback-only, see liveSyncBridge.ts). {baseUrl} is
 * http://localhost:<port>: Studio 0.751 and newer refuses literal loopback
 * IPs (127.0.0.1, [::1]), so the bridge listens on both and Studio resolves:
 *   POST {baseUrl}/register           <- what this window holds (studioRouting.ts StudioIdentity)
 *        Before the first poll, and whenever that changes. VS Code assigns
 *        each job to one window by session; only that window is handed it.
 *   GET  {baseUrl}/poll?session=      -> { jobId, code, stamp?, stampTimeoutSeconds? } | { jobId: null, register? }
 *        With `stamp`, the job only runs once the place's synced
 *        lunit-build-stamp StringValue holds exactly that text: the build
 *        VS Code just compiled. If it does not arrive in time (Rojo
 *        disconnected, or syncing slowly) nothing is run and the job reports
 *        the place stale (a "@@LUNIT_STALE@@" line).
 *   POST {baseUrl}/heartbeat?jobId=   <- { jobId, phase, test?, testSeconds?, lines: string[] }
 *                                     -> { active: boolean }
 *        About once a second while a job runs, and right before each test
 *        starts (the job calls owner.announce), so VS Code reads a silence
 *        during a test that blocks Studio as busy, not dead. `lines` are the
 *        job's new output lines, so a released run keeps its results.
 *        active false: VS Code released the job, so cancel it and clean up.
 *   POST {baseUrl}/result             <- { jobId: string, output: string }
 *   POST {baseUrl}/unregister         best effort, as the plugin unloads (Studio closing).
 * Every request carries the selected window's instanceId and this plugin's session id.
 *
 * `code` is `loadstring`'d and called directly; its return value (a plain
 * string -- see liveSyncScriptTemplate.ts) becomes `output`. Trust model:
 * this executes whatever the local server on the configured port sends it,
 * unauthenticated, same as Rojo's own `rojo serve` -- a deliberate, common
 * localhost-only trust boundary, not an oversight.
 *
 */
import { buildStudioPickerScript } from './studioPickerTemplate';
import { BUILD_STAMP_NAME } from './studioRouting';
import { STALE_MARKER } from './resultProtocol';
const TOOLBAR_ICON = 'rbxassetid://14098599607';
/**
 * Bump whenever an installed plugin must be replaced: on activation the
 * extension rewrites a plugin file whose stamp is older (see
 * studioRunner.ts, updateOutdatedStudioPlugin). Plugins from before 0.12.5
 * carry no stamp and count as revision 0.
 *   1: 0.12.5, connects to localhost (Studio 0.751 refuses 127.0.0.1).
 */
export const STUDIO_PLUGIN_REVISION = 1;
/** The header line that carries the revision; parsed back by studioRunner.ts. */
export const STUDIO_PLUGIN_REVISION_PREFIX = '-- lunit-plugin-revision: ';
/**
 * `debug` (the `lunit.studio.debug` setting, baked in at install) shows the
 * bridge's status lines in Studio's Output: discovery, connecting, selecting.
 * Off, the bridge stays silent unless something goes wrong.
 */
export function buildStudioPluginScript(port: number, debug = false): string {
	return `--!strict
${STUDIO_PLUGIN_REVISION_PREFIX}${STUDIO_PLUGIN_REVISION}
-- Lunit Studio Bridge -- installed by the "Lunit: Install Roblox Studio
-- Plugin" VS Code command. Safe to reinstall/overwrite at any time; re-run
-- that command after updating the extension to pick up changes here.

local HttpService = game:GetService("HttpService")

local BASE_PORT = ${port}
local DEBUG = ${debug ? 'true' : 'false'}

local function debugPrint(message: string)
	if DEBUG then print(message) end
end
local POLL_INTERVAL_SECONDS = 1.5

local toolbar = plugin:CreateToolbar("Lunit")
local running = false

local alive = true
local activeOwner = nil
local activeThread = nil
local selected = nil
local busy = false
local connectionWarning = false
local selectButton = toolbar:CreateButton("LunitOpenConnection", "Open Lunit bridge connection settings", "${TOOLBAR_ICON}", "Lunit")
selectButton.ClickableWhenViewportHidden = true
${buildStudioPickerScript()}

debugPrint("[lunit] Connecting automatically. Click Lunit to manage the bridge connection.")

-- One id per loaded plugin. VS Code uses it to tell a restarted Studio (or a
-- reloaded plugin) from the session that took a job, and releases that job.
local guidOk, guid = pcall(function() return HttpService:GenerateGUID(false) end)
local SESSION_ID = guidOk and tostring(guid) or tostring(os.clock())
local HEARTBEAT_SECONDS = 1
-- A job whose VS Code window has been unreachable this long is abandoned.
local UNREACHABLE_ABANDON_SECONDS = 10
-- How long to keep retrying a result VS Code could not take, before polling again.
local RESULT_RETRY_SECONDS = 30
local activeJobThread = nil

-- What this window holds, registered with the selected VS Code window so a
-- job goes to the window that has its tests (see studioRouting.ts). The
-- place is scanned at start and again, at most every RESCAN_SECONDS, after a
-- ModuleScript or a build stamp is added or removed (Rojo syncing). Uses the
-- same rules as the job's own test discovery.
local STAMP_NAME = "${BUILD_STAMP_NAME}"
local STALE_MARKER = "${STALE_MARKER}"
local RESCAN_SECONDS = 2
local MAX_REPORTED_MODULES = 5000
local placeScan = { generation = 0, at = -math.huge, dirty = true, modules = {}, count = 0, roots = {}, hasLunit = false, stampValues = {} }
local scanConnections = {}
local function isProjectInstance(instance)
	local ancestor = instance
	while ancestor and ancestor ~= game do
		if ancestor:IsA("Plugin") or (ancestor.Parent == game and ancestor.Name == "PluginDebugService") then return false end
		ancestor = ancestor.Parent
	end
	return true
end
local function scanPlace()
	placeScan.at = os.clock()
	placeScan.dirty = false
	local ok, descendants = pcall(function() return game:GetDescendants() end)
	if not ok or type(descendants) ~= "table" then return end
	local modules, roots, rootSet, count, stamps = {}, {}, {}, 0, {}
	local runtimes, frameworks = 0, 0
	for _, instance in descendants do
		pcall(function()
			if instance:IsA("ModuleScript") then
				local name = instance.Name
				if name == "RuntimeLib" then runtimes += 1 end
				if (name:match("%.test$") or name:match("%.spec$")) and (instance.Parent == nil or instance.Parent.Name ~= "forks")
					and isProjectInstance(instance) then
					count += 1
					if #modules < MAX_REPORTED_MODULES then table.insert(modules, name) end
					local parts = string.split(instance.Parent and instance.Parent:GetFullName() or "", ".")
					local root = table.concat(parts, ".", 1, math.min(#parts, 2))
					if root ~= "" and not rootSet[root] then rootSet[root] = true table.insert(roots, root) end
				end
			elseif instance.Name == STAMP_NAME and instance:IsA("StringValue") and isProjectInstance(instance) then
				table.insert(stamps, instance)
			end
			if instance.Name == "lunit" and instance.Parent and instance.Parent.Name == "@rbxts" then frameworks += 1 end
		end)
	end
	placeScan.modules, placeScan.count, placeScan.roots, placeScan.stampValues = modules, count, roots, stamps
	placeScan.hasLunit = runtimes >= 1 and frameworks >= 1
	placeScan.generation += 1
end
local function markDirty(instance)
	if instance.Name == STAMP_NAME or instance:IsA("ModuleScript") then placeScan.dirty = true end
end
pcall(function()
	table.insert(scanConnections, game.DescendantAdded:Connect(markDirty))
	table.insert(scanConnections, game.DescendantRemoving:Connect(markDirty))
end)
local function refreshScan(minSeconds)
	if placeScan.dirty and os.clock() - placeScan.at >= minSeconds then scanPlace() end
end
-- The synced build stamps' current text (read live: Rojo updates Value in place).
local function currentStamps()
	local values = {}
	for _, stamp in placeScan.stampValues do
		local ok, value = pcall(function() return stamp.Parent ~= nil and stamp.Value or nil end)
		if ok and type(value) == "string" then table.insert(values, value) end
	end
	return values
end
local function dataModelKind()
	local ok, kind = pcall(function()
		local runService = game:GetService("RunService")
		if runService:IsEdit() then return "edit" end
		if runService:IsServer() then return "server" end
		if runService:IsClient() then return "client" end
		return "unknown"
	end)
	return (ok and type(kind) == "string") and kind or "unknown"
end
local function placeInfo()
	local ok, placeId, gameId, name = pcall(function() return game.PlaceId, game.GameId, game.Name end)
	if not ok then return 0, 0, "" end
	return tonumber(placeId) or 0, tonumber(gameId) or 0, tostring(name or "")
end
local function currentIdentity()
	refreshScan(RESCAN_SECONDS)
	local placeId, gameId, placeName = placeInfo()
	return {
		session = SESSION_ID, placeId = placeId, placeName = placeName, gameId = gameId, dataModel = dataModelKind(),
		testModules = placeScan.modules, testModuleCount = placeScan.count, testRoots = placeScan.roots,
		hasLunit = placeScan.hasLunit, stamps = currentStamps(),
	}
end
local function identitySignature(identity)
	return table.concat({ tostring(identity.placeId), identity.placeName, identity.dataModel, tostring(placeScan.generation),
		table.concat(identity.stamps, "|") }, ";")
end
-- Registers this window with the selected VS Code window when what it holds
-- changed since the last registration there (or VS Code asked for it).
local function register(target, query: string)
	local identity = currentIdentity()
	local signature = identitySignature(identity)
	if target.registered == signature then return end
	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = target.baseUrl .. "/register" .. query,
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json" },
			Body = HttpService:JSONEncode(identity),
		})
	end)
	-- 404: a VS Code extension older than 0.11.0, which keeps no registry.
	if ok and (response.Success or response.StatusCode == 404) then target.registered = signature end
end
local function stampMatches(expected: string): (boolean, { string })
	local values = currentStamps()
	local wanted = string.gsub(expected, "^%s*(.-)%s*$", "%1")
	for _, value in values do
		if string.gsub(value, "^%s*(.-)%s*$", "%1") == wanted then return true, values end
	end
	return false, values
end
local function buildOf(stampText: string): string
	local ok, decoded = pcall(function() return HttpService:JSONDecode(stampText) end)
	if ok and type(decoded) == "table" and type(decoded.build) == "string" then return decoded.build end
	return stampText
end
-- Waits for the place to show the build the job was compiled from. Returns
-- nil once it does, or the stale report when it never arrives.
local function waitForStamp(expected: string, timeout: number): string?
	local deadline = os.clock() + timeout
	while alive do
		refreshScan(0.5)
		local matched, values = stampMatches(expected)
		if matched then return nil end
		if os.clock() >= deadline then
			local _, _, placeName = placeInfo()
			local have = {}
			for _, value in values do table.insert(have, buildOf(value)) end
			return STALE_MARKER .. 'Studio "' .. placeName .. '" has not synced the latest build (Rojo disconnected?): after '
				.. tostring(timeout) .. " s it still shows " .. (#have > 0 and ("build " .. table.concat(have, ", ")) or "no Lunit build stamp")
				.. ", not build " .. buildOf(expected) .. ". Nothing was run. Reconnect Rojo in that Studio window (or restart rojo serve), then run again."
		end
		task.wait(0.1)
	end
	return nil
end

-- Heartbeats run while a job does. Each one tells the selected window the
-- job is alive, which test (if any) is running and for how long, and carries
-- the job's new output lines, so a run VS Code has to release keeps the
-- results already in. The answer says whether the window still wants the job:
-- "no" means it was stopped, timed out or released there (or the window
-- reloaded). One request at a time; a line is only counted as sent once the
-- window acknowledged it.
local ANNOUNCE_MIN_SECONDS = 0.1
local LIVE_BATCH_SECONDS = 0.25
local LIVE_BATCH_LINES = 50
local function newHeartbeat(owner, target, query: string, jobId: string)
	-- failingSince: when requests started failing (nil while they get through).
	-- A blocked main thread delays heartbeats but never fails them, so only
	-- real failures (VS Code gone) count towards abandoning the job.
	local state = { inFlight = false, lastSent = 0, failingSince = nil, released = false, sentLines = 0 }
	local function failed()
		state.failingSince = state.failingSince or os.clock()
	end
	function state.send()
		if state.inFlight or state.released then return end
		state.inFlight = true
		state.lastSent = os.clock()
		local output = owner.output
		local upTo = type(output) == "table" and #output or 0
		local lines = {}
		for index = state.sentLines + 1, upTo do table.insert(lines, output[index]) end
		local test = owner.currentTest
		local started = owner.currentTestStarted
		local ok, response = pcall(function()
			return HttpService:RequestAsync({
				Url = target.baseUrl .. "/heartbeat" .. query .. "&jobId=" .. HttpService:UrlEncode(jobId),
				Method = "POST",
				Headers = { ["Content-Type"] = "application/json" },
				Body = HttpService:JSONEncode({
					jobId = jobId,
					phase = owner.phase,
					test = test,
					testSeconds = (test ~= nil and type(started) == "number") and (os.clock() - started) or nil,
					lines = lines,
				}),
			})
		end)
		state.inFlight = false
		if not ok then failed() return end
		if response.StatusCode == 409 then state.released = true return end
		if not response.Success then failed() return end
		state.failingSince = nil
		state.sentLines = upTo
		local decodeOk, body = pcall(function() return HttpService:JSONDecode(response.Body) end)
		if decodeOk and type(body) == "table" and body.active == false then state.released = true end
	end
	return state
end

-- Runs the job on its own thread so this one can keep heartbeating. When VS
-- Code no longer wants the job, it is cancelled and cleaned up here, so a job
-- that never returns can never wedge the bridge. Returns nil when abandoned.
local function runJob(code: string, target, query: string, jobId: string, stamp: string?, stampTimeout: number?): string?
	local fn, compileErr = loadstring(code)
	if not fn then
		return "[lunit] ERROR: failed to compile job: " .. tostring(compileErr)
	end
	local owner = { protocol = 3 }
	local heartbeat = newHeartbeat(owner, target, query, jobId)
	-- The job calls this as each test starts. It sends a heartbeat naming the
	-- test right away, from its own thread: the request is on its way before a
	-- test that blocks Studio's main thread begins, so VS Code knows the
	-- silence that follows is that test, not a dead Studio.
	owner.announce = function()
		if not heartbeat.inFlight and os.clock() - heartbeat.lastSent >= ANNOUNCE_MIN_SECONDS then
			task.spawn(heartbeat.send)
		end
	end
	activeOwner = owner
	local finished, ok, result = false, false, nil
	local jobThread = coroutine.create(function()
		if type(stamp) == "string" then
			-- Reported as "syncing" in heartbeats until the build arrives.
			owner.phase = "syncing"
			local stale = waitForStamp(stamp, type(stampTimeout) == "number" and stampTimeout or 15)
			if stale ~= nil then
				ok, result, finished = true, stale, true
				return
			end
			owner.phase = nil
		end
		ok, result = pcall(fn, owner)
		finished = true
	end)
	activeJobThread = jobThread
	task.spawn(jobThread)
	local abandoned = false
	while not finished and alive do
		task.wait(0.1)
		-- Heartbeat once a second; sooner when output is waiting, so results
		-- reach VS Code in batches (every 250 ms, or every 50 lines).
		local pending = (type(owner.output) == "table" and #owner.output or 0) - heartbeat.sentLines
		local sinceSent = os.clock() - heartbeat.lastSent
		if not finished and (sinceSent >= HEARTBEAT_SECONDS or pending >= LIVE_BATCH_LINES
			or (pending > 0 and sinceSent >= LIVE_BATCH_SECONDS)) then
			heartbeat.send()
		end
		if not finished and (heartbeat.released or (heartbeat.failingSince ~= nil and os.clock() - heartbeat.failingSince >= UNREACHABLE_ABANDON_SECONDS)) then
			abandoned = true
			break
		end
	end
	if not finished then
		pcall(task.cancel, jobThread)
		if abandoned then warn("[lunit] VS Code stopped or released the running test job; it was cancelled and cleaned up.") end
	end
	activeJobThread = nil
	if owner.cleanup then pcall(owner.cleanup) end
	activeOwner = nil
	if not finished then return nil end
	if not ok then
		return "[lunit] ERROR: job errored: " .. tostring(result)
	end
	return tostring(result)
end

local function poll()
	local target = selected
	if not target then return end
	local query = "?instanceId=" .. HttpService:UrlEncode(target.instanceId) .. "&session=" .. HttpService:UrlEncode(SESSION_ID)
	register(target, query)
	local requestOk, response = pcall(function()
		return HttpService:RequestAsync({
			Url = target.baseUrl .. "/poll" .. query,
			Method = "GET",
		})
	end)
	if not requestOk or not response.Success then
		if not connectionWarning then
			warn("[lunit] Cannot reach selected VS Code window: " .. target.label .. ". " .. tostring(requestOk and response.StatusCode or response))
			connectionWarning = true
			updateConnectionStatus("Cannot reach selected workspace. Reopen it or select another workspace.")
		end
		if requestOk and response.StatusCode == 409 then
			selected = nil
			running = false
			updateConnectionStatus("Selected window closed or reloaded. Click Refresh and connect again.")
			warn("[lunit] The selected window has closed or reloaded. Click Lunit to select it again.")
		end
		return
	end
	connectionWarning = false
	updateConnectionStatus("Connected: " .. target.label)

	local decodeOk, body = pcall(function()
		return HttpService:JSONDecode(response.Body)
	end)
	if decodeOk and type(body) == "table" and body.register == true then target.registered = nil end
	if not decodeOk or not body or not body.jobId then
		return
	end

	local output = runJob(body.code, target, query, body.jobId, body.stamp, body.stampTimeoutSeconds)
	if output == nil then return end

	-- Retry a transient HTTP failure for a while, but never for ever: VS Code
	-- releases the run on its own side (timeout, Stop, heartbeat loss), so a
	-- result nobody takes must not stop this bridge from polling again.
	local retryUntil = os.clock() + RESULT_RETRY_SECONDS
	while alive and os.clock() < retryUntil do
		local sent, response = pcall(function()
			return HttpService:RequestAsync({
				Url = target.baseUrl .. "/result" .. query,
				Method = "POST",
				Headers = { ["Content-Type"] = "application/json" },
				Body = HttpService:JSONEncode({ jobId = body.jobId, output = output }),
			})
		end)
		if sent and (response.Success or response.StatusCode == 409) then break end
		task.wait(POLL_INTERVAL_SECONDS)
	end
end

plugin.Unloading:Connect(function()
	alive = false
	for _, connection in scanConnections do pcall(function() connection:Disconnect() end) end
	-- Best effort: tell the selected window this one is going, so a job it
	-- holds is released now rather than when its heartbeat is missed.
	local target = selected
	if target then
		task.spawn(pcall, function()
			HttpService:RequestAsync({
				Url = target.baseUrl .. "/unregister?instanceId=" .. HttpService:UrlEncode(target.instanceId) .. "&session=" .. HttpService:UrlEncode(SESSION_ID),
				Method = "POST",
			})
		end)
	end
	cancelDiscovery()
	destroyPanels()
	if activeThread then pcall(task.cancel, activeThread) end
	if activeJobThread then pcall(task.cancel, activeJobThread) end
	if activeOwner and activeOwner.cleanup then pcall(activeOwner.cleanup) end
	activeOwner = nil
end)

activeThread = task.defer(function()
	while alive do
		if running and selected then
			busy = true
			local ok, failure = pcall(poll)
			busy = false
			if not ok then warn("[lunit] Bridge error: " .. tostring(failure)) end
		end
		task.wait(POLL_INTERVAL_SECONDS)
	end
end)
`;
}
