--!strict
local ui = tern.ui
local runtime = require("./runtime")
local POLL_MS = 3000

type Preview = {
	path: string,
	port: number?,
	token: string?,
	error: string?,
}

local function paneAlive(pane: number): boolean
	for _, info in tern.pane.list() do
		if info.pane == pane then return true end
	end
	return false
end

local function status(state: Preview, cx: BlockCx)
	if not paneAlive(cx.pane) or state.port == nil then return end
	tern.fetch("http://127.0.0.1:" .. state.port .. "/api/state", {
		headers = { ["x-bioviewer-token"] = state.token or "" },
		timeout_ms = 2000,
	}, function(result)
		if not paneAlive(cx.pane) then return end
		if result.status ~= 200 then
			state.port = nil
			state.error = "Lost connection to BioViewer. Reopen the file to try again."
			cx:render()
			return
		end
		local snapshot = tern.json.decode(result.body)
		if type(snapshot.error) == "string" and state.error ~= snapshot.error then
			cx:toast("error", "BioViewer could not load this file", snapshot.error)
		end
		state.error = snapshot.error
		tern.timer(POLL_MS, function() status(state, cx) end)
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
		runtime.launch({ mode = "serve", file = path, preview = true }, function(result)
			if not paneAlive(cx.pane) then return end
			if result.status ~= 0 then
				state.error = "Could not start BioViewer"
				cx:toast("error", state.error, result.stderr)
			else
				local endpoint = tern.json.decode(result.stdout)
				state.port, state.token = endpoint.port, endpoint.token
				status(state, cx)
			end
			cx:render()
		end)
		return state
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
		local message = state.error or "Opening BioViewer…"
		return { main = ui.col({ ui.text({ ui.span(message, if state.error then "error" else "muted") }) }) }
	end,
}

tern.block.define("viewer", viewer)
