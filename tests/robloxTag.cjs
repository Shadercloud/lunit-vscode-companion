// @Tag("Roblox"), the name Lunit's docs use, is @Tag("Studio") to the
// generated Luau: left out under Lune by source, class metadata and method
// metadata, and kept by the Studio scripts (which leave out "Lune").
//
// Driven from runLuau.cjs because it needs Lune on PATH (or LUNE_EXE).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildLuauTestFilterHelpers } = require('../out/luauTestFilterTemplate');

const CHECKS = `
local function class(classTags, methodTags)
	return {
		["lunit:class"] = { tags = classTags },
		["lunit:method:test"] = {
			tagged = { options = { isTest = true, tags = methodTags } },
			plain = { options = { isTest = true } },
		},
	}
end
local function source(tag)
	return 'do\\n\\tX = Tag("' .. tag .. '")(X) or X\\nend\\nreturn X'
end
for _, tag in { "Roblox", "roblox", "Studio" } do
	assert(lunitSourceHasClassTag(source(tag)) == EXCLUDED, "source: " .. tag)
	local run, classLeftOut = lunitFilterClass(class({ tag }), "X")
	assert(run == not EXCLUDED and classLeftOut == EXCLUDED, "class: " .. tag)
	local cls = class({}, { tag })
	local _, _, testsLeftOut = lunitFilterClass(cls, "X")
	assert(testsLeftOut == (if EXCLUDED then 1 else 0), "method: " .. tag)
	assert((cls["lunit:method:test"].tagged == nil) == EXCLUDED, "method kept: " .. tag)
	assert(cls["lunit:method:test"].plain ~= nil, "untagged test kept: " .. tag)
end
assert(not lunitSourceHasClassTag(source("RobloxApi")), "only the whole tag matches")
`;

module.exports = function runRobloxTagChecks(scriptDir) {
	for (const [excludedTag, excluded] of [['Studio', true], ['Lune', false], [undefined, false]]) {
		const file = path.join(scriptDir, `roblox-tag-${excludedTag}.luau`);
		fs.writeFileSync(file, `local task = require("@lune/task")\n${buildLuauTestFilterHelpers(excludedTag)}\nlocal EXCLUDED = ${excluded}\n${CHECKS}`);
		const result = spawnSync(process.env.LUNE_EXE || 'lune', ['run', file], { encoding: 'utf8' });
		if (result.error) { throw result.error; }
		assert.equal(result.status, 0, `excluding ${excludedTag}:\n${result.stdout}${result.stderr}`);
	}
	console.log('Roblox tag checks passed');
};
