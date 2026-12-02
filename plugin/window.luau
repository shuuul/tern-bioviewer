--!strict
local formats = require("./formats")

tern.route.open(function(req: OpenRequest, _cx: WindowCx): RouteDecision?
	if req.how == "preview" or req.how == "replace" or req.line ~= nil then return nil end
	if formats.supported(req.path) then
		return { block = "bioviewer.viewer", args = { req.path } }
	end
	return nil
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
