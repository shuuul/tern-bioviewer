--!strict
-- The `viewer` block: a native control panel for the Mol* viewer page.
--
-- The block owns a tiny Node server (`../server/serve.mjs`, one per machine)
-- that serves the Mol* bundle and queues load commands; the browser pane
-- polls the server for work. This file only ever talks to the server, so
-- the block keeps working when the browser pane is closed and reopened.
--
-- Enter in the input submits a path or `pdb|af|emdb <id>`; o opens the
-- viewer pane; Esc clears the input.

local ui = tern.ui

local runtime = require("./runtime")
local KV_PORT = "server_endpoint_v2" -- JSON: {port, token}; loopback only
local POLL_MS = 3000

-- Same table as window.luau's FORMATS; keep them in sync.
local FORMATS: { [string]: string } = {
	pdb = "pdb", ent = "pdb", cif = "mmcif", mmcif = "mmcif", mcif = "mmcif",
	mrc = "ccp4", map = "ccp4", ccp4 = "ccp4",
	sdf = "sdf", sd = "sdf", mol = "mol", mol2 = "mol2", pdbqt = "pdbqt",
}

local function basename(path: string): string
	return string.match(path, "[^/]+$") or path
end

-- How a file loads: Mol* command, format and label, or nil when unsupported.
local function fileConfig(path: string): { command: string, format: string, label: string, gz: boolean }?
	local name = basename(path)
	local gz = string.sub(string.lower(name), -3) == ".gz"
	local base = if gz then string.sub(name, 1, -4) else name
	local stem, ext = string.match(base, "^(.+)%.([%w]+)$")
	if ext == nil then
		return nil
	end
	ext = string.lower(ext)
	if ext == "cmm" then
		return { command = "loadMarkers", format = "cmm", label = stem :: string, gz = gz }
	end
	local format = FORMATS[ext]
	if format == nil then
		return nil
	end
	local command = if format == "ccp4" then "loadVolume" else "loadStructure"
	return { command = command, format = format, label = stem :: string, gz = gz }
end

type State = {
	cx: BlockCx,
	port: number?,
	token: string?, -- server auth token for /api/* and /file
	status: string, -- "starting" | "up" | "down"
	ready: boolean,
	viewerPage: string, -- "studio" | "classic", shown in the embedded web view
	nonce: number, -- bumped to reload the embedded page
	objects: { any },
	events: { any },
	files: { any },
	draft: string,
	cursor: number,
}
-- UTF-16-aware splice for the native `edit` events (offsets are UTF-16).
local function u16offset(text: string, u16: number): number
	local i, count = 1, 0
	while i <= #text and count < u16 do
		local b = string.byte(text, i)
		i += if b < 0x80 then 1 elseif b < 0xE0 then 2 elseif b < 0xF0 then 3 else 4
		count += if b >= 0xF0 then 2 else 1
	end
	return i
end

local function splice16(text: string, from: number, to: number, insert: string): string
	local a, b = u16offset(text, from), u16offset(text, to)
	return string.sub(text, 1, a - 1) .. insert .. string.sub(text, b)
end

local function paneAlive(pane: number): boolean
	for _, p in tern.pane.list() do
		if p.pane == pane then
			return true
		end
	end
	return false
end

local function api(state: State, path: string, opts: { [string]: any }?, cb: (FetchResult) -> ())
	if state.port == nil then
		return
	end
	-- The daemon always dials loopback; only the pane URL uses the LAN addr.
	local o = opts or {}
	local headers = o.headers or {}
	headers["x-bioviewer-token"] = state.token or ""
	o.headers = headers
	tern.fetch("http://127.0.0.1:" .. state.port .. path, o, function(r)
		if paneAlive(state.cx.pane) then
			cb(r)
		end
	end)
end

local function apiPost(state: State, path: string, body: any)
	api(state, path, {
		method = "POST",
		headers = { ["Content-Type"] = "application/json" },
		body = tern.json.encode(body),
	}, function() end)
end

-- Enqueues one file load with the server; the viewer picks it up when it
-- polls, so it works before the browser pane exists.
local function queueFile(state: State, path: string)
	local cfg = fileConfig(path)
	if cfg == nil then
		state.cx:toast("error", "Unsupported file", basename(path))
		return
	end
	apiPost(state, "/api/load", {
		command = "loadFile",
		path = path,
		loadCommand = cfg.command,
		format = cfg.format,
		label = cfg.label,
		isCompressed = cfg.gz,
	})
end

local function trackFile(state: State, path: string)
	for _, f in state.files do
		if f.path == path then
			return
		end
	end
	table.insert(state.files, { path = path, label = basename(path) })
end

-- The embedded viewer page. Tern draws it in the window's web engine; for a
-- program on a remote host it loads this loopback address through that host,
-- so the page and its relative fetches never leave the source machine's link.
local function viewerUrl(state: State): string?
	local port, token = state.port, state.token
	if port == nil or token == nil then
		return nil
	end
	local path = if state.viewerPage == "classic" then "/classic" else "/"
	return "http://127.0.0.1:" .. tostring(port) .. path .. "?token=" .. token .. "&reload=" .. tostring(state.nonce)
end

local function startServer(state: State)
	state.status = "starting"
	runtime.launch({ mode = "serve" }, function(r)
		if not paneAlive(state.cx.pane) then
			return
		end
		if r.status ~= 0 then
			state.status = "down"
			state.cx:toast("error", "Could not start the viewer server", r.stderr)
		else
			local endpoint = tern.json.decode(r.stdout)
			state.port = endpoint.port
			state.token = endpoint.token
			state.status = "up"
			state.nonce += 1
			tern.kv.set(KV_PORT, tern.json.encode(endpoint))
			for _, f in state.files do
				queueFile(state, f.path)
			end
		end
		state.cx:render()
	end)
end

-- Submits the input draft: a path, or `pdb|af|emdb` + an accession.
local function submit(state: State)
	local text = string.gsub(state.draft, "^%s*(.-)%s*$", "%1")
	if text == "" then
		return
	end
	state.draft, state.cursor = "", 0

	local word, rest = string.match(text, "^(%a+)%s+(.+)$")
	word = word and string.lower(word)
	if word == "pdb" and rest then
		apiPost(state, "/api/load", { command = "loadPdb", accession = rest })
	elseif (word == "af" or word == "alphafold") and rest then
		apiPost(state, "/api/load", { command = "loadAlphaFoldDb", accession = rest })
	elseif (word == "emdb" or word == "emd") and rest then
		apiPost(state, "/api/load", { command = "loadEmdb", accession = rest })
	else
		local path = text
		if string.sub(path, 1, 1) ~= "/" then
			path = (state.cx.cwd or "") .. "/" .. path
		end
		if not tern.fs.exists(path) then
			state.cx:toast("error", "No such file", path)
			return
		end
		trackFile(state, path)
		queueFile(state, path)
	end
end

local function poll(state: State)
	if not paneAlive(state.cx.pane) then
		return
	end
	api(state, "/api/state", {}, function(r)
		if not paneAlive(state.cx.pane) then
			return
		end
		if r.error or r.status ~= 200 then
			if state.status == "up" then
				state.status = "down"
			end
		else
			local s = tern.json.decode(r.body)
			state.status = "up"
			state.ready = s.ready == true
			state.objects = s.objects or {}
			state.events = s.events or {}
		end
		state.cx:render()
	end)
	tern.timer(POLL_MS, function()
		poll(state)
	end)
end

local function btn(text: string, act: string, variant: string): Node
	return ui.node("button", { text = text, variant = variant, actions = { click = act } })
end

local viewer: BlockDef<State> = {
	font = "sans",
	features = { "edit" },

	init = function(cx, args, saved)
		local viewerPage = "studio"
		if type(saved) == "table" and saved.page == "classic" then
			viewerPage = "classic"
		end
		local state: State = {
			cx = cx,
			port = nil,
			status = "down",
			ready = false,
			viewerPage = viewerPage,
			nonce = 0,
			objects = {},
			events = {},
			files = {},
			draft = "",
			cursor = 0,
		}
		if type(saved) == "table" and type(saved.files) == "table" then
			for _, f in saved.files do
				if type(f) == "table" and type(f.path) == "string" then
					table.insert(state.files, { path = f.path, label = f.label or basename(f.path) })
				end
			end
		end
		for _, path in args do
			if tern.fs.exists(path) then
				trackFile(state, path)
			end
		end

		-- Reuse a live loopback server after plugin or daemon reload.
		local kv = tern.kv.get(KV_PORT)
		local reused = type(kv) == "string" and tern.json.decode(kv) or nil
		if type(reused) == "table" and type(reused.port) == "number" and type(reused.token) == "string" then
			state.port = reused.port
			state.token = reused.token
			state.status = "starting"
			api(state, "/api/ping", { timeout_ms = 2000 }, function(r)
				if not paneAlive(cx.pane) then
					return
				end
				if r.error == nil and r.status == 200 then
					state.status = "up"
					for _, f in state.files do
						queueFile(state, f.path)
					end
				else
					startServer(state)
				end
				cx:render()
			end)
		else
			startServer(state)
		end

		tern.timer(POLL_MS, function()
			poll(state)
		end)
		return state
	end,

	save = function(state)
		local files = tern.json.array()
		for _, f in state.files do
			table.insert(files, { path = f.path, label = f.label })
		end
		return { files = files, page = state.viewerPage }
	end,

	title = function(state)
		if #state.files == 1 then
			return "BioViewer · " .. state.files[1].label
		end
		return nil :: any
	end,

	key = function(state, key)
		if key.name == "enter" then
			submit(state)
			return true
		end
		if key.name == "escape" and state.draft ~= "" then
			state.draft, state.cursor = "", 0
			return true
		end
		return false
	end,

	event = function(state, ev)
		if ev.ev == "edit" and ev.id == "dock.path" then
			state.draft = splice16(state.draft, ev.from or 0, ev.to or 0, ev.text or "")
			state.cursor = ev.cursor or 0
		elseif ev.ev == "action" then
			if ev.act == "studio" then
				state.viewerPage = "studio"
				state.nonce += 1
			elseif ev.act == "classic" then
				state.viewerPage = "classic"
				state.nonce += 1
			elseif ev.act == "reload" then
				state.nonce += 1
			elseif ev.act == "restart" then
				startServer(state)
			elseif ev.act == "submit" then
				submit(state)
			end
		end
	end,

	view = function(state, _cx)
		local children = {}

		-- Head row: server status and the viewer controls.
		local statusTone, statusText = "error", "server down"
		if state.status == "up" then
			statusTone = if state.ready then "success" else "pending"
			statusText = if state.ready then "viewer ready" else "server up · waiting for viewer"
		elseif state.status == "starting" then
			statusTone, statusText = "pending", "starting server"
		end
		table.insert(children, ui.row({
			ui.node("icon", { name = "box", tone = "accent" }),
			ui.text({ ui.span("BioViewer", "strong") }),
			ui.badge(statusText, statusTone),
			ui.node("col", { grow = 1 }),
			btn("Studio", "studio", if state.viewerPage == "studio" then "primary" else "quiet"),
			btn("Classic", "classic", if state.viewerPage == "classic" then "primary" else "quiet"),
			btn("Reload", "reload", "quiet"),
			btn("Restart server", "restart", "quiet"),
		}))

		-- The viewer itself. Tern renders this page in the window's web engine;
		-- on a remote host the loopback URL and every relative fetch load from
		-- the source machine over its link.
		local url = viewerUrl(state)
		if url ~= nil and state.status ~= "down" then
			table.insert(children, ui.node("web", {
				key = "viewer-" .. state.viewerPage .. "-" .. tostring(state.port) .. "-" .. tostring(state.nonce),
				url = url,
				title = "BioViewer viewer",
				h = "45vh",
			}))
		end

		-- Objects the viewer reports, or the files queued for it.
		if #state.objects > 0 then
			local rows = {}
			for i, o in state.objects do
				local ot = o :: any
				local label = if type(ot) == "table" then tostring(ot.label) else tostring(ot)
				local kind = if type(ot) == "table" and ot.kind ~= nil then tostring(ot.kind) else ""
				table.insert(rows, { id = "o" .. i, cells = { { label }, { badge = { text = kind, tone = "muted" } } } } :: any)
			end
			table.insert(children, ui.card("Objects", {
				ui.table(
					{ { id = "name", head = "Object", grow = 1 }, ({ id = "kind", head = "Kind" } :: any) },
					rows
				),
			}))
		elseif #state.files > 0 then
			local rows = {}
			for i, f in state.files do
				table.insert(rows, { id = "f" .. i, cells = { { (f :: any).label }, { badge = { text = "queued", tone = "pending" } } } } :: any)
			end
			table.insert(children, ui.card("Queued files", {
				ui.table({ { id = "name", head = "File", grow = 1 }, ({ id = "st", head = "State" } :: any) }, rows),
			}))
		else
			table.insert(children, ui.node("empty", {
				icon = "box",
				title = "Nothing loaded",
				text = "Open a .pdb/.cif/.mrc/.sdf/.cmm file, or type `pdb 6giq`, `af P69905`, `emdb 1832` below.",
			}))
		end

		-- Recent viewer events.
		if #state.events > 0 then
			local log = {}
			local from = math.max(1, #state.events - 7)
			for i = from, #state.events do
				local e = state.events[i]
				local tone = if e.level == "error" then "error" else "muted"
				table.insert(log, ui.text({ ui.span("· ", tone), ui.span(tostring(e.text), tone) }))
			end
			table.insert(children, ui.node("scroll", { max = { h = "8lines" } }, log))
		end

		return {
			main = ui.col(children),
			dock = ui.col({
				ui.row({
					ui.node("input", {
						key = "path",
						text = state.draft,
						cursor = state.cursor,
						placeholder = "path to a structure file, or `pdb 6giq` · `af P69905` · `emdb 1832`",
						variant = "field",
						prompt = { ui.span("❯ ", "accent") },
						grow = 1,
					}),
					btn("Load", "submit", "primary"),
				}),
				ui.text({ ui.span("Enter loads · Studio/Classic switch the viewer · Esc clears", "muted") }),
			}),
		}
	end,
}

tern.block.define("viewer", viewer)
