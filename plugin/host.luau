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
