--!strict
-- The window half: supported structure/map/marker files open in the
-- BioViewer block instead of the text editor, and palette commands expose
-- the same entry points the VS Code extension had.

local FORMATS: { [string]: boolean } = {
	pdb = true, ent = true, cif = true, mmcif = true, mcif = true,
	mrc = true, map = true, ccp4 = true,
	sdf = true, sd = true, mol = true, mol2 = true, pdbqt = true,
	cmm = true,
}

-- Whether `name` is a supported file, `.gz` suffix included.
local function supported(name: string): boolean
	local base = name
	if string.sub(string.lower(base), -3) == ".gz" then
		base = string.sub(base, 1, -4)
	end
	local ext = string.match(base, "%.([%w]+)$")
	return ext ~= nil and FORMATS[string.lower(ext)] == true
end

local ROUTE_KEY = "route_files"

-- Off when the user toggled it; `tern.kv` is shared by every window.
local function routing(): boolean
	return tern.kv.get(ROUTE_KEY) ~= false
end

-- Files opened the way the VS Code extension owned them: explorer clicks,
-- palette opens, drops onto the window, terminal links and `tern open`.
-- A preview or a "replace" open is someone asking for the text editor.
local function claims(req: OpenRequest): boolean
	if not routing() then
		return false
	end
	if req.how == "preview" or req.how == "replace" or req.line ~= nil then
		return false
	end
	local name = string.match(req.path, "[^/]+$") or req.path
	return supported(name)
end

tern.route.open(function(req: OpenRequest, cx: WindowCx): RouteDecision?
	-- TODO debug: prove the handler sees the open at all.
	tern.kv.set("last_route", string.format("%s %s %s", tostring(req.path), tostring(req.how), tostring(req.origin)))
	if claims(req) then
		cx:toast("info", "BioViewer claiming " .. tostring(req.path))
		return { block = "bioviewer.viewer", args = { req.path } }
	end
	return nil
end)

tern.command({
	id = "open",
	title = "BioViewer: Open",
	icon = "box",
	run = function(cx: WindowCx)
		cx:new_block("bioviewer.viewer", {}, "beside")
	end,
})

tern.command({
	id = "toggle_route",
	title = "BioViewer: Toggle structure files opening in BioViewer",
	icon = "box",
	run = function(cx: WindowCx)
		local on = not routing()
		tern.kv.set(ROUTE_KEY, on)
		if on then
			cx:toast("success", "Structure files open in BioViewer")
		else
			cx:toast("info", "Structure files open in the editor", "Open with › BioViewer still works")
		end
	end,
})
