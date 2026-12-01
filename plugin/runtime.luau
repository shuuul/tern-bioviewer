--!strict
-- The installed bundle keeps server/ beside the entries; a linked checkout
-- keeps it one directory above plugin/.
local root = if tern.fs.exists(tern.plugin.dir .. "/server/launch.mjs")
	then tern.plugin.dir else tern.plugin.dir .. "/.."

local function nodeExecutable(): string
	local configured = tern.getenv("BIOVIEWER_NODE")
	if configured and configured ~= "" then return configured end
	local nodePath = tern.plugin.dir .. "/node.path"
	if tern.fs.exists(nodePath) then
		local installed = string.gsub(tern.fs.read(nodePath), "%s+$", "")
		if tern.fs.exists(installed) then return installed end
	end
	for dir in string.gmatch(tern.getenv("PATH") or "", "[^:]+") do
		if tern.fs.exists(dir .. "/node") then return dir .. "/node" end
	end
	-- Desktop apps can inherit launchd's minimal PATH instead of the shell's.
	local home = tern.getenv("HOME") or ""
	for _, path in {
		home .. "/.local/bin/node",
		"/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node",
	} do
		if tern.fs.exists(path) then return path end
	end
	return "node"
end

local function launch(config: { [string]: any }, cb: (ProcessResult, WindowCx?) -> ())
	config.dataDir = tern.plugin.data
	tern.process.run({ nodeExecutable(), root .. "/server/launch.mjs" }, {
		stdin = tern.json.encode(config),
		timeout_ms = 25000,
	}, cb)
end

return { launch = launch }
