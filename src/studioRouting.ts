import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { LunitConfig } from './config';
import { moduleNameForTestFile } from './liveSyncScriptTemplate';
import { findRojoFlags } from './studioProjectKind';

/**
 * Which Roblox Studio window a live-sync job goes to, and the build stamp that
 * proves the window is running the code that was just compiled.
 *
 * Several Studio windows can be connected to one VS Code window at once (a
 * Lobby place and a Game place from the same Rojo repo, or a Play session's
 * server and client copies). Each plugin registers what it holds (see
 * studioPluginTemplate.ts); `chooseStudio` picks one of them, and the bridge
 * then lets only that window claim the job. Deliberately free of `vscode`, so
 * the CLI shares it.
 */

/** What a plugin reports about its window when it registers (`POST /register`). */
export interface StudioIdentity {
	placeId: number;
	placeName: string;
	gameId: number;
	/** "edit", "server", "client", or "unknown": which DataModel the plugin runs in. */
	dataModel: string;
	/** Names of the *.test / *.spec ModuleScripts in the place (capped by the plugin). */
	testModules: string[];
	/** How many test modules the place holds (not capped). */
	testModuleCount: number;
	/** The containers those modules live under, e.g. "ReplicatedStorage.Tests". */
	testRoots: string[];
	/** Whether the place holds the roblox-ts RuntimeLib and @rbxts/lunit a run needs. */
	hasLunit: boolean;
	/** Values of the synced `lunit-build-stamp` StringValues in the place. */
	stamps: string[];
}

/** One connected Studio window, as the bridge lists it (`GET /studios`). */
export interface StudioInfo {
	/** The plugin's session id: one per loaded plugin. */
	session: string;
	/** Undefined for a plugin older than 0.11.0, which cannot say what it holds. */
	identity?: StudioIdentity;
	/** Milliseconds since the plugin last polled or sent a heartbeat. */
	lastSeenMs: number;
	/** Whether this window holds the job in flight. */
	busy: boolean;
}

// ---------------------------------------------------------------------------
// Build stamp
// ---------------------------------------------------------------------------

/**
 * The stamp file's name. Rojo syncs a `.txt` file as a StringValue of the same
 * name (without the extension), which the plugin finds and reads.
 */
export const BUILD_STAMP_NAME = 'lunit-build-stamp';
export const BUILD_STAMP_FILE = `${BUILD_STAMP_NAME}.txt`;
const DEFAULT_ROJO_PORT = 34872;

export interface BuildStamp {
	/** `workspaceKeyFor` of the workspace that wrote it. */
	workspace: string;
	/** Unique per run. */
	build: string;
	/** The Rojo project file (name only) the workspace serves, when one was found. */
	project?: string;
	/** That project's `servePort` (or Rojo's default). */
	port?: number;
}

/** A short, stable id for a workspace folder; the stamp names it so a window synced from another repo is told apart. */
export function workspaceKeyFor(workspaceRoot: string): string {
	const normalized = path.resolve(workspaceRoot).split('\\').join('/').replace(/\/+$/, '');
	const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
	return crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export function parseBuildStamp(text: string | undefined): BuildStamp | undefined {
	if (typeof text !== 'string') {
		return undefined;
	}
	try {
		const parsed = JSON.parse(text.trim()) as Partial<BuildStamp> & { lunit?: unknown };
		if (parsed.lunit !== 1 || typeof parsed.workspace !== 'string' || typeof parsed.build !== 'string') {
			return undefined;
		}
		return {
			workspace: parsed.workspace,
			build: parsed.build,
			project: typeof parsed.project === 'string' ? parsed.project : undefined,
			port: typeof parsed.port === 'number' ? parsed.port : undefined,
		};
	} catch {
		return undefined;
	}
}

export function formatBuildStamp(stamp: BuildStamp): string {
	return JSON.stringify({ lunit: 1, workspace: stamp.workspace, build: stamp.build, project: stamp.project, port: stamp.port });
}

/** The Rojo project this workspace serves, by name, and its serve port: for the stamp, so a window list can say which project a window is synced to. */
function servedRojoProject(config: LunitConfig): { project?: string; port?: number } {
	const root = config.workspaceRoot;
	const candidates: string[] = [];
	if (config.studio.rojoProject) {
		candidates.push(path.resolve(root, config.studio.rojoProject));
	}
	candidates.push(...findRojoFlags(config.compileCommand, root));
	candidates.push(path.join(root, 'default.project.json'));
	try {
		candidates.push(...fs.readdirSync(root).filter((name) => name.endsWith('.project.json')).sort().map((name) => path.join(root, name)));
	} catch {
		// No readable root: no project to name.
	}
	for (const file of candidates) {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { servePort?: unknown };
			return { project: path.basename(file), port: typeof parsed.servePort === 'number' ? parsed.servePort : DEFAULT_ROJO_PORT };
		} catch {
			// Missing or unreadable; try the next.
		}
	}
	return {};
}

const COMPILED_TEST = /\.(test|spec)\.luau?$/i;
const MAX_STAMP_SEARCH_DIRS = 5000;

/**
 * Directories holding compiled test modules, under the output directory (then
 * lunit.testsRoot). A directory that holds the tests is, by definition, synced
 * into the window that holds them, so a stamp written there reaches exactly
 * the windows a run can go to.
 */
function compiledTestDirs(config: LunitConfig): Map<string, string[]> {
	const found = new Map<string, string[]>();
	let visited = 0;
	const walk = (dir: string): void => {
		if (visited++ > MAX_STAMP_SEARCH_DIRS) {
			return;
		}
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.isDirectory()) {
				if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
					walk(path.join(dir, entry.name));
				}
			} else if (entry.isFile() && COMPILED_TEST.test(entry.name)) {
				const modules = found.get(dir) ?? [];
				modules.push(entry.name.replace(/\.luau?$/i, ''));
				found.set(dir, modules);
			}
		}
	};
	walk(config.outDir);
	if (found.size === 0 && path.resolve(config.lune.testsRoot) !== path.resolve(config.outDir)) {
		walk(config.lune.testsRoot);
	}
	return found;
}

/** The stamp file a previous run wrote, if any: what the newest build is. */
export function readLatestBuildStamp(config: LunitConfig): BuildStamp | undefined {
	for (const dir of compiledTestDirs(config).keys()) {
		try {
			const stamp = parseBuildStamp(fs.readFileSync(path.join(dir, BUILD_STAMP_FILE), 'utf8'));
			if (stamp) {
				return stamp;
			}
		} catch {
			// No stamp in this directory.
		}
	}
	return undefined;
}

/**
 * Writes a new build stamp beside the compiled tests, after the compile: one
 * file, in the first directory holding a module the run needs (or any test
 * module). Returns the text the plugin must see synced before it runs, or
 * undefined when there are no compiled tests to write it beside.
 */
export function writeBuildStamp(config: LunitConfig, neededModules?: readonly string[]): { text: string; file: string; stamp: BuildStamp } | undefined {
	const dirs = compiledTestDirs(config);
	if (dirs.size === 0) {
		return undefined;
	}
	const wanted = new Set(neededModules ?? []);
	let target = [...dirs.keys()][0];
	for (const [dir, modules] of dirs) {
		if (modules.some((name) => wanted.has(name))) {
			target = dir;
			break;
		}
	}
	const stamp: BuildStamp = {
		workspace: workspaceKeyFor(config.workspaceRoot),
		build: `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
		...servedRojoProject(config),
	};
	const text = formatBuildStamp(stamp);
	const file = path.join(target, BUILD_STAMP_FILE);
	fs.writeFileSync(file, text, 'utf8');
	return { text, file, stamp };
}

// ---------------------------------------------------------------------------
// Choosing the window
// ---------------------------------------------------------------------------

export interface StudioChoiceRequest {
	studios: readonly StudioInfo[];
	/** `--studio-place` or `lunit.studio.placeId`: a PlaceId or a place name. */
	place?: string;
	/** Where `place` came from, for messages: "--studio-place" or "lunit.studio.placeId". */
	placeSource?: string;
	/** Module names of the tests this run will execute. */
	modules?: readonly string[];
	/** Module names of every test in the workspace: the test root, for when no window holds the selected modules yet. */
	allModules?: readonly string[];
	workspaceKey: string;
	/** The newest stamp this workspace wrote, to say whether each window has synced it. */
	latestStamp?: BuildStamp;
}

export type StudioChoice =
	/** No connected plugin can say what it holds (all older than 0.11.0): the job goes to whichever polls first, as before. */
	| { kind: 'legacy' }
	| { kind: 'chosen'; studio: StudioInfo; reason: string }
	| { kind: 'error'; message: string };

/** The selected test files as module names (as the plugin and the job see them). */
export function modulesForFiles(files: readonly string[] | undefined): string[] | undefined {
	return files ? [...new Set(files.map(moduleNameForTestFile))] : undefined;
}

function placeLabel(identity: StudioIdentity): string {
	return `"${identity.placeName}"`;
}

function matchesPlace(identity: StudioIdentity, session: string, place: string): boolean {
	const wanted = place.trim().toLowerCase();
	const name = identity.placeName.toLowerCase();
	return (/^\d+$/.test(wanted) && Number(wanted) === identity.placeId && identity.placeId !== 0)
		|| name === wanted
		|| name.replace(/\.rbxlx?$/, '') === wanted.replace(/\.rbxlx?$/, '')
		|| session.toLowerCase() === wanted;
}

function stampsOf(identity: StudioIdentity): BuildStamp[] {
	return identity.stamps.map(parseBuildStamp).filter((stamp): stamp is BuildStamp => stamp !== undefined);
}

function syncedHere(identity: StudioIdentity, workspaceKey: string): boolean {
	return stampsOf(identity).some((stamp) => stamp.workspace === workspaceKey);
}

/** What the window's synced build stamp says about its Rojo connection to this workspace. */
export function describeRojoState(identity: StudioIdentity, workspaceKey: string, latest?: BuildStamp): string {
	const stamps = stampsOf(identity);
	const own = stamps.find((stamp) => stamp.workspace === workspaceKey);
	if (!own) {
		return stamps.length > 0
			? 'Rojo: synced from a different workspace'
			: 'Rojo: no Lunit build stamp seen (not synced from this workspace yet)';
	}
	const where = own.project ? ` (${own.project}${own.port ? `, port ${own.port}` : ''})` : '';
	if (latest && latest.workspace === workspaceKey && latest.build !== own.build) {
		return `Rojo: behind the latest build${where} -- disconnected?`;
	}
	return `Rojo: synced to this workspace${where}`;
}

/** One line per window, for errors, the per-run log line and --list-studios. */
export function describeStudio(studio: StudioInfo, workspaceKey: string, latest?: BuildStamp): string {
	const identity = studio.identity;
	if (!identity) {
		return `an older Lunit plugin (session ${studio.session.slice(0, 8)}) that cannot report its place -- reinstall the plugin`;
	}
	const parts = [
		`PlaceId ${identity.placeId}`,
		...(identity.dataModel !== 'edit' ? [`${identity.dataModel} DataModel`] : []),
		`${identity.testModuleCount} test module(s)${identity.testRoots.length > 0 ? ` under ${identity.testRoots.slice(0, 3).join(', ')}${identity.testRoots.length > 3 ? ', ...' : ''}` : ''}`,
		describeRojoState(identity, workspaceKey, latest),
		...(studio.busy ? ['running a job'] : []),
	];
	return `${placeLabel(identity)} -- ${parts.join(', ')}`;
}

export function describeStudios(studios: readonly StudioInfo[], workspaceKey: string, latest?: BuildStamp): string {
	return studios.map((studio) => `  - ${describeStudio(studio, workspaceKey, latest)}`).join('\n');
}

const PICK_HINT = 'Pick one with --studio-place <PlaceId|name> on the command line, or the lunit.studio.placeId setting.';

/**
 * Picks the window a job goes to:
 * 1. `place` (the flag or the setting), when given: the window whose PlaceId or
 *    place name it names. It must still hold tests.
 * 2. Otherwise, among the windows in Edit mode (all windows when none is):
 *    one window alone is used as before, if it holds any test module at all.
 *    With several, the one holding the most of the run's test modules; on a
 *    tie (or none holding any yet, e.g. a test file just created), the most
 *    of the workspace's test modules; then the one synced to this workspace.
 * 3. No window qualifies, or several still tie: an error listing them.
 */
export function chooseStudio(request: StudioChoiceRequest): StudioChoice {
	const { studios, place, workspaceKey, latestStamp } = request;
	const identified = studios.filter((studio) => studio.identity !== undefined);
	const list = () => describeStudios(studios, workspaceKey, latestStamp);
	const source = request.placeSource ?? '--studio-place';
	if (identified.length === 0) {
		if (place !== undefined && studios.length > 0) {
			return { kind: 'error', message: `${source} "${place}" cannot be matched: the connected Lunit Studio plugin is older than 0.11.0 and does not report which place it has open. Reinstall it (Lunit: Install Roblox Studio Live-Sync Plugin) and reload it in Studio.` };
		}
		return { kind: 'legacy' };
	}
	const modules = request.modules ?? [];
	const holdsAny = (studio: StudioInfo) => studio.identity!.testModuleCount > 0;

	if (place !== undefined) {
		let matches = identified.filter((studio) => matchesPlace(studio.identity!, studio.session, place));
		if (matches.length > 1 && matches.some((studio) => studio.identity!.dataModel === 'edit')) {
			matches = matches.filter((studio) => studio.identity!.dataModel === 'edit');
		}
		if (matches.length === 0) {
			return { kind: 'error', message: `no connected Roblox Studio window matches ${source} "${place}" (a PlaceId or a place name). Connected windows:\n${list()}` };
		}
		if (matches.length > 1) {
			return { kind: 'error', message: `${matches.length} connected Roblox Studio windows match ${source} "${place}"; close the extra ones, or name a PlaceId that only one has. Connected windows:\n${list()}` };
		}
		const studio = matches[0];
		if (!holdsAny(studio)) {
			return { kind: 'error', message: `Studio ${placeLabel(studio.identity!)}, chosen by ${source}, holds no test modules, so the tests cannot run there. Connected windows:\n${list()}` };
		}
		return { kind: 'chosen', studio, reason: `chosen by ${source} "${place}"` };
	}

	const editing = identified.filter((studio) => studio.identity!.dataModel === 'edit');
	const pool = editing.length > 0 ? editing : identified;
	if (pool.length === 1) {
		const studio = pool[0];
		if (!holdsAny(studio)) {
			return { kind: 'error', message: `the only connected Roblox Studio window, ${placeLabel(studio.identity!)}, holds no test modules (*.test / *.spec ModuleScripts), so the tests cannot run there. Open the place that holds them, or check that Rojo is syncing it. Connected windows:\n${list()}` };
		}
		return { kind: 'chosen', studio, reason: 'the only connected Studio window' };
	}

	const held = (studio: StudioInfo, names: readonly string[]) => {
		const have = new Set(studio.identity!.testModules);
		return names.filter((name) => have.has(name)).length;
	};
	let candidates = pool.filter(holdsAny);
	let reason = '';
	const narrow = (score: (studio: StudioInfo) => number, describe: (studio: StudioInfo, best: number) => string) => {
		if (candidates.length <= 1) {
			return;
		}
		const best = Math.max(0, ...candidates.map(score));
		if (best === 0) {
			return;
		}
		candidates = candidates.filter((studio) => score(studio) === best);
		reason = describe(candidates[0], best);
	};
	narrow((studio) => held(studio, modules), (_, best) => `holds ${best} of the ${modules.length} test module(s) this run needs`);
	narrow((studio) => held(studio, request.allModules ?? []), (_, best) => `holds the most of this workspace's test modules (${best})`);
	narrow((studio) => (syncedHere(studio.identity!, workspaceKey) ? 1 : 0), () => 'the one synced to this workspace');
	if (candidates.length === 1) {
		const studio = candidates[0];
		return { kind: 'chosen', studio, reason: reason || 'the only connected window holding test modules' };
	}
	if (candidates.length === 0) {
		return { kind: 'error', message: `none of the ${pool.length} connected Roblox Studio windows holds this workspace's test modules, so the tests cannot run in any of them. Open the place that holds them, or check that Rojo is syncing it. Connected windows:\n${list()}` };
	}
	return { kind: 'error', message: `${candidates.length} connected Roblox Studio windows hold the tests this run needs, so it cannot tell which one to use. ${PICK_HINT} Connected windows:\n${list()}` };
}

/** The per-run log line: which windows are connected and where the job went. */
export function describeRouting(studios: readonly StudioInfo[], chosen: StudioInfo, reason: string, workspaceKey: string, latest?: BuildStamp): string {
	const identity = chosen.identity!;
	return `[lunit] ${studios.length} Roblox Studio window(s) connected:\n${describeStudios(studios, workspaceKey, latest)}\n[lunit] running in Studio ${placeLabel(identity)} (PlaceId ${identity.placeId}): ${reason}.\n`;
}
