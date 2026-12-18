import { BRIDGE_PORT_COUNT } from './liveSyncBridge';

/** Shares the plugin's selected/busy/alive state; does not use PluginAction APIs. */
export function buildStudioPickerScript(): string {
	return `
-- Studio saves each dock widget layout globally, keyed by its pluginGuiId, and
-- every open Studio window shares that one saved entry. When several windows
-- use the same id, only the window owning the saved layout can show the panel;
-- the others silently ignore Enabled. Key the id by place so windows editing
-- different places never contend, and claim a fresh id when a window still
-- cannot show its panel (see showPanel).
local PANEL_TITLE = "Lunit — Connect to VS Code"
local PANEL_INFO = DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Float, false, true, 480, 340, 320, 240)
local function placeKey()
	local ok, key = pcall(function()
		local placeId = game.PlaceId
		if type(placeId) == "number" and placeId ~= 0 then return tostring(placeId) end
		return (string.gsub(tostring(game.Name), "[^%w]", "_"))
	end)
	if not ok or type(key) ~= "string" or key == "" then return "Unsaved" end
	return key
end
local panelId = "LunitWorkspacePanel_" .. placeKey()
local panels = {}
local widget = plugin:CreateDockWidgetPluginGuiAsync(panelId, PANEL_INFO)
table.insert(panels, widget)
widget.Title = PANEL_TITLE
local function destroyPanels()
	for _, panel in panels do pcall(function() panel:Destroy() end) end
	panels = {}
end

local function ui(className, name, properties, parent)
	local object = Instance.new(className)
	object.Name = name
	for key, value in properties do object[key] = value end
	object.Parent = parent
	return object
end
local background = Color3.fromRGB(32, 34, 39)
local foreground = Color3.fromRGB(235, 237, 242)
local muted = Color3.fromRGB(185, 191, 204)
local surface = Color3.fromRGB(47, 51, 59)
local root = ui("Frame", "LunitPanel", {Size = UDim2.fromScale(1, 1), BackgroundColor3 = background, BorderSizePixel = 0}, widget)
local function label(name, text, position, size, parent)
	return ui("TextLabel", name, {Text = text, Position = position, Size = size, BackgroundTransparency = 1,
		TextColor3 = foreground, TextSize = 14, Font = Enum.Font.SourceSans, TextWrapped = true,
		TextXAlignment = Enum.TextXAlignment.Left, TextYAlignment = Enum.TextYAlignment.Top}, parent)
end
local heading = label("Heading", "VS Code connection", UDim2.fromOffset(8, 6), UDim2.new(1, -16, 0, 22), root)
heading.Font = Enum.Font.SourceSansSemibold
heading.TextSize = 18
local connectionLabel = label("ConnectionStatus", "No workspace selected.", UDim2.fromOffset(8, 30), UDim2.new(1, -16, 0, 32), root)
local function button(name, text, position, size, parent)
	return ui("TextButton", name, {Text = text, Position = position, Size = size, BackgroundColor3 = surface,
		BorderSizePixel = 0, TextColor3 = foreground, TextSize = 15, Font = Enum.Font.SourceSansSemibold}, parent)
end
local startStopButton = button("StartStopBridge", "Start", UDim2.fromOffset(8, 66), UDim2.fromOffset(80, 26), root)
local refreshButton = button("RefreshWorkspaces", "Refresh", UDim2.fromOffset(94, 66), UDim2.fromOffset(80, 26), root)
local discoveryLabel = label("DiscoveryStatus", "Click Refresh to find open workspaces.", UDim2.fromOffset(8, 98), UDim2.new(1, -16, 0, 34), root)
discoveryLabel.TextColor3 = muted
local list = ui("ScrollingFrame", "Workspaces", {Position = UDim2.fromOffset(8, 136), Size = UDim2.new(1, -16, 1, -144),
	BackgroundTransparency = 1, BorderSizePixel = 0, ScrollBarThickness = 6,
	CanvasSize = UDim2.fromOffset(0, 0), AutomaticCanvasSize = Enum.AutomaticSize.Y}, root)
ui("UIListLayout", "Layout", {Padding = UDim.new(0, 4), SortOrder = Enum.SortOrder.LayoutOrder}, list)

local rows = {}
local WORKSPACE_SETTING = "LunitSelectedWorkspace"
local readOk, savedWorkspace = pcall(function() return plugin:GetSetting(WORKSPACE_SETTING) end)
if not readOk or type(savedWorkspace) ~= "string" or savedWorkspace == "" then savedWorkspace = nil end
local function workspaceKey(workspaces)
	local paths = {}
	for _, workspace in workspaces do
		if type(workspace.path) ~= "string" or workspace.path == "" then return nil end
		local path = string.gsub(workspace.path, string.char(92), "/")
		if string.match(path, "^%a:") or string.sub(path, 1, 2) == "//" then path = string.lower(path) end
		-- Encoding avoids characters that Studio's settings JSON cannot safely store.
		table.insert(paths, HttpService:UrlEncode(path))
	end
	table.sort(paths)
	return #paths > 0 and table.concat(paths, "|") or nil
end
local function rememberWorkspace(target)
	if not target.acceptsRuns or not target.workspaceKey then return end
	savedWorkspace = target.workspaceKey
	local ok, failure = pcall(function() plugin:SetSetting(WORKSPACE_SETTING, savedWorkspace) end)
	if not ok then warn("[lunit] Connected, but could not remember the workspace: " .. tostring(failure)) end
end
local startupAutoConnect = true
local discoveryThreads = {}
local discoveryGeneration = 0
local discoveryTimeout = nil
local function cancelDiscovery()
	discoveryGeneration += 1
	for _, thread in discoveryThreads do pcall(task.cancel, thread) end
	discoveryThreads = {}
	if discoveryTimeout then pcall(task.cancel, discoveryTimeout) end
	discoveryTimeout = nil
end
local function updateConnectionStatus(message)
	connectionLabel.Text = message or (selected and ((running and "Selected: " or "Stopped: ") .. selected.label) or "No workspace selected.")
	startStopButton.Text = running and "Stop" or "Start"
	selectButton:SetActive(running and selected ~= nil)
	for _, entry in rows do
		entry.button.Text = running and selected and selected.instanceId == entry.target.instanceId and "Selected" or "Connect"
	end
end
startStopButton.Activated:Connect(function()
	startupAutoConnect = false
	if busy then
		updateConnectionStatus("A request or test run is in progress. Stop after it finishes.")
		return
	end
	if not running and not selected then
		updateConnectionStatus("Choose a workspace below and click Connect to start.")
		return
	end
	running = not running
	connectionWarning = false
	updateConnectionStatus()
	debugPrint(running and "[lunit] Bridge started." or "[lunit] Bridge stopped.")
end)
local function addWorkspace(target, order)
	local row = ui("Frame", "WorkspaceRow", {Size = UDim2.new(1, -6, 0, 44), AutomaticSize = Enum.AutomaticSize.Y,
		BackgroundColor3 = surface, BorderSizePixel = 0, LayoutOrder = order}, list)
	local text = label("WorkspaceDetails", target.label, UDim2.fromOffset(6, 4), UDim2.new(1, -94, 0, 36), row)
	text.AutomaticSize = Enum.AutomaticSize.Y
	local connect = button("ConnectWorkspace", "Connect", UDim2.new(1, -80, 0, 6), UDim2.fromOffset(74, 26), row)
	connect.BackgroundColor3 = Color3.fromRGB(36, 100, 171)
	table.insert(rows, {frame = row, button = connect, target = target})
	connect.Activated:Connect(function()
		startupAutoConnect = false
		if busy then
			updateConnectionStatus("A request or test run is in progress. Switch workspaces after it finishes.")
			return
		end
		selected = target
		rememberWorkspace(target)
		running = true
		connectionWarning = false
		updateConnectionStatus()
		debugPrint("[lunit] Selected VS Code: " .. target.label)
	end)
	updateConnectionStatus()
end
local function refreshWorkspaces()
	cancelDiscovery()
	local generation = discoveryGeneration
	for _, entry in rows do entry.frame:Destroy() end
	rows = {}
	discoveryLabel.Text = "Looking for VS Code workspaces..."
	debugPrint("[lunit] Looking for VS Code workspaces...")
	local pending = math.min(${BRIDGE_PORT_COUNT}, 65536 - BASE_PORT)
	local portCount = pending
	local found = 0
	local lastError = ""
	-- Requests Studio itself refused because of the address (Studio 0.751+
	-- refuses literal loopback IPs), not a missing server.
	local blockedPorts = 0
	local function finish(timedOut)
		if not alive or generation ~= discoveryGeneration then return end
		local automatic = startupAutoConnect
		if startupAutoConnect then
			startupAutoConnect = false
			-- Use the first VS Code window in port order, not the fastest HTTP
			-- response. Explicit selection or Start/Stop cancels startup selection.
			local first = nil
			local remembered = nil
			for _, entry in rows do
				if entry.target.acceptsRuns and (not first or entry.target.port < first.port) then first = entry.target end
				if savedWorkspace and entry.target.acceptsRuns and entry.target.workspaceKey == savedWorkspace
					and (not remembered or entry.target.port < remembered.port) then remembered = entry.target end
			end
			first = remembered or first
			if first and not selected and not busy then
				selected = first
				-- Keep an unavailable preference so a temporary fallback does not erase it.
				if not savedWorkspace then rememberWorkspace(first) end
				running = true
				connectionWarning = false
				updateConnectionStatus()
				debugPrint("[lunit] Automatically selected VS Code: " .. first.label)
			end
		end
		if found == 0 then
			discoveryLabel.Text = "No workspaces found. Open your project with the updated Lunit extension, then Refresh. See Output for details."
			if timedOut and lastError == "" then lastError = "Discovery reached its time limit." end
			if blockedPorts == portCount then
				-- Every port was refused by Studio before any request was sent:
				-- no VS Code window can ever be reached, so say so even at startup.
				discoveryLabel.Text = "Roblox Studio blocked every request to VS Code. Reinstall the Lunit plugin: see Output."
				warn("[lunit] Roblox Studio refused every request to the VS Code bridge on ports " .. tostring(BASE_PORT) .. "–" .. tostring(BASE_PORT + ${BRIDGE_PORT_COUNT - 1}) .. " (" .. lastError .. "). "
					.. "The installed Lunit Studio plugin is out of date for this version of Studio. In VS Code, update the Lunit extension and run "
					.. "\\"Lunit: Install Roblox Studio Live-Sync Plugin\\", then restart Studio.")
			-- Startup discovery runs in every Studio window and Play copy, most with
			-- no VS Code to find, so it only reports this in debug; a Refresh does.
			elseif DEBUG or not automatic then
				warn("[lunit] No compatible workspaces found on ports " .. tostring(BASE_PORT) .. "–" .. tostring(BASE_PORT + ${BRIDGE_PORT_COUNT - 1}) .. ". " .. lastError)
			end
		else
			-- Unused discovery ports may time out. That does not indicate a
			-- problem with a workspace we successfully found or connected to.
			discoveryLabel.Text = tostring(found) .. " workspace(s) found. Click Connect to select one."
		end
	end
	for candidate = BASE_PORT, math.min(65535, BASE_PORT + ${BRIDGE_PORT_COUNT - 1}) do
		discoveryThreads[candidate] = task.defer(function()
			local ok, failure = pcall(function()
				-- A host name, never a literal IP: Studio 0.751 and newer refuses
				-- requests to literal private or loopback addresses. VS Code
				-- listens on both the IPv4 and the IPv6 loopback address.
				local baseUrl = "http://localhost:" .. tostring(candidate)
				local response = HttpService:RequestAsync({Url = baseUrl .. "/info", Method = "GET"})
				if not alive or generation ~= discoveryGeneration then return end
				if not response.Success then lastError = "HTTP " .. tostring(response.StatusCode); return end
				local info = HttpService:JSONDecode(response.Body)
				if type(info) ~= "table" or info.protocol ~= "lunit-bridge-1" or type(info.instanceId) ~= "string" or type(info.workspaces) ~= "table" then return end
				local names = {}
				for _, workspace in info.workspaces do
					table.insert(names, workspace.name .. " — " .. workspace.path)
				end
				local name = #names > 0 and table.concat(names, "; ") or (info.acceptsRuns and "Empty VS Code window" or "Standalone Lunit CLI")
				found += 1
				addWorkspace({baseUrl = baseUrl, port = candidate, acceptsRuns = info.acceptsRuns == true, workspaceKey = workspaceKey(info.workspaces), instanceId = info.instanceId, label = name .. " (" .. tostring(info.pid) .. ")"}, candidate)
				discoveryLabel.Text = "Looking for VS Code workspaces... " .. tostring(found) .. " found. You can connect now."
			end)
			if not alive or generation ~= discoveryGeneration then return end
			if not ok then
				lastError = tostring(failure)
				if string.find(string.lower(lastError), "private/reserved ip", 1, true) then blockedPorts += 1 end
			end
			pending -= 1
			if pending == 0 then finish(false) end
		end)
	end
	discoveryTimeout = task.delay(10, function()
		if generation ~= discoveryGeneration or not alive then return end
		if pending > 0 then
			finish(true)
			discoveryTimeout = nil
			cancelDiscovery()
		end
	end)
end
refreshButton.Activated:Connect(refreshWorkspaces)
local function showPanel()
	-- Re-assert rather than assume: a panel that is already Enabled but hidden,
	-- because another Studio window owns its saved layout, stays invisible
	-- unless it is toggled.
	widget.Enabled = false
	widget.Enabled = true
	if widget.Enabled then return end
	-- Studio refused this layout, so give this window a layout of its own.
	local freshId = string.format("%s_%d_%d", panelId, os.time(), math.random(1, 999999))
	local created, replacement = pcall(function() return plugin:CreateDockWidgetPluginGuiAsync(freshId, PANEL_INFO) end)
	if not created or not replacement then
		warn("[lunit] Could not open the Lunit panel in this Studio window: " .. tostring(replacement))
		return
	end
	replacement.Title = PANEL_TITLE
	table.insert(panels, replacement)
	root.Parent = replacement
	widget = replacement
	widget.Enabled = true
	debugPrint("[lunit] Opened the Lunit panel with a layout specific to this Studio window.")
end
selectButton.Click:Connect(function()
	-- Show the panel before starting any network request, including during a run.
	showPanel()
	refreshWorkspaces()
end)
-- Discover once on plugin startup without opening the window.
refreshWorkspaces()
`;
}
