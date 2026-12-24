--!strict
local formats: { [string]: boolean } = {
	pdb = true, ent = true, cif = true, mmcif = true, mcif = true, bcif = true,
	gro = true, xyz = true, pqr = true,
	mrc = true, map = true, ccp4 = true,
	dsn6 = true, brix = true, cube = true, cub = true, dx = true, dscif = true,
	mtz = true, sfcif = true, sf = true,
	sdf = true, sd = true, mol = true, mol2 = true, pdbqt = true,
	cmm = true, pse = true,
}

local function supported(path: string): boolean
	local name = string.lower(string.match(path, "[^/]+$") or path)
	if string.sub(name, -3) == ".gz" then name = string.sub(name, 1, -4) end
	local extension = string.match(name, "^.+%.([%w]+)$")
	return extension ~= nil and formats[extension] == true
end

return { supported = supported }
