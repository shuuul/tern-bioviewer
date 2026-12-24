--!strict
local ui = tern.ui
local runtime = require("./runtime")
local POLL_MS = 3000

type Preview = {
	path: string,
	port: number?,
	token: string?,
	error: string?,
	starting: boolean?,
	closed: boolean?,
	generation: number?,
	timer: TimerHandle?,
}

local function paneAlive(pane: number): boolean
	for _, info in tern.pane.list() do
		if info.pane == pane then return true end
	end
	return false
end

local function stopTimer(state: Preview)
	if state.timer ~= nil then
		state.timer:cancel()
		state.timer = nil
	end
end

local function shutdown(port: number?, token: string?)
	if port == nil or token == nil then return end
	tern.fetch("http://127.0.0.1:" .. port .. "/api/shutdown", {
		method = "POST",
		headers = { ["x-bioviewer-token"] = token },
		timeout_ms = 2000,
	}, function() end)
end

local function status(state: Preview, cx: BlockCx)
	if state.closed or state.port == nil or not paneAlive(cx.pane) then return end
	local generation = state.generation
	tern.fetch("http://127.0.0.1:" .. state.port .. "/api/state", {
		headers = { ["x-bioviewer-token"] = state.token or "" },
		timeout_ms = 2000,
	}, function(result)
		if state.closed or state.generation ~= generation or not paneAlive(cx.pane) then return end
		if result.status ~= 200 then
			shutdown(state.port, state.token)
			state.port = nil
			state.token = nil
			state.error = "Lost connection to BioViewer."
			cx:render()
			return
		end
		local snapshot = tern.json.decode(result.body)
		if type(snapshot.error) == "string" and state.error ~= snapshot.error then
			cx:toast("error", "BioViewer could not load this file", snapshot.error)
		end
		state.error = snapshot.error
		state.timer = tern.timer(POLL_MS, function()
			state.timer = nil
			status(state, cx)
		end)
	end)
end

local function launch(state: Preview, cx: BlockCx)
	if state.closed or state.starting then return end
	stopTimer(state)
	shutdown(state.port, state.token)
	state.generation = (state.generation or 0) + 1
	local generation = state.generation
	state.starting = true
	state.port = nil
	state.token = nil
	state.error = nil
	runtime.launch({ mode = "serve", file = state.path, preview = true }, function(result)
		local endpoint: { port: number, token: string }? = nil
		if result.status == 0 then
			local ok, decoded = pcall(tern.json.decode, result.stdout)
			if ok and type(decoded) == "table" and type(decoded.port) == "number" and type(decoded.token) == "string" then
				endpoint = { port = decoded.port, token = decoded.token }
			end
		end
		if state.closed or state.generation ~= generation or not paneAlive(cx.pane) then
			if endpoint ~= nil then shutdown(endpoint.port, endpoint.token) end
			return
		end
		state.starting = false
		if endpoint == nil then
			state.error = "Could not start BioViewer."
			cx:toast("error", "Could not start BioViewer", result.stderr)
			cx:render()
			return
		end
		state.port, state.token = endpoint.port, endpoint.token
		cx:render()
		status(state, cx)
	end)
end

local viewer: BlockDef<Preview> = {
	font = "sans",

	init = function(cx, args)
		local path = args[1] or ""
		local state: Preview = { path = path }
		if path == "" then
			state.error = "Open a supported file from Tern’s Files pane."
			return state
		end
		launch(state, cx)
		return state
	end,

	unmount = function(state, _cx)
		state.closed = true
		state.generation = (state.generation or 0) + 1
		stopTimer(state)
		shutdown(state.port, state.token)
		state.port = nil
		state.token = nil
	end,

	event = function(state, ev, cx)
		if ev.ev == "action" and ev.act == "retry" then
			launch(state, cx)
		end
	end,

	title = function(state)
		return string.match(state.path, "[^/]+$") or "BioViewer"
	end,

	view = function(state)
		if state.port and state.token then
			return {
				main = ui.node("col", { role = "bioviewer.preview" }, { ui.node("web", {
					key = "viewer",
					url = "http://127.0.0.1:" .. state.port .. "/?token=" .. state.token,
					title = "BioViewer",
				}) }),
			}
		end
		if state.error then
			local children: { Node } = { ui.text({ ui.span(state.error, "error") }) }
			if state.path ~= "" then
				table.insert(children, ui.button("Retry", {
					key = "retry",
					variant = "primary",
					actions = { click = "retry" },
				}))
			end
			return { main = ui.node("col", { role = "bioviewer.preview" }, children) }
		end
		return { main = ui.node("col", { role = "bioviewer.preview" }, {
			ui.text({ ui.span("Opening BioViewer…", "muted") }),
		}) }
	end,
}

tern.block.define("viewer", viewer)

local function findTernBinary(): string
	local override = tern.getenv("BIOVIEWER_TERN")
	if override ~= nil and override ~= "" then
		return override
	end
	local home = tern.getenv("HOME") or ""
	local candidates = {
		if home ~= "" then home .. "/.local/bin/tern" else "",
		if home ~= "" then home .. "/.local/share/tern/build/tern" else "",
		"/Applications/Tern.app/Contents/MacOS/tern",
		"/opt/homebrew/bin/tern",
		"/usr/local/bin/tern",
	}
	for _, candidate in candidates do
		if candidate ~= "" and tern.fs.exists(candidate) then
			return candidate
		end
	end
	return "tern"
end

local function runTernBrowser(windowKey: string, op: { [string]: any }, cb: (any?, string?) -> ())
	local argv = { findTernBinary(), "browser", "--window", windowKey, tern.json.encode(op) }
	tern.process.run(argv, { timeout_ms = 8000 }):next(function(result)
		if result.status ~= 0 then
			local detail = if type(result.stderr) == "string" and result.stderr ~= ""
				then result.stderr
				elseif type(result.stdout) == "string" and result.stdout ~= ""
				then result.stdout
				else "tern browser failed"
			cb(nil, detail)
			return
		end
		local ok, decoded = pcall(tern.json.decode, result.stdout)
		if not ok or type(decoded) ~= "table" then
			cb(nil, "Invalid tern browser JSON response.")
			return
		end
		if type(decoded.error) == "table" then
			cb(nil, tostring(decoded.error.message or "tern browser error"))
			return
		end
		cb(decoded.ok, nil)
	end)
end

local function extractBlockIds(okData: any): { number }
	local ids: { number } = {}
	local list = if type(okData) == "table" and type(okData.blocks) == "table" then okData.blocks else okData
	if type(list) == "table" then
		for _, entry in list do
			if type(entry) == "table" and type(entry.block) == "number" then
				table.insert(ids, entry.block)
			end
		end
	end
	return ids
end

-- Shared per-host workspace server state (reused across opens and Tern tabs).
type WorkspaceEndpoint = { port: number, token: string }
local workspaceEndpoint: WorkspaceEndpoint? = nil
local viewerSeq = 0

local function nextViewerId(): string
	viewerSeq += 1
	return "v" .. tostring(viewerSeq) .. "-" .. tostring(math.floor(tern.now()))
end

local function ensureWorkspaceServer(cb: (WorkspaceEndpoint?, string?) -> ())
	local function startFresh()
		runtime.launch({ mode = "workspace" }, function(result)
			if result.status == 0 then
				local ok, decoded = pcall(tern.json.decode, result.stdout)
				if ok and type(decoded) == "table" and type(decoded.port) == "number" and type(decoded.token) == "string" then
					local ep: WorkspaceEndpoint = { port = decoded.port, token = decoded.token }
					workspaceEndpoint = ep
					cb(ep, nil)
					return
				end
			end
			local message = if type(result.stderr) == "string" and result.stderr ~= ""
				then result.stderr
				else "Could not start BioViewer workspace server."
			cb(nil, message)
		end)
	end

	local cached = workspaceEndpoint
	if cached == nil then
		startFresh()
		return
	end
	tern.fetch("http://127.0.0.1:" .. tostring(cached.port) .. "/api/ping", {
		headers = { ["x-bioviewer-token"] = cached.token },
		timeout_ms = 1500,
	}, function(res)
		if res.status == 200 then
			cb(cached, nil)
		else
			workspaceEndpoint = nil
			startFresh()
		end
	end)
end

local function postViewerOpen(ep: WorkspaceEndpoint, viewerId: string, filePath: string, cb: (boolean, boolean, string?) -> ())
	tern.fetch("http://127.0.0.1:" .. tostring(ep.port) .. "/api/viewers/" .. viewerId .. "/open", {
		method = "POST",
		headers = {
			["content-type"] = "application/json",
			["x-bioviewer-token"] = ep.token,
		},
		body = tern.json.encode({ file = filePath }),
		timeout_ms = 3000,
	}, function(res)
		if res.status ~= 200 then
			cb(false, false, "BioViewer rejected file open (" .. tostring(res.status) .. ").")
			return
		end
		local ok, decoded = pcall(tern.json.decode, res.body)
		if not ok or type(decoded) ~= "table" then
			cb(false, false, "Invalid BioViewer response.")
			return
		end
		cb(true, decoded.active == true, nil)
	end)
end

-- Window half coordinates per-host workspace server, file opens, and remote
-- browser-block navigation on the file's source host.
tern.on("message", function(ev: HostMessage, _cx)
	if type(ev.data) ~= "table" then
		return nil
	end
	local op = ev.data.op
	if op == "open" then
		local path = ev.data.file
		if type(path) ~= "string" or path == "" then
			return { error = "Missing file path." }
		end
		local existingViewer = if type(ev.data.viewer) == "string" and ev.data.viewer ~= ""
			then ev.data.viewer
			else nil
		ensureWorkspaceServer(function(ep, err)
			if ep == nil then
				ev:reply({ error = err or "Could not start BioViewer." })
				return
			end
			if existingViewer ~= nil then
				-- Check whether the existing viewer is still actively polling before reusing it.
				tern.fetch("http://127.0.0.1:" .. tostring(ep.port) .. "/api/viewers/" .. existingViewer .. "/status", {
					headers = { ["x-bioviewer-token"] = ep.token },
					timeout_ms = 2000,
				}, function(statusRes)
					local isAlive = false
					if statusRes.status == 200 then
						local ok, decoded = pcall(tern.json.decode, statusRes.body)
						isAlive = ok and type(decoded) == "table" and decoded.active == true
					end
					if isAlive then
						postViewerOpen(ep, existingViewer, path, function(ok, _active, openErr)
							if not ok then
								ev:reply({ error = openErr or "Could not open file in BioViewer." })
							else
								ev:reply({ reused = true, port = ep.port, token = ep.token, viewerId = existingViewer })
							end
						end)
					else
						local freshId = nextViewerId()
						postViewerOpen(ep, freshId, path, function(ok, _active, openErr)
							if not ok then
								ev:reply({ error = openErr or "Could not open file in BioViewer." })
							else
								ev:reply({ reused = false, port = ep.port, token = ep.token, viewerId = freshId })
							end
						end)
					end
				end)
				return
			end
			local freshId = nextViewerId()
			postViewerOpen(ep, freshId, path, function(ok, _active, openErr)
				if not ok then
					ev:reply({ error = openErr or "Could not open file in BioViewer." })
				else
					ev:reply({ reused = false, port = ep.port, token = ep.token, viewerId = freshId })
				end
			end)
		end)
		return nil
	end

	if op == "serve" then
		local path = ev.data.file
		if type(path) ~= "string" or path == "" then
			return { error = "Missing file path." }
		end
		runtime.launch({ mode = "serve", file = path, preview = true }, function(result)
			if result.status == 0 then
				local ok, decoded = pcall(tern.json.decode, result.stdout)
				if ok and type(decoded) == "table" and type(decoded.port) == "number" and type(decoded.token) == "string" then
					ev:reply({ port = decoded.port, token = decoded.token })
					return
				end
			end
			local message = if type(result.stderr) == "string" and result.stderr ~= ""
				then result.stderr
				else "Could not start BioViewer."
			ev:reply({ error = message })
		end)
		return nil
	end

	if op == "browser_blocks" then
		local windowKey = if type(ev.data.window) == "string"
			then ev.data.window
			elseif type(ev.window) == "string"
			then ev.window
			else ""
		runTernBrowser(windowKey, { op = "blocks" }, function(okData, err)
			if err ~= nil then
				ev:reply({ error = err })
			else
				ev:reply({ blocks = extractBlockIds(okData) })
			end
		end)
		return nil
	end

	if op == "browser_goto_new" then
		local windowKey = if type(ev.data.window) == "string"
			then ev.data.window
			elseif type(ev.window) == "string"
			then ev.window
			else ""
		local url = ev.data.url
		if type(url) ~= "string" or url == "" then
			return { error = "Missing browser URL." }
		end
		local existing: { [number]: boolean } = {}
		if type(ev.data.existing) == "table" then
			for _, id in ev.data.existing do
				if type(id) == "number" then
					existing[id] = true
				end
			end
		end

		local attempts = 0
		local maxAttempts = 40
		local function poll()
			attempts += 1
			runTernBrowser(windowKey, { op = "blocks" }, function(okData, err)
				if err ~= nil then
					if attempts < maxAttempts then
						tern.timer(50, poll)
					else
						ev:reply({ error = err })
					end
					return
				end
				local targetBlock: number? = nil
				for _, id in extractBlockIds(okData) do
					if not existing[id] then
						targetBlock = id
						break
					end
				end
				if targetBlock == nil then
					if attempts < maxAttempts then
						tern.timer(50, poll)
					else
						ev:reply({ error = "Timed out waiting for the remote browser block." })
					end
					return
				end
				local blockId = targetBlock
				runTernBrowser(windowKey, { op = "goto", block = blockId, url = url }, function(_, gotoErr)
					if gotoErr ~= nil then
						ev:reply({ error = gotoErr })
						return
					end
					runTernBrowser(windowKey, { op = "release", block = blockId }, function()
						ev:reply({ block = blockId })
					end)
				end)
			end)
		end

		tern.timer(50, poll)
		return nil
	end

	return nil
end)
