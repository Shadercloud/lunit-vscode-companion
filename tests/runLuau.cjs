// Runs every check that needs Lune on PATH (or LUNE_EXE): the Studio
// live-sync and plugin scripts, the slow-tag filter, the standalone Studio
// place for a game project (which also needs Rojo on PATH, or ROJO_EXE), then
// the Lune profile against the game fixture and the package fixture.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildStudioPluginScript } = require('../out/studioPluginTemplate');
const { buildLiveSyncJobScript } = require('../out/liveSyncScriptTemplate');
const { buildLuauStudioHealthHelpers } = require('../out/luauStudioHealthTemplate');

async function main() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunit-regression-'));
	try {
		const script = path.join(dir, 'job.luau');
		fs.writeFileSync(script, buildLiveSyncJobScript());
		const plugin = path.join(dir, 'plugin.luau');
		fs.writeFileSync(plugin, buildStudioPluginScript(34873));
		const debugPlugin = path.join(dir, 'plugin-debug.luau');
		fs.writeFileSync(debugPlugin, buildStudioPluginScript(34873, true));
		const result = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/liveSync.luau', script, plugin], { stdio: 'inherit' });
		if (result.error) throw result.error;
		if (result.status !== 0) return result.status ?? 1;
		const hangLoad = path.join(dir, 'job-hang-load.luau');
		fs.writeFileSync(hangLoad, buildLiveSyncJobScript({ loadTimeoutSeconds: 0.5, slowTestWarningSeconds: 0.2 }));
		const hangClass = path.join(dir, 'job-hang-class.luau');
		fs.writeFileSync(hangClass, buildLiveSyncJobScript({ deadlineSeconds: 1, selectedModules: ['hang.test', 'plain.test'] }));
		const hang = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/liveSyncHang.luau', hangLoad, hangClass], { stdio: 'inherit', timeout: 60000 });
		if (hang.error) throw hang.error;
		if (hang.status !== 0) return hang.status ?? 1;
		const tasksJob = path.join(dir, 'job-tasks.luau');
		fs.writeFileSync(tasksJob, buildLiveSyncJobScript({ testTimeoutSeconds: 0.5 }));
		const tasks = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/liveSyncTasks.luau', tasksJob], { stdio: 'inherit', timeout: 60000 });
		if (tasks.error) throw tasks.error;
		if (tasks.status !== 0) return tasks.status ?? 1;
		const all = { modules: true, threads: 'on', renderSteps: true, failOnLeak: false };
		const reclaimJobs = [
			{ reclaim: { ...all, instances: 'destroy' }, memoryLogEveryTests: 2 },
			{ reclaim: { ...all, instances: 'report', failOnLeak: true } },
			{},
			{ reclaim: { ...all, threads: 'report', instances: 'destroy' } },
		].map((options, index) => {
			const file = path.join(dir, `job-reclaim-${index}.luau`);
			fs.writeFileSync(file, buildLiveSyncJobScript(options));
			return file;
		});
		const reclaim = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/liveSyncReclaim.luau', ...reclaimJobs], { stdio: 'inherit', timeout: 60000 });
		if (reclaim.error) throw reclaim.error;
		if (reclaim.status !== 0) return reclaim.status ?? 1;
		const healthCheck = path.join(dir, 'health-check.luau');
		fs.writeFileSync(healthCheck, buildLuauStudioHealthHelpers(0.3) + '\nreturn lunitStudioHealth\n');
		const healthJobs = [
			{ healthCheck: 'failures' },
			{ healthCheck: 'always', reclaim: { ...all, instances: 'report' } },
			{},
		].map((options, index) => {
			const file = path.join(dir, `job-health-${index}.luau`);
			fs.writeFileSync(file, buildLiveSyncJobScript(options));
			return file;
		});
		const health = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/studioHealth.luau', healthCheck, ...healthJobs], { stdio: 'inherit', timeout: 120000 });
		if (health.error) throw health.error;
		if (health.status !== 0) return health.status ?? 1;
		for (const scenario of ['', 'cancel-startup', 'slow-unused-ports', 'remembered-workspace', 'remembered-unavailable', 'panel-layout-owned', 'quiet-startup', 'abandon-hung-job', 'busy-job', 'stale-stamp', 'fresh-stamp', 'reserved-ip']) {
			const selection = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/pluginSelection.luau', plugin, scenario], { stdio: 'inherit' });
			if (selection.error) throw selection.error;
			if (selection.status !== 0) return selection.status ?? 1;
		}
		const debugRun = spawnSync(process.env.LUNE_EXE || 'lune', ['run', 'tests/pluginSelection.luau', debugPlugin, 'debug-startup'], { stdio: 'inherit' });
		if (debugRun.error) throw debugRun.error;
		if (debugRun.status !== 0) return debugRun.status ?? 1;
		require('./slowFilter.cjs')(dir);
		require('./robloxTag.cjs')(dir);
		require('./studioTags.cjs')(dir);
		await require('./studioGame.cjs')(dir);
		await require('./luneGame.cjs')(dir);
		await require('./luneParallel.cjs')(dir);
		require('./luneCli.cjs')(dir);
		return 0;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(err) => {
		console.error(err);
		process.exitCode = 1;
	},
);
