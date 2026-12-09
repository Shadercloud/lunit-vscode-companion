/**
 * The Studio health check a live-sync job runs before its tests, and again
 * after them (liveSyncScriptTemplate.ts): a 0.1 s TweenService tween must
 * finish, and one layout pass must update a property. A long Studio session
 * can stop doing both while still running frames; every tween- or
 * layout-driven test then fails, and the failures look like real bugs.
 *
 * `lunitStudioHealth(getService)` returns
 * `{ status = "ok" | "stalled" | "unavailable", message?, detail }`.
 * "unavailable" (no TweenService, as under Lune) is never a failure. It takes
 * the service lookup as an argument, and uses only `Instance`, `TweenInfo`,
 * `UDim2`, `task` and `os.clock` besides, so it can be checked outside Studio
 * (tests/studioHealth.luau).
 */
export function buildLuauStudioHealthHelpers(waitSeconds = 2): string {
	return `-- A 0.1 s tween and a layout pass get this long before they count as stalled.
local LUNIT_HEALTH_WAIT_SECONDS = ${waitSeconds}
local function lunitStudioHealth(getService)
	local function service(name)
		local ok, value = pcall(getService, name)
		if ok and value ~= nil then return value end
		return nil
	end
	local TweenService, RunService = service("TweenService"), service("RunService")
	if TweenService == nil or RunService == nil then
		return { status = "unavailable", detail = "TweenService or RunService is not available here" }
	end
	local connections = {}
	local heartbeats, renders, renderCounted = 0, 0, false
	pcall(function()
		table.insert(connections, RunService.Heartbeat:Connect(function() heartbeats += 1 end))
	end)
	renderCounted = pcall(function()
		table.insert(connections, RunService.RenderStepped:Connect(function() renders += 1 end))
	end)
	local made, tween, target = pcall(function()
		local value = Instance.new("NumberValue")
		local created = TweenService:Create(value, TweenInfo.new(0.1), { Value = 1 })
		created:Play()
		return created, value
	end)
	if not made then
		for _, connection in connections do pcall(function() connection:Disconnect() end) end
		return { status = "unavailable", detail = "could not start a tween: " .. tostring(tween) }
	end
	-- One layout pass: a UIListLayout must report the size of its one child.
	-- Without a place to show a ScreenGui, only the tween is judged.
	local gui, layout = nil, nil
	pcall(function()
		local parent = getService("CoreGui")
		if parent == nil then error("no CoreGui") end
		local screen = Instance.new("ScreenGui")
		screen.Name = "LunitHealthProbe"
		local holder = Instance.new("Frame")
		holder.BackgroundTransparency = 1
		holder.Size = UDim2.fromOffset(100, 100)
		holder.Parent = screen
		local list = Instance.new("UIListLayout")
		list.Parent = holder
		local child = Instance.new("Frame")
		child.BackgroundTransparency = 1
		child.Size = UDim2.fromOffset(40, 40)
		child.Parent = holder
		gui = screen
		screen.Parent = parent
		layout = list
	end)
	local function tweenDone()
		local ok, done = pcall(function() return target.Value >= 1 end)
		return ok and done
	end
	local function layoutDone()
		local ok, done = pcall(function() return layout.AbsoluteContentSize.Y >= 40 end)
		return ok and done
	end
	local began = os.clock()
	local tweenAt, layoutAt = nil, nil
	while true do
		local elapsed = os.clock() - began
		if tweenAt == nil and tweenDone() then tweenAt = elapsed end
		if layout ~= nil and layoutAt == nil and layoutDone() then layoutAt = elapsed end
		if (tweenAt ~= nil and (layout == nil or layoutAt ~= nil)) or elapsed >= LUNIT_HEALTH_WAIT_SECONDS then break end
		task.wait()
	end
	local waited = os.clock() - began
	local reached = nil
	pcall(function() reached = target.Value end)
	for _, connection in connections do pcall(function() connection:Disconnect() end) end
	pcall(function() tween:Cancel() end)
	pcall(function() tween:Destroy() end)
	pcall(function() target:Destroy() end)
	if gui ~= nil then pcall(function() gui:Destroy() end) end
	local frames = heartbeats .. " Heartbeat frame(s)" .. (renderCounted and (", " .. renders .. " render frame(s)") or "")
	local parts = {}
	if tweenAt ~= nil then
		table.insert(parts, string.format("a 0.1 s tween finished in %.2f s", tweenAt))
	else
		table.insert(parts, string.format("a 0.1 s tween had not finished after %.2f s (its value reached %s of 1)", waited, tostring(reached)))
	end
	if layout == nil then
		table.insert(parts, "layout not checked (no CoreGui here)")
	elseif layoutAt ~= nil then
		table.insert(parts, string.format("a layout pass ran within %.2f s", layoutAt))
	else
		table.insert(parts, string.format("no layout pass ran in %.2f s", waited))
	end
	table.insert(parts, frames)
	pcall(function()
		table.insert(parts, "RunService: " .. (RunService:IsEdit() and "edit" or "not edit") .. ", " .. (RunService:IsRunning() and "running" or "not running"))
	end)
	local detail = table.concat(parts, "; ")
	local tweenStalled, layoutStalled = tweenAt == nil, layout ~= nil and layoutAt == nil
	if not tweenStalled and not layoutStalled then
		return { status = "ok", detail = detail }
	end
	local message = tweenStalled and "Studio's tweens have stalled; restart Studio and rerun"
		or "Studio's layout pass has stalled; restart Studio and rerun"
	-- Frames with no render frame among them: more likely a hidden window than a broken session.
	if renderCounted and renders == 0 and heartbeats > 0 then
		message ..= " (Studio ran " .. heartbeats .. " frame(s) without rendering one: first check that its window is not minimized and that the 3D view is showing)"
	end
	return { status = "stalled", message = message, detail = detail }
end`;
}
