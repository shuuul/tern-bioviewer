const { existsSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const LICENSE = /^(?:license|licence|copying)(?:\.[a-z]+)?$/i;
const NOTICE = /^(?:notice|copyright(?:notice)?)(?:\.[a-z]+)?$/i;

function writeThirdPartyNotices(metafile, root, dist) {
  const directories = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput === 0) continue;
      const match = input.match(/^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//);
      if (match) directories.add(resolve(root, match[1]));
    }
  }
  if (directories.size === 0) throw new Error("No bundled dependencies found for the viewer");

  const notices = [];
  for (const directory of [...directories].sort()) {
    const { name, version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const texts = new Set();
    let foundLicense = false;
    for (const location of [directory, join(directory, "dist")]) {
      if (!existsSync(location)) continue;
      for (const file of readdirSync(location, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!file.isFile() || (!LICENSE.test(file.name) && !NOTICE.test(file.name))) continue;
        const contents = readFileSync(join(location, file.name), "utf8").trim();
        if (!contents) throw new Error("Empty notice for " + name + ": " + file.name);
        if (LICENSE.test(file.name)) foundLicense = true;
        texts.add(contents);
      }
    }
    if (!foundLicense) throw new Error("No license found for " + name + "@" + version);
    notices.push(name + "@" + version + "\n\n" + [...texts].join("\n\n"));
  }
  writeFileSync(join(dist, "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n---\n\n") + "\n");
}

module.exports = { writeThirdPartyNotices };
