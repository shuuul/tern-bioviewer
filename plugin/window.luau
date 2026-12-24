--!strict
local formats = require("./formats")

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

local function openBrowserBlock(cx: WindowCx, host: ManagedHost, owner: number, url: string, placement: "beside" | "below" | "over")
	local function releaseBlock(releaseCx: WindowCx, block: number)
		-- Hand the Browser block straight back to the user so it carries no automation banner.
		releaseCx.browser:call({ op = "release", block = block }):next(function() end)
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
							navCx:toast("error", "Could not open BioViewer", "Timed out waiting for the Tern browser block.")
						end
						return
					end
					local blockId = targetBlock
					navCx.browser:call({ op = "goto", block = blockId, url = url }):next(function(gotoRes, gerr, afterCx)
						if gerr ~= nil then
							afterCx:toast("error", "Could not load BioViewer", gerr)
							return
						end
						if type(gotoRes) == "table" and type(gotoRes.error) == "table" then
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
			startCx.hosts:send(host.id, {
				op = "browser_goto_new",
				window = windowKey,
				existing = existing,
				url = url,
			}):next(function(gotoAns, gerr, afterCx)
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
			releaseBlock(nextCx, block)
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
	local placement = browserPlacement(how)
	cx.hosts:send(host.id, { op = "serve", file = path }):next(function(answer, err, nextCx)
		if err ~= nil then
			nextCx:toast("error", "Could not start BioViewer", err)
			return
		end
		if type(answer) ~= "table" or type(answer.port) ~= "number" or type(answer.token) ~= "string" then
			local detail = if type(answer) == "table" and type(answer.error) == "string"
				then answer.error
				else "BioViewer server did not return an endpoint."
			nextCx:toast("error", "Could not start BioViewer", detail)
			return
		end
		local url = "http://127.0.0.1:" .. tostring(answer.port) .. "/?token=" .. answer.token
		openBrowserBlock(nextCx, host, owner, url, placement)
	end)
	return true
end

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
