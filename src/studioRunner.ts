import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CancelSignal } from './cancelSignal';
import { buildStudioBootstrapScript } from './bootstrapTemplate';
import { LunitConfig, resolveBuildPlaceCommand } from './config';
import { detectStudioProject, describeStudioProjectRemedy, StudioProjectDetection } from './studioProjectKind';
import { LiveSyncBridge, LiveSyncReleasedError } from './liveSyncBridge';
import { buildLiveSyncJobScript, moduleNameForTestFile } from './liveSyncScriptTemplate';
import { SlowTestFilter, TestSelection } from './luauTestFilterTemplate';
import { RunOutcome } from './luneRunner';
import { runCommand } from './processRunner';
import { EnvironmentProblem, HealthCheck, LiveEvent, parseHealthLines, parseLibraryThreadLines, parseLiveLine, parseResultLines, STALE_MARKER } from './resultProtocol';
import { chooseStudio, describeRouting, modulesForFiles, readLatestBuildStamp, workspaceKeyFor, writeBuildStamp } from './studioRouting';
import { isRojoServeRunning } from './rojoDetect';
import { describeToolFailure } from './toolDiagnostics';
import { buildStudioProjectFile, parsePackageName } from './studioProjectTemplate';
import { buildStudioPluginScript, STUDIO_PLUGIN_REVISION, STUDIO_PLUGIN_REVISION_PREFIX } from './studioPluginTemplate';

const RBXTS_INCLUDE_RELATIVE = path.join('node_modules', 'roblox-ts', 'include');
const NODE_MODULES_RELATIVE = 'node_modules';

function toForwardSlashes(p: string): string {
	return p.split(path.sep).join('/');
}

/** Recursively checks (with early exit) whether a directory contains any .lua/.luau file. */
function containsLuauFile(dir: string): boolean {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (containsLuauFile(full)) {
				return true;
			}
		} else if (/\.luau?$/i.test(entry.name)) {
			return true;
		}
	}
	return false;
}

/**
 * Whether this workspace folder has its own Rojo project file at all (e.g.
 * `default.project.json`, or any other `*.project.json` in the root -- `rojo
 * serve` accepts a custom name as an explicit argument). Used to gate the
 * live-sync path: a connected Studio plugin only means *some* project is
 * currently synced into that Studio instance -- not necessarily this one
 * (e.g. this package has no project file of its own, common for a library
 * normally embedded in a larger dev workspace's own Rojo tree, opened here
 * standalone with Studio left over from a previous session). Without a
 * project file, `rojo serve` has nothing here to serve, so live-sync would
 * just run tests against whatever's currently synced -- possibly nothing to
 * do with this project -- instead of this project's actual code.
 */
function hasRojoProjectFile(rootDir: string): boolean {
	if (fs.existsSync(path.join(rootDir, 'default.project.json'))) {
		return true;
	}
	try {
		return fs.readdirSync(rootDir).some((name) => name.endsWith('.project.json'));
	} catch {
		return false;
	}
}

/**
 * Every "@scope" directory directly under node_modules that actually
 * contains Luau content -- not just @rbxts. A dependency's own internals can
 * be published under a different scope (e.g. @rbxts/react pulls in
 * react-lua's internals under @rbxts-js), and missing one doesn't error, it
 * hangs forever on a WaitForChild that never resolves.
 *
 * Each scope is synced with one wholesale `$path` (not flattened
 * package-by-package): react-lua's packages ship their own nested
 * `default.project.json` (e.g. `{"name": "React", "tree": {"$path": "src"}}`),
 * and Rojo's automatic nested-project discovery renames each resulting
 * instance to that project's own `name` field -- `react-reconciler` becomes
 * `ReactReconciler`, etc. That's not a side effect to route around: hand-written
 * compatibility shims in this ecosystem (e.g. `@rbxts/react/src/init.lua`,
 * which does `script.Parent.Parent:WaitForChild("@rbxts-js").React`) are
 * *written expecting* exactly that renamed, PascalCase layout. An earlier
 * version of this function flattened each package to its resolved content
 * directory specifically to avoid this rename, which fixed a Rojo build
 * failure but broke that cross-scope reference in exchange -- confirmed by
 * a real Studio run ("React is not a valid member of Folder ...@rbxts-js").
 * The actual cause of the build failure was never the rename at all: it was
 * syncing @roblox-ts (pure JS/TS compiler tooling, no default.project.json,
 * but its own deeply nested node_modules, 1000+ files) wholesale, which is
 * exactly what the Luau-content filter below already excludes on its own.
 */
function findNodeModuleScopes(cwd: string): string[] {
	const nodeModulesDir = path.join(cwd, NODE_MODULES_RELATIVE);
	try {
		return fs
			.readdirSync(nodeModulesDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.startsWith('@'))
			.map((entry) => entry.name)
			.filter((scope) => containsLuauFile(path.join(nodeModulesDir, scope)));
	} catch {
		return [];
	}
}

/**
 * Auto-detects the newest installed RobloxStudioBeta.exe under
 * %LOCALAPPDATA%\\Roblox\\Versions when the user hasn't configured
 * lunit.studio.executablePath explicitly. Windows only; other platforms
 * must set the path manually.
 */
export function findStudioExecutable(configuredPath: string): string | undefined {
	if (configuredPath.trim().length > 0) {
		return configuredPath;
	}
	if (process.platform !== 'win32') {
		return undefined;
	}
	const versionsDir = path.join(os.homedir(), 'AppData', 'Local', 'Roblox', 'Versions');
	if (!fs.existsSync(versionsDir)) {
		return undefined;
	}
	let candidates: string[];
	try {
		candidates = fs.readdirSync(versionsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(versionsDir, entry.name, 'RobloxStudioBeta.exe'))
			.filter((exe) => fs.existsSync(exe));
	} catch {
		return undefined;
	}
	if (candidates.length === 0) {
		return undefined;
	}
	candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
	return candidates[0];
}

const PLUGIN_FILE_NAME = 'LunitStudioBridge.lua';
/** Written by an earlier version of installStudioPlugin; cleaned up on (re)install now that the icon comes from Studio's own bundle instead. */
const STALE_PLUGIN_ICON_FILE_NAME = 'LunitStudioBridgeIcon.png';

/**
 * Roblox Studio auto-loads any script dropped directly in this folder as a
 * plugin on startup -- no packaging/publishing step needed. Windows and
 * macOS only; other platforms need a manual install (there's no standard
 * location to guess).
 */
function getStudioPluginsDir(): string | undefined {
	if (process.platform === 'win32') {
		return path.join(os.homedir(), 'AppData', 'Local', 'Roblox', 'Plugins');
	}
	if (process.platform === 'darwin') {
		return path.join(os.homedir(), 'Documents', 'Roblox', 'Plugins');
	}
	return undefined;
}

/** Whether the companion Studio plugin has already been installed on this machine. */
export function isStudioPluginInstalled(): boolean {
	const pluginsDir = getStudioPluginsDir();
	return pluginsDir !== undefined && fs.existsSync(path.join(pluginsDir, PLUGIN_FILE_NAME));
}

export type InstallPluginResult = { installedPath: string } | { error: string };

/** Regenerates and (re)installs the companion Studio plugin -- see studioPluginTemplate.ts. */
export function installStudioPlugin(port: number, debug = false): InstallPluginResult {
	const pluginsDir = getStudioPluginsDir();
	if (!pluginsDir) {
		return {
			error: `Automatic install isn't supported on ${process.platform}. Copy the plugin file manually into Roblox Studio's Plugins folder.`,
		};
	}
	try {
		fs.mkdirSync(pluginsDir, { recursive: true });
		fs.rmSync(path.join(pluginsDir, STALE_PLUGIN_ICON_FILE_NAME), { force: true });
		const pluginPath = path.join(pluginsDir, PLUGIN_FILE_NAME);
		fs.writeFileSync(pluginPath, buildStudioPluginScript(port, debug), 'utf8');
		return { installedPath: pluginPath };
	} catch (err) {
		return { error: `Failed to write the plugin file: ${String(err)}` };
	}
}

/** What an installed plugin file says about itself; revision 0 is a plugin from before the stamp. */
export function readInstalledPluginSettings(text: string): { revision: number; port?: number; debug?: boolean } {
	const revision = new RegExp(`^${STUDIO_PLUGIN_REVISION_PREFIX}(\\d+)\\s*$`, 'm').exec(text);
	const port = /^local BASE_PORT = (\d+)\s*$/m.exec(text);
	const debug = /^local DEBUG = (true|false)\s*$/m.exec(text);
	return {
		revision: revision ? Number(revision[1]) : 0,
		port: port ? Number(port[1]) : undefined,
		debug: debug ? debug[1] === 'true' : undefined,
	};
}

export type PluginUpdateResult = { updated: false } | { updated: true; installedPath: string } | { error: string };

/**
 * Rewrites an installed plugin older than STUDIO_PLUGIN_REVISION, keeping the
 * port and debug value it was installed with (the defaults apply only when it
 * names none). Does nothing when no plugin is installed, or it is current.
 */
export function updateOutdatedStudioPlugin(defaultPort: number, defaultDebug = false): PluginUpdateResult {
	const pluginsDir = getStudioPluginsDir();
	if (!pluginsDir) { return { updated: false }; }
	let text: string;
	try {
		text = fs.readFileSync(path.join(pluginsDir, PLUGIN_FILE_NAME), 'utf8');
	} catch {
		return { updated: false };
	}
	const installed = readInstalledPluginSettings(text);
	if (installed.revision >= STUDIO_PLUGIN_REVISION) { return { updated: false }; }
	const result = installStudioPlugin(installed.port ?? defaultPort, installed.debug ?? defaultDebug);
	return 'error' in result ? result : { updated: true, installedPath: result.installedPath };
}

interface PackageJson {
	name?: string;
}

interface NestedTestPackage {
	scope: string;
	name: string;
	outDirPath: string;
}

/**
 * Finds every OTHER directory in the workspace, besides the top-level
 * `config.outDir` itself, literally named the same as it (default "out")
 * and actually containing compiled Luau -- i.e. every nested roblox-ts
 * package with its own independent tsconfig.json/outDir, embedded somewhere
 * in a larger dev workspace (the standalone-Studio-build counterpart to the
 * `lunit.testsRoot` fix for the Lune profile in config.ts -- same root
 * cause: a package's tests aren't necessarily under the workspace root's own
 * compiled output). Confirmed against a real dev workspace where the actual
 * tests lived under `Packages/<nested-package>/out`, invisible to the
 * previous single-outDir mount -- the built place had nothing under the
 * package-under-test's own node to find, silently.
 *
 * Each match's *own* package.json (its immediate parent directory) provides
 * the scope/name to mount it under, since that's what compiled code
 * importing it by name actually expects at runtime -- not necessarily its
 * folder name (e.g. a real nested package's folder was `rbxts-react-clean-ui`
 * but its package.json `name` was `@rbxts/react-clean-ui`).
 */
function findNestedTestPackages(cwd: string, outDirName: string, topLevelOutDir: string): NestedTestPackage[] {
	const found: NestedTestPackage[] = [];
	const seen = new Set<string>([path.resolve(topLevelOutDir)]);

	function walk(dir: string): void {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
				continue;
			}
			const full = path.join(dir, entry.name);
			if (entry.name === outDirName) {
				const resolved = path.resolve(full);
				if (!seen.has(resolved) && containsLuauFile(full)) {
					seen.add(resolved);
					const pkgName = readPackageName(dir);
					const parsed = parsePackageName(pkgName);
					if (parsed.name) {
						found.push({ scope: parsed.scope, name: parsed.name, outDirPath: toForwardSlashes(full) });
					}
				}
				continue; // don't descend into a matched "out" dir looking for more
			}
			walk(full);
		}
	}

	walk(cwd);
	return found;
}

function readPackageName(cwd: string): string {
	const pkgPath = path.join(cwd, 'package.json');
	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as PackageJson;
		if (pkg.name) {
			return pkg.name;
		}
	} catch {
		// fall through
	}
	return path.basename(cwd);
}

/**
 * Which Rojo project the standalone Studio place is built from -- the
 * project's own for a roblox-ts game project, the generated package layout
 * otherwise. See studioProjectKind.ts for the rules and the reason.
 */
export function detectStudioProjectFor(config: LunitConfig): StudioProjectDetection {
	return detectStudioProject({
		workspaceRoot: config.workspaceRoot,
		outDir: config.outDir,
		compileCommand: config.compileCommand,
		configuredProjectFile: config.studio.rojoProject,
		luneProjectFile: config.lune.projectFile,
	});
}

/**
 * Writes the self-contained test Rojo project (studioProjectTemplate.ts) for
 * a roblox-ts *package*, always overwritten -- see that file for why a package
 * needs no default.project.json of its own. Never used for a game project:
 * its compiled output only resolves in the tree its own Rojo file describes.
 */
export function writePackageLayoutProjectFile(config: LunitConfig): string {
	const cwd = config.workspaceRoot;
	const projectFile = config.studio.projectFile;
	fs.mkdirSync(path.dirname(projectFile), { recursive: true });

	const { scope: packageScope, name: packageName } = parsePackageName(readPackageName(cwd));

	const scopePaths = new Map<string, string>();
	for (const scope of findNodeModuleScopes(cwd)) {
		scopePaths.set(scope, toForwardSlashes(path.join(cwd, NODE_MODULES_RELATIVE, scope)));
	}

	const nestedPackages = findNestedTestPackages(cwd, path.basename(config.outDir), config.outDir);

	const projectContent = buildStudioProjectFile({
		rbxtsIncludePath: toForwardSlashes(path.join(cwd, RBXTS_INCLUDE_RELATIVE)),
		scopePaths,
		outDirPath: toForwardSlashes(config.outDir),
		packageScope,
		packageName,
		extraPackages: nestedPackages,
	});
	fs.writeFileSync(projectFile, projectContent, 'utf8');
	return projectFile;
}

/** Writes the bootstrap script (bootstrapTemplate.ts) Studio runs against the built place, always overwritten. */
export function writeStudioBootstrapScript(
	config: LunitConfig,
	layout: 'package' | 'game',
	selection?: TestSelection,
	slow?: SlowTestFilter,
): string {
	fs.mkdirSync(path.dirname(config.studio.bootstrapScript), { recursive: true });
	fs.writeFileSync(config.studio.bootstrapScript, buildStudioBootstrapScript(selection, slow, { layout }), 'utf8');
	return config.studio.bootstrapScript;
}

/**
 * Regenerates what the standalone Studio run would use: the bootstrap script
 * for the detected layout and, for a package project, the generated Rojo
 * project. `projectFile` is the Rojo project the place would be built from
 * (the project's own for a game project), or undefined when the run would
 * be blocked -- see `detection.blocked`.
 */
export function regenerateStudioFiles(
	config: LunitConfig,
	selection?: TestSelection,
	slow?: SlowTestFilter,
): { detection: StudioProjectDetection; projectFile: string | undefined; bootstrapScript: string } {
	const detection = detectStudioProjectFor(config);
	const bootstrapScript = writeStudioBootstrapScript(config, detection.kind, selection, slow);
	if (detection.kind === 'package') {
		return { detection, projectFile: writePackageLayoutProjectFile(config), bootstrapScript };
	}
	return { detection, projectFile: detection.projectFile, bootstrapScript };
}

/**
 * Compiles the project, then runs the tests inside a Roblox Studio instance
 * that's already open with this project live-synced via the consuming
 * project's own `rojo serve` -- detected via the companion Studio plugin
 * (studioPluginTemplate.ts) actively polling `bridge` -- instead of
 * building a place and launching a new Studio process. No Play mode
 * required: plugins run continuously in Edit mode too.
 */
/**
 * Live results of a Studio run (live-sync only): each test start and result as
 * Studio streams it (see liveResults.ts). `standalone` is called instead when
 * the run goes the build-and-launch way, which reports only at the end.
 */
export interface StudioLiveHooks {
	event(event: LiveEvent): void;
	standalone?(): void;
}

/** VS Code waits this much longer than the live-sync timeout for the job's own report. */
const LIVE_SYNC_REPORT_GRACE_SECONDS = 15;

/** Which connected Studio window a live-sync run goes to (see studioRouting.ts). */
export interface StudioRouting {
	/** `--studio-place`: a PlaceId or place name, for this run. Overrides lunit.studio.placeId. */
	place?: string;
	/** Files of the tests this run executes. */
	runFiles?: readonly string[];
	/** Files of every test in the workspace (the test root). */
	allFiles?: readonly string[];
	/** `--chunk-size`: overrides lunit.studio.chunkSize for this run. */
	chunkSize?: number | 'auto';
}

/**
 * With `lunit.studio.chunkSize` on "auto": a run of more tests than this is
 * split into jobs of about this many. `lunit.studio.liveSync.timeoutSeconds`
 * bounds each job, so a long run is no longer cut off by one timeout.
 */
export const AUTO_CHUNK_TESTS = 2000;

/** Pause between the jobs of a chunked run; a setting-free knob for tests. */
export const liveSyncTiming = { chunkPauseMs: 2000 };

export interface LiveSyncJobPlan {
	/** The test modules this job loads; undefined loads every one in the place (a whole, unchunked run). */
	modules?: string[];
	/** Load exactly `modules`, even none of them. */
	strict: boolean;
	tests: number;
}

/**
 * The Studio jobs a live-sync run is split into: one, unless `chunkSize` is
 * set and the run has more tests than that. Then whole test modules, in the
 * order the run lists them, go into jobs of about `chunkSize` tests each.
 * "auto" is AUTO_CHUNK_TESTS. `runFiles` names each test's file once per test.
 */
export function planLiveSyncJobs(requested: number | 'auto', runFiles: readonly string[] | undefined, selectedModules?: ReadonlySet<string>): LiveSyncJobPlan[] {
	const chunkSize = requested === 'auto' ? AUTO_CHUNK_TESTS : requested;
	const single: LiveSyncJobPlan[] = [{ modules: selectedModules ? [...selectedModules] : undefined, strict: false, tests: runFiles?.length ?? 0 }];
	if (!(chunkSize > 0) || !runFiles || runFiles.length <= chunkSize) {
		return single;
	}
	const counts = new Map<string, number>();
	for (const file of runFiles) {
		const module = moduleNameForTestFile(file);
		counts.set(module, (counts.get(module) ?? 0) + 1);
	}
	const jobs: LiveSyncJobPlan[] = [];
	let current: LiveSyncJobPlan | undefined;
	for (const [module, tests] of counts) {
		if (!current || (current.tests > 0 && current.tests + tests > chunkSize)) {
			current = { modules: [], strict: true, tests: 0 };
			jobs.push(current);
		}
		current.modules!.push(module);
		current.tests += tests;
	}
	return jobs.length > 1 ? jobs : single;
}

function failedOutcome(message: string): RunOutcome {
	return { code: 2, output: message, timedOut: false, cancelled: false, error: message };
}

async function runViaLiveSync(
	config: LunitConfig,
	bridge: LiveSyncBridge,
	token: CancelSignal,
	onOutput: (chunk: string) => void,
	selection: TestSelection | undefined,
	slow: SlowTestFilter | undefined,
	selectedFiles: readonly string[] | undefined,
	live: StudioLiveHooks | undefined,
	routing: StudioRouting,
): Promise<RunOutcome> {
	const selectedModules = selectedFiles ? new Set(selectedFiles.map(moduleNameForTestFile)) : undefined;
	onOutput(
		'[lunit] an already-open, Rojo-synced Roblox Studio instance was detected (Lunit Studio plugin connected) -- running tests there directly instead of launching a new Studio process.\n',
	);

	if (!(await isRojoServeRunning())) {
		onOutput(
			'[lunit] WARNING: no "rojo serve" was detected on this machine. Tests will still run, but against whatever code was last synced into that Studio instance -- possibly stale, or from a different project -- not necessarily your current changes. Start "rojo serve" for this project if that\'s not what you want.\n',
		);
	}

	// Pick the window before compiling, so a run with nowhere to go fails at
	// once. One window, with no place named, prints nothing new.
	const workspaceKey = workspaceKeyFor(config.workspaceRoot);
	const place = routing.place ?? (config.studio.placeId !== '' ? config.studio.placeId : undefined);
	const placeSource = routing.place !== undefined ? '--studio-place' : 'lunit.studio.placeId';
	const neededModules = modulesForFiles(routing.runFiles ?? selectedFiles);
	const studios = bridge.listStudios();
	const latestStamp = readLatestBuildStamp(config);
	const choice = chooseStudio({
		studios,
		place,
		placeSource,
		modules: neededModules,
		allModules: modulesForFiles(routing.allFiles),
		workspaceKey,
		latestStamp,
	});
	if (choice.kind === 'error') {
		const message = `[lunit] ${choice.message}`;
		onOutput(`${message}\n`);
		return failedOutcome(message);
	}
	if (choice.kind === 'chosen' && (studios.length > 1 || place !== undefined)) {
		onOutput(describeRouting(studios, choice.studio, choice.reason, workspaceKey, latestStamp));
	}

	if (!config.skipCompile) {
		onOutput(`> ${config.compileCommand}\n`);
		const compileResult = await runCommand(config.compileCommand, {
			cwd: config.workspaceRoot,
			env: config.env,
			token,
			onOutput,
		});
		if (compileResult.cancelled || compileResult.timedOut || compileResult.code !== 0) {
			if (compileResult.code !== 0 && !compileResult.cancelled && !compileResult.timedOut) {
				const diagnosis = describeToolFailure(compileResult.output);
				onOutput(
					diagnosis
						? `\n${diagnosis}\n`
						: `\n[lunit] compile command exited with code ${compileResult.code}, aborting test run.\n`,
				);
			}
			return compileResult;
		}
	}

	// The build stamp: the chosen window runs nothing until Rojo has synced
	// it, so it can never test the code from before this compile. Plugins
	// older than 0.11.0 (legacy) cannot wait for it; they get the fixed delay.
	let stamp: string | undefined;
	if (choice.kind === 'chosen') {
		try {
			stamp = writeBuildStamp(config, neededModules)?.text;
		} catch (err) {
			onOutput(`[lunit] WARNING: could not write the build stamp (${String(err)}); Studio cannot confirm it synced this build.\n`);
		}
	}
	if (config.studio.liveSync.syncDelaySeconds > 0) {
		onOutput('[lunit] giving your running "rojo serve" a moment to sync the compiled changes...\n');
		if (stamp === undefined) {
			await new Promise((resolve) => setTimeout(resolve, config.studio.liveSync.syncDelaySeconds * 1000));
		}
	}
	const stampTimeoutSeconds = Math.max(1, config.studio.liveSync.syncTimeoutSeconds);

	const chunkSize = routing.chunkSize ?? config.studio.chunkSize;
	const jobs = planLiveSyncJobs(chunkSize, routing.runFiles, selectedModules);
	if (jobs.length === 1 && (routing.runFiles?.length ?? 0) > AUTO_CHUNK_TESTS) {
		// Say why a long run is not split, so a run cut off by the timeout explains itself.
		onOutput(`[lunit] running ${routing.runFiles?.length} tests as one Studio job: ${routing.chunkSize !== undefined ? '--chunk-size' : 'lunit.studio.chunkSize'} is ${chunkSize}. lunit.studio.liveSync.timeoutSeconds (${config.studio.liveSync.timeoutSeconds} s) bounds the whole run.\n`);
	}
	const outputs: string[] = [];
	// One line for the whole run, not one per test: threads shared libraries
	// started are not leaks (see the job's noteLibraryThread).
	const reportLibraryThreads = () => {
		const library = parseLibraryThreadLines(outputs.join('\n'));
		if (library.threads > 0) {
			onOutput(`[lunit] ${library.threads} thread(s) started by shared libraries (${library.creators.join(', ')}) outlived a test. They are not leaks and are not listed as such${library.cancelled > 0 ? `; ${library.cancelled} were cancelled when their module left the require cache` : ''}.\n`);
		}
	};
	// Studio stopped running tweens or layout (the job's health check): the run
	// stops here, and what it could not judge is an environment problem, not a
	// test failure.
	let healthyAfterPrevious = false;
	const stalled = (index: number, check: HealthCheck, jobOutput: string): RunOutcome => {
		const chunked = jobs.length > 1;
		const which = chunked ? `chunk ${index + 1}/${jobs.length}` : 'the run';
		const began = check.phase === 'after'
			? `Studio passed the check before ${which} and failed it after, so the stall began while ${chunked ? 'that chunk' : 'it'} ran`
			: index > 0 && healthyAfterPrevious
				? `Studio passed the check after chunk ${index} and failed it before chunk ${index + 1}, so the stall began between them (during the job's cleanup or the pause)`
				: index > 0
					? `Studio failed the check before ${which}`
					: 'Studio was already stalled when the run began';
		const suspects = check.phase === 'after'
			? parseResultLines(jobOutput).filter((record) => record.status === 'failed').map((record) => ({ className: record.className, label: record.label }))
			: [];
		const notRun = jobs.length - index - (check.phase === 'after' ? 1 : 0);
		const environment: EnvironmentProblem = { message: check.message, detail: `${began}. Measured: ${check.detail}.`, suspects };
		const consequences = [
			suspects.length > 0 ? `${suspects.length} test(s) that failed in ${which} are reported as environment errors, not failures` : undefined,
			chunked && notRun > 0 ? `${notRun} chunk(s) were not run` : undefined,
		].filter((part): part is string => part !== undefined);
		onOutput(`[lunit] ENVIRONMENT: ${check.message}. ${began}.${consequences.length > 0 ? ` ${consequences.join('; ')}.` : ''} (lunit.studio.healthCheck turns this check off.)\n`);
		const output = outputs.join('\n');
		reportLibraryThreads();
		if (parseResultLines(output).length === 0) {
			// Nothing was judged at all: the run could not be performed.
			return { code: 2, output, timedOut: false, cancelled: false, error: `${check.message}. ${environment.detail}`, environment };
		}
		return { code: 1, output, timedOut: false, cancelled: false, unfinishedMessage: `Not run: ${check.message}.`, environment };
	};
	for (const [index, job] of jobs.entries()) {
		if (jobs.length > 1) {
			if (index > 0) {
				// The previous job has cleaned up and dropped everything it held.
				onOutput('[lunit] letting Studio collect garbage before the next chunk...\n');
				await new Promise((resolve) => setTimeout(resolve, liveSyncTiming.chunkPauseMs));
				if (token.isCancellationRequested) {
					return { code: null, output: '', timedOut: false, cancelled: true };
				}
			}
			onOutput(`[lunit] chunk ${index + 1}/${jobs.length}: ${job.modules?.length ?? 0} test module(s), ${job.tests} test(s)\n`);
		}
		let output: string;
		try {
			// The job bounds itself (load timeout per module, whole-run watchdog at
			// timeoutSeconds) and reports what it got through, so VS Code waits a
			// little longer than the job's own deadline for that report.
			output = await bridge.runJob(
				buildLiveSyncJobScript({
					selection,
					slow,
					deadlineSeconds: config.studio.liveSync.timeoutSeconds,
					loadTimeoutSeconds: config.studio.liveSync.loadTimeoutSeconds,
					slowTestWarningSeconds: config.studio.slowTestWarningSeconds,
					testTimeoutSeconds: config.studio.testTimeoutSeconds,
					selectedModules: job.modules,
					strictModules: job.strict,
					reclaim: config.studio.reclaim.enabled
						? { modules: config.studio.reclaim.modules, threads: config.studio.reclaim.threads, renderSteps: true, instances: config.studio.reclaim.instances, failOnLeak: config.studio.reclaim.failOnLeak }
						: undefined,
					memoryLogEveryTests: config.studio.memoryLogEveryTests,
					// Every job of a chunked run is checked after its tests too, so a
					// stall is pinned to the chunk it began in.
					healthCheck: config.studio.healthCheck ? (jobs.length > 1 ? 'always' : 'failures') : undefined,
				}),
				(config.studio.liveSync.timeoutSeconds + LIVE_SYNC_REPORT_GRACE_SECONDS + (stamp !== undefined ? stampTimeoutSeconds : 0)) * 1000,
				token,
				{
					target: choice.kind === 'chosen' ? choice.studio.session : undefined,
					stamp,
					stampTimeoutSeconds,
					testTimeoutMs: config.studio.testTimeoutSeconds * 1000,
					onLines: live ? (lines) => {
						for (const line of lines) {
							const event = parseLiveLine(line);
							if (event) { live.event(event); }
						}
					} : undefined,
				},
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message === 'cancelled') {
				return { code: null, output: '', timedOut: false, cancelled: true };
			}
			const earlier = outputs.length > 0 ? `${outputs.join('\n')}\n` : '';
			if (err instanceof LiveSyncReleasedError) {
				// Released partway: keep every result Studio streamed before the
				// release (and every earlier chunk's); only the tests that never
				// reported get the reason.
				const output = err.partialOutput ? `${err.partialOutput}\n` : '';
				onOutput(`${output}\n[lunit] ${message}\n`);
				return { code: 1, output: `${earlier}${output}[lunit] ERROR: ${message}`, timedOut: false, cancelled: false, unfinishedMessage: err.unfinishedReason };
			}
			onOutput(`\n[lunit] ${message}\n`);
			return { code: null, output: `${earlier}${message}`, timedOut: message.includes('timed out'), cancelled: false };
		}
		if (output.startsWith(STALE_MARKER)) {
			// The window never showed this build: nothing ran there.
			const message = `[lunit] ERROR: ${output.slice(STALE_MARKER.length).trim()}`;
			onOutput(`${message}\n`);
			return failedOutcome(message);
		}
		onOutput(output + '\n');
		outputs.push(output);
		const health = parseHealthLines(output);
		const failedCheck = health.find((check) => check.status === 'stalled');
		if (failedCheck) {
			return stalled(index, failedCheck, output);
		}
		healthyAfterPrevious = health.some((check) => check.phase === 'after' && check.status === 'ok');
	}
	const output = outputs.join('\n');
	reportLibraryThreads();
	if (jobs.length > 1) {
		const leaks = output.split('\n').filter((line) => line.startsWith('[lunit] LEAK ')).length;
		onOutput(`[lunit] ran ${jobs.length} chunks.${leaks > 0 ? ` ${leaks} test(s) or test module(s) left something behind across them; see the LEAK lines.` : ''}\n`);
	}
	const anyFailed = output.includes('[lunit] ERROR:') || parseResultLines(output).some((r) => r.status === 'failed');
	return { code: anyFailed ? 1 : 0, output, timedOut: false, cancelled: false };
}

/**
 * Compiles the project, regenerates the bootstrap script, builds a standalone
 * place file -- from the project's own Rojo file for a roblox-ts game
 * project, or from the generated self-contained test project for a package
 * (see studioProjectKind.ts) -- and launches Roblox Studio's "--task
 * RunScript" CLI mode to run the bootstrap script against it, capturing its
 * --outputFile log. A game project with no Rojo project to build from, or a
 * failed build, ends the run with code 2 and `error` set. If `bridge` has a connected
 * Studio plugin and `lunit.studio.liveSync.enabled` is true, delegates to
 * the faster live-sync path (runViaLiveSync) instead -- see there.
 *
 * Both paths leave out @Tag("Lune") tests and the slow tests `slow` names; `selection`, when given, narrows
 * the run to the classes/methods of an explicit request.
 */
export async function runViaStudio(
	config: LunitConfig,
	token: CancelSignal,
	onOutput: (chunk: string) => void,
	bridge?: LiveSyncBridge,
	selection?: TestSelection,
	slow?: SlowTestFilter,
	selectedFiles?: readonly string[],
	live?: StudioLiveHooks,
	routing: StudioRouting = {},
): Promise<RunOutcome> {
	const cwd = config.workspaceRoot;
	const studio = config.studio;

	if (bridge && config.studio.liveSync.enabled && bridge.isPluginConnected) {
		if (hasRojoProjectFile(cwd)) {
			return runViaLiveSync(config, bridge, token, onOutput, selection, slow, selection ? selectedFiles : undefined, live, routing);
		}
		onOutput(
			'[lunit] the Lunit Studio plugin is connected, but this project has no Rojo project file of its own (e.g. default.project.json) -- there\'s nothing here for "rojo serve" to serve, so the connected Studio instance is presumably showing some other project (or nothing). Building a standalone place and launching a new Studio process instead.\n',
		);
	}

	// --studio-place names a window that is not there: building a fresh place
	// instead would not be what was asked for.
	if (routing.place !== undefined) {
		const message = `[lunit] --studio-place "${routing.place}": no Roblox Studio window is connected through the Lunit plugin, so there is no window to run in. Open the place in Studio (with the Lunit plugin connected to this workspace), or leave out --studio-place to build and launch a fresh Studio.`;
		onOutput(`${message}\n`);
		return failedOutcome(message);
	}

	// Build-and-launch reports only at the end: no live results.
	live?.standalone?.();

	if (!config.skipCompile) {
		onOutput(`> ${config.compileCommand}\n`);
		const compileResult = await runCommand(config.compileCommand, { cwd, env: config.env, token, onOutput });
		if (compileResult.cancelled || compileResult.timedOut || compileResult.code !== 0) {
			if (compileResult.code !== 0 && !compileResult.cancelled && !compileResult.timedOut) {
				const diagnosis = describeToolFailure(compileResult.output);
				onOutput(
					diagnosis
						? `\n${diagnosis}\n`
						: `\n[lunit] compile command exited with code ${compileResult.code}, aborting test run.\n`,
				);
			}
			return compileResult;
		}
	}

	// Which tree the place is built from decides whether the compiled tests
	// can resolve their imports at all -- see studioProjectKind.ts.
	const detection = detectStudioProjectFor(config);
	onOutput(`[lunit] ${detection.reason}.\n`);
	if (detection.blocked) {
		onOutput(`${detection.blocked}\n`);
		return { code: 2, output: detection.blocked, timedOut: false, cancelled: false, error: detection.blocked };
	}

	let projectFile: string;
	if (detection.kind === 'game' && detection.projectFile) {
		projectFile = detection.projectFile;
	} else {
		const rbxtsIncludePath = path.join(cwd, RBXTS_INCLUDE_RELATIVE);
		if (!fs.existsSync(rbxtsIncludePath)) {
			const message = `[lunit] could not find ${RBXTS_INCLUDE_RELATIVE} -- is roblox-ts installed in this project?`;
			onOutput(`${message}\n`);
			return { code: 2, output: message, timedOut: false, cancelled: false, error: message };
		}
		projectFile = writePackageLayoutProjectFile(config);
	}
	writeStudioBootstrapScript(config, detection.kind, selection, slow);

	await fs.promises.mkdir(path.dirname(studio.placeFile), { recursive: true });
	await fs.promises.rm(studio.placeFile, { force: true });
	const buildPlaceCommand = resolveBuildPlaceCommand(studio.buildPlaceCommand, projectFile);
	onOutput(`> ${buildPlaceCommand}\n`);
	const buildResult = await runCommand(buildPlaceCommand, { cwd, env: config.env, token, onOutput });
	if (buildResult.cancelled || buildResult.timedOut) {
		return buildResult;
	}
	if (buildResult.code !== 0) {
		const diagnosis = describeToolFailure(buildResult.output);
		const message = diagnosis
			? diagnosis
			: detection.kind === 'game'
				? `[lunit] "rojo build" failed (exit code ${buildResult.code}) for ${projectFile}, so there is no place to run the tests in. ${describeStudioProjectRemedy()}`
				: `[lunit] failed to build the Studio place file (exit code ${buildResult.code}), aborting test run.`;
		onOutput(`\n${message}\n`);
		return { ...buildResult, code: 2, error: message };
	}

	const executable = findStudioExecutable(studio.executablePath);
	if (!executable) {
		const message =
			'[lunit] could not locate RobloxStudioBeta.exe. Set "lunit.studio.executablePath" in settings.\n';
		onOutput(message);
		return { code: null, output: message, timedOut: false, cancelled: false };
	}
	if (!fs.existsSync(executable)) {
		const message = `[lunit] configured Studio executable does not exist: ${executable}\n`;
		onOutput(message);
		return { code: null, output: message, timedOut: false, cancelled: false };
	}

	await fs.promises.mkdir(path.dirname(studio.outputFile), { recursive: true });
	await fs.promises.rm(studio.outputFile, { force: true });

	const args = [
		'--task', 'RunScript',
		'--localPlaceFile', studio.placeFile,
		'--runScriptFile', studio.bootstrapScript,
		'--outputFile', studio.outputFile,
	];
	if (studio.quitAfterExecution) {
		args.push('--quitAfterExecution');
	}

	const quoted = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
	onOutput(`> "${executable}" ${quoted}\n`);

	const studioResult = await runCommand(`"${executable}" ${quoted}`, {
		cwd,
		env: config.env,
		token,
		timeoutMs: studio.timeoutSeconds * 1000,
		onOutput,
	});

	if (studioResult.cancelled) {
		return studioResult;
	}
	if (studioResult.timedOut) {
		onOutput(`\n[lunit] Roblox Studio did not exit within ${studio.timeoutSeconds}s; killed it.\n`);
	}

	let logContents = '';
	try {
		logContents = await fs.promises.readFile(studio.outputFile, 'utf8');
	} catch {
		onOutput(`\n[lunit] no output file was produced at ${studio.outputFile}.\n`);
	}
	onOutput(logContents);

	return {
		code: studioResult.code,
		output: studioResult.output + logContents,
		timedOut: studioResult.timedOut,
		cancelled: studioResult.cancelled,
	};
}
