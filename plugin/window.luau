--!strict
local formats = require("./formats")

type TabViewer = {
	viewerId: string,
	hostId: number,
	pane: number?,
}

-- Tracks the BioViewer Browser Block per Tern tab so additional files opened in
-- the same Tern tab load directly into the already-open BioViewer tab.
local tabViewers: { [number]: TabViewer } = {}
-- Tabs currently spawning a BioViewer Browser Block (before navigation sets pane.url).
local openingTabs: { [number]: number } = {}
local openingSeq = 0
local barHidden = false

local BIOVIEWER_BAR_CSS = ".tn-pane.web .kit-web-bar { display: none !important; }"

local function extractViewerId(url: string?): string?
	if type(url) ~= "string" then return nil end
	if string.find(url, "127.0.0.1:", 1, true) == nil then return nil end
	local vid = string.match(url, "[?&]viewer=([%w_%-]+)")
	if vid ~= nil and vid ~= "" then
		return vid
	end
	return nil
end

local function isBioViewerPane(pane: PaneInfo): boolean
	if pane.kind ~= "browser" then return false end
	if extractViewerId(pane.url) ~= nil then
		return true
	end
	local tabId = pane.tab
	if tabId == nil then return false end
	local cached = tabViewers[tabId]
	if cached ~= nil and cached.pane ~= nil and cached.pane == pane.pane then
		return true
	end
	if openingTabs[tabId] ~= nil then
		local url = pane.url
		if url == nil or url == "" or url == "about:blank" then
			return true
		end
	end
	return false
end

local function activeTabId(cx: WindowCx): number?
	local focused = cx.session:focused()
	if focused ~= nil then
		local tabId = cx.session:tab_of(focused)
		if tabId ~= nil then
			return tabId
		end
	end
	for _, pane in cx.session:panes() do
		if pane.focused == true and pane.tab ~= nil then
			return pane.tab
		end
	end
	return nil
end

local function syncBrowserChrome(cx: WindowCx)
	local tabId = activeTabId(cx)
	local shouldHide = false
	if tabId ~= nil then
		local bioCount = 0
		local otherCount = 0
		for _, pane in cx.session:panes() do
			if pane.tab == tabId and pane.kind == "browser" and pane.parked ~= true then
				if isBioViewerPane(pane) then
					bioCount += 1
				else
					otherCount += 1
				end
			end
		end
		shouldHide = bioCount > 0 and otherCount == 0
	end
	if shouldHide ~= barHidden then
		barHidden = shouldHide
		tern.css("bioviewer-bar", if shouldHide then BIOVIEWER_BAR_CSS else "")
	end
end

local function markOpening(tabId: number?): number?
	if tabId == nil then return nil end
	openingSeq += 1
	local token = openingSeq
	openingTabs[tabId] = token
	tern.timer(8000, function(timerCx: WindowCx?)
		if openingTabs[tabId] == token then
			openingTabs[tabId] = nil
			if timerCx ~= nil then
				syncBrowserChrome(timerCx)
			end
		end
	end)
	return token
end

local function clearOpening(tabId: number?, token: number?, cx: WindowCx?)
	if tabId ~= nil and token ~= nil and openingTabs[tabId] == token then
		openingTabs[tabId] = nil
	end
	if cx ~= nil then
		syncBrowserChrome(cx)
	end
end

local function paneInList(panes: { number }, target: number?): boolean
	if target == nil then return false end
	for _, id in panes do
		if id == target then return true end
	end
	return false
end

local function resolveTargetHost(cx: WindowCx, hostName: string?): ManagedHost?
	local hosts = cx.hosts:list()
	if hostName ~= nil and hostName ~= "" then
		local wanted = string.lower(hostName)
		for _, host in hosts do
			if string.lower(host.name) == wanted then
				return host
			end
		end
	end
	return cx.hosts:current()
end

local function browserPlacement(how: How?): "beside" | "below" | "over"
	if how == "below" then return "below" end
	if how == "over" then return "over" end
	return "beside"
end

local function findTabViewer(cx: WindowCx, tabId: number?, hostId: number): (string?, number?)
	if tabId == nil then return nil, nil end
	local panes = cx.session:panes()
	-- First inspect live Browser blocks in this Tern tab by URL (survives plugin reloads).
	for _, pane in panes do
		if pane.tab == tabId and pane.kind == "browser" then
			local vid = extractViewerId(pane.url)
			if vid ~= nil then
				tabViewers[tabId] = { viewerId = vid, hostId = hostId, pane = pane.pane }
				return vid, pane.pane
			end
		end
	end
	-- Fallback to our in-memory tab mapping if the remote browser URL isn't populated yet,
	-- preferring the recorded pane ID so we never collide with a regular browser block.
	local cached = tabViewers[tabId]
	if cached ~= nil and cached.hostId == hostId then
		if cached.pane ~= nil then
			for _, pane in panes do
				if pane.tab == tabId and pane.kind == "browser" and pane.pane == cached.pane then
					return cached.viewerId, pane.pane
				end
			end
		end
		for _, pane in panes do
			if pane.tab == tabId and pane.kind == "browser" and isBioViewerPane(pane) then
				cached.pane = pane.pane
				return cached.viewerId, pane.pane
			end
		end
		tabViewers[tabId] = nil
	end
	return nil, nil
end

local function openBrowserBlock(
	cx: WindowCx,
	host: ManagedHost,
	owner: number,
	tabId: number?,
	viewerId: string,
	url: string,
	placement: "beside" | "below" | "over"
)
	local openToken = markOpening(tabId)

	local function recordPane(paneId: number?)
		if tabId ~= nil then
			local existing = tabViewers[tabId]
			local resolvedPane = if paneId ~= nil
				then paneId
				elseif existing ~= nil and existing.viewerId == viewerId then existing.pane
				else nil
			tabViewers[tabId] = { viewerId = viewerId, hostId = host.id, pane = resolvedPane }
		end
	end

	local function releaseBlock(releaseCx: WindowCx, block: number)
		-- Hand the Browser block straight back to the user so it carries no automation banner.
		releaseCx.browser:call({ op = "release", block = block }):next(function(_res, _err, doneCx)
			clearOpening(tabId, openToken, doneCx)
		end)
	end

	local function collectBrowserBlocks(res: any): { number }
		local ids: { number } = {}
		local list = if type(res) == "table" and type(res.ok) == "table"
			then (if type(res.ok.blocks) == "table" then res.ok.blocks else res.ok)
			else nil
		if type(list) == "table" then
			for _, entry in list do
				if type(entry) == "table" and type(entry.block) == "number" then
					table.insert(ids, entry.block)
				end
			end
		end
		return ids
	end

	local function openLocalViaCommand(cmdCx: WindowCx)
		cmdCx.browser:call({ op = "blocks" }):next(function(beforeRes, _, startCx)
			local existing: { [number]: boolean } = {}
			for _, id in collectBrowserBlocks(beforeRes) do
				existing[id] = true
			end

			startCx.layout:focus(owner)
			startCx:command("new_browser_block")
			syncBrowserChrome(startCx)

			local attempts = 0
			local maxAttempts = 40
			local function pollBlocks(pollCx: WindowCx?)
				if pollCx == nil then return end
				attempts += 1
				pollCx.browser:call({ op = "blocks" }):next(function(afterRes, _, navCx)
					local targetBlock: number? = nil
					for _, id in collectBrowserBlocks(afterRes) do
						if not existing[id] then
							targetBlock = id
							break
						end
					end
					if targetBlock == nil then
						if attempts < maxAttempts then
							tern.timer(50, pollBlocks)
						else
							clearOpening(tabId, openToken, navCx)
							navCx:toast("error", "Could not open BioViewer", "Timed out waiting for the Tern browser block.")
						end
						return
					end
					local blockId = targetBlock
					recordPane(blockId)
					syncBrowserChrome(navCx)
					navCx.browser:call({ op = "goto", block = blockId, url = url }):next(function(gotoRes, gerr, afterCx)
						if gerr ~= nil then
							clearOpening(tabId, openToken, afterCx)
							afterCx:toast("error", "Could not load BioViewer", gerr)
							return
						end
						if type(gotoRes) == "table" and type(gotoRes.error) == "table" then
							clearOpening(tabId, openToken, afterCx)
							afterCx:toast("error", "Could not load BioViewer", tostring(gotoRes.error.message or "navigation failed"))
							return
						end
						releaseBlock(afterCx, blockId)
					end)
				end)
			end

			tern.timer(50, pollBlocks)
		end)
	end

	local function openRemoteViaHost(cmdCx: WindowCx)
		-- Remote browser blocks are driven by `tern browser` on that remote host,
		-- because window-side `cx.browser` only lists local browser blocks.
		local windowKey = cmdCx:window_key()
		cmdCx.hosts:send(host.id, { op = "browser_blocks", window = windowKey }):next(function(beforeAns, berr, startCx)
			local existing = if berr == nil and type(beforeAns) == "table" and type(beforeAns.blocks) == "table"
				then beforeAns.blocks
				else {}
			startCx.layout:focus(owner)
			startCx:command("new_browser_block")
			recordPane(nil)
			syncBrowserChrome(startCx)
			startCx.hosts:send(host.id, {
				op = "browser_goto_new",
				window = windowKey,
				existing = existing,
				url = url,
			}):next(function(gotoAns, gerr, afterCx)
				clearOpening(tabId, openToken, afterCx)
				if gerr ~= nil then
					afterCx:toast("error", "Could not load BioViewer", gerr)
					return
				end
				if type(gotoAns) == "table" and type(gotoAns.error) == "string" then
					afterCx:toast("error", "Could not load BioViewer", gotoAns.error)
				end
			end)
		end)
	end

	recordPane(nil)
	syncBrowserChrome(cx)
	if host.kind == "remote" then
		openRemoteViaHost(cx)
		return
	end

	cx.browser:call({
		op = "open",
		owner = owner,
		url = url,
		how = placement,
		profile = tern.json.null,
	}):next(function(res, berr, nextCx)
		if berr ~= nil or (type(res) == "table" and type(res.error) == "table") then
			-- When Settings > General > Links uses the default browser, `browser.open` refuses;
			-- `new_browser_block` still opens an in-Tern browser block on the owner's host.
			openLocalViaCommand(nextCx)
			return
		end
		local block = if type(res) == "table" and type(res.ok) == "table" then res.ok.block else nil
		if type(block) == "number" then
			recordPane(block)
			releaseBlock(nextCx, block)
		else
			clearOpening(tabId, openToken, nextCx)
		end
	end)
end

local function openInBrowser(cx: WindowCx, path: string, hostName: string?, how: How?): boolean
	local host = resolveTargetHost(cx, hostName)
	if host == nil or host.state ~= "connected" then
		return false
	end
	local focused = cx.session:focused()
	local owner = if paneInList(host.panes, focused) then focused else host.panes[1]
	if owner == nil then
		return false
	end
	local tabId = cx.session:tab_of(owner)
	local existingViewer, existingPane = findTabViewer(cx, tabId, host.id)
	local placement = browserPlacement(how)

	cx.hosts:send(host.id, { op = "open", file = path, viewer = existingViewer }):next(function(answer, err, nextCx)
		if err ~= nil then
			nextCx:toast("error", "Could not start BioViewer", err)
			return
		end
		if
			type(answer) ~= "table"
			or type(answer.port) ~= "number"
			or type(answer.token) ~= "string"
			or type(answer.viewerId) ~= "string"
		then
			local detail = if type(answer) == "table" and type(answer.error) == "string"
				then answer.error
				else "BioViewer server did not return an endpoint."
			nextCx:toast("error", "Could not start BioViewer", detail)
			return
		end

		if answer.reused == true then
			if tabId ~= nil then
				tabViewers[tabId] = { viewerId = answer.viewerId, hostId = host.id, pane = existingPane }
			end
			if existingPane ~= nil then
				nextCx.layout:focus(existingPane)
			end
			syncBrowserChrome(nextCx)
			return
		end

		local url = "http://127.0.0.1:"
			.. tostring(answer.port)
			.. "/?viewer="
			.. answer.viewerId
			.. "&token="
			.. answer.token
		openBrowserBlock(nextCx, host, owner, tabId, answer.viewerId, url, placement)
	end)
	return true
end

tern.on("window_start", function(cx: WindowCx)
	syncBrowserChrome(cx)
end)

-- Re-sync immediately after plugin reload (`window_start` only runs once per window).
tern.timer(0, function(cx: WindowCx?)
	if cx ~= nil then
		syncBrowserChrome(cx)
	end
end)

tern.on("focus", function(_ev: FocusEvent, cx: WindowCx)
	syncBrowserChrome(cx)
end)

tern.on("pane_created", function(ev: PaneLifecycleEvent, cx: WindowCx)
	local info = cx.session:pane(ev.pane)
	if info ~= nil and info.kind == "browser" and info.tab ~= nil and openingTabs[info.tab] ~= nil then
		local cached = tabViewers[info.tab]
		if cached ~= nil and cached.pane == nil then
			cached.pane = info.pane
		end
	end
	syncBrowserChrome(cx)
end)

tern.on("pane_closed", function(ev: PaneLifecycleEvent, cx: WindowCx)
	for tabId, entry in tabViewers do
		if entry.pane == ev.pane then
			tabViewers[tabId] = nil
		end
	end
	syncBrowserChrome(cx)
end)

tern.on("tab_created", function(_ev: TabEvent, cx: WindowCx)
	syncBrowserChrome(cx)
end)

tern.on("tab_closed", function(ev: TabEvent, cx: WindowCx)
	tabViewers[ev.tab] = nil
	openingTabs[ev.tab] = nil
	syncBrowserChrome(cx)
end)

tern.on("title", function(_ev: any, cx: WindowCx)
	syncBrowserChrome(cx)
end)

tern.route.open(function(req: OpenRequest, cx: WindowCx): RouteDecision?
	if req.how == "preview" or req.how == "replace" or req.line ~= nil then return nil end
	if not formats.supported(req.path) then return nil end
	if openInBrowser(cx, req.path, req.host, req.how) then
		return { handled = true }
	end
	return { block = "bioviewer.viewer", args = { req.path } }
end)

tern.carly.export("open_file", {
	sig = "(path: string) -> number",
	doc = "Open a supported absolute file path in BioViewer on the active Tern host. Returns the preview pane ID.",
}, function(path, cx, call)
	if type(path) ~= "string" or string.sub(path, 1, 1) ~= "/" or not formats.supported(path) then
		call:fail("Expected an absolute path to a supported BioViewer file.")
		return nil
	end
	local pane = cx:new_block("bioviewer.viewer", { path }, "beside", { ratio = 0.38 })
	if pane == nil then
		call:fail("BioViewer is unavailable on the active Tern host.")
		return nil
	end
	return pane
end)
