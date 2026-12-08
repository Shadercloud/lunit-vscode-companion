/**
 * A tiny, unambiguous wire protocol carried inside otherwise-human-readable
 * Lune/Studio output: one line per test invocation, prefixed with a marker,
 * fields base64-encoded and tab-separated so class/label/error text can
 * contain anything (newlines, tabs, unicode) without corrupting the line.
 *
 * Emitted from Luau via the `onTestEnd` reporter hook (see luauEmitHelpers.ts,
 * used by both luneScriptTemplate.ts and bootstrapTemplate.ts) and decoded
 * here. This replaces trying to regex-parse Lunit's pretty-printed tree
 * report, which is meant for humans and isn't a stable machine format.
 */

export const RESULT_MARKER = '@@LUNIT_RESULT@@';

/**
 * Live-sync only (liveSyncScriptTemplate.ts): streamed while the run goes, so
 * the Test Explorer and the CLI can report each test as it finishes.
 * - `@@LUNIT_START@@<b64 class>\t<b64 label>`: a test (or `@Each` row) starts.
 * - `@@LUNIT_LIVE@@` + the same fields as a result line: one try of a test
 *   finished. A retried test streams one per try; the last one stands.
 * The `@@LUNIT_RESULT@@` lines stay the final word (see liveResults.ts), and
 * these never count as results in `parseResultLines`.
 */
export const LIVE_START_MARKER = '@@LUNIT_START@@';
export const LIVE_RESULT_MARKER = '@@LUNIT_LIVE@@';

/**
 * Starts the whole output of a live-sync job the Studio plugin refused to run
 * because the place had not synced the build it was compiled from (see
 * studioPluginTemplate.ts); the rest of that output is the message.
 */
export const STALE_MARKER = '@@LUNIT_STALE@@';

/**
 * Lines meant for machines, not people: the per-test result lines here, and
 * the module listing / block summary lines of a parallel Lune run
 * (luneBlockProtocol.ts). Written out literally rather than imported so this
 * module stays free of a dependency cycle.
 */
const HIDDEN_LINE = /@@LUNIT_(RESULT|MODULES|BLOCK|START|LIVE)@@/;

/**
 * Wraps a "display this line" sink so `@@LUNIT_RESULT@@...` protocol lines
 * (base64-encoded, meant for `parseResultLines` above, not humans) and the
 * other machine-only lines never reach it -- while everything else still
 * streams through untouched. Chunks
 * from `onOutput` can split mid-line, so this buffers until it sees a full
 * line before deciding whether to forward or drop it; call `flush()` once
 * the run is done to emit anything left over (e.g. a final line with no
 * trailing newline). This only ever affects what's *displayed* -- callers
 * still run `parseResultLines` against the raw, unfiltered output.
 */
export function createResultLineFilter(sink: (text: string) => void): {
	feed: (chunk: string) => void;
	flush: () => void;
} {
	let buffer = '';
	const feed = (chunk: string): void => {
		buffer += chunk;
		const pieces = buffer.split(/(?<=\r?\n)/);
		const last = pieces[pieces.length - 1];
		const lastComplete = /\r?\n$/.test(last);
		buffer = lastComplete ? '' : (pieces.pop() ?? '');
		for (const piece of pieces) {
			if (!HIDDEN_LINE.test(piece)) {
				sink(piece);
			}
		}
	};
	const flush = (): void => {
		if (buffer.length > 0 && !HIDDEN_LINE.test(buffer)) {
			sink(buffer);
		}
		buffer = '';
	};
	return { feed, flush };
}

export type TestStatus = 'passed' | 'failed' | 'skipped';

export interface ResultRecord {
	className: string;
	label: string;
	status: TestStatus;
	elapsedMs: number;
	error?: string;
}

function decodeBase64(value: string): string {
	return Buffer.from(value, 'base64').toString('utf8');
}

/**
 * Luau's `error()` prepends "source:line: " to the message by default (e.g.
 * `ReplicatedStorage.rbxts_include.node_modules.@rbxts.lunit.out.lib.assert:8:
 * Expected 50 to equal 10`), pointing at Lunit's own assert helper rather
 * than anything the user wrote. That location is never useful here -- VS
 * Code already navigates to the failing test, not to lunit's assert -- so
 * strip it and keep just the message.
 */
function stripLuauLocationPrefix(message: string): string {
	return message.replace(/^\S+:\d+:\s*/, '');
}

/** The record in one line carrying `marker` and the five result fields, if it is one. */
function parseRecordLine(line: string, marker: string): ResultRecord | undefined {
	const idx = line.indexOf(marker);
	if (idx === -1) {
		return undefined;
	}
	const parts = line.slice(idx + marker.length).split('\t');
	if (parts.length < 5) {
		return undefined;
	}
	const [classB64, labelB64, status, elapsedStr, errorB64] = parts;
	if (status !== 'passed' && status !== 'failed' && status !== 'skipped') {
		return undefined;
	}
	return {
		className: decodeBase64(classB64),
		label: decodeBase64(labelB64),
		status,
		elapsedMs: Number(elapsedStr) || 0,
		error: errorB64.length > 0 ? stripLuauLocationPrefix(decodeBase64(errorB64.trimEnd())) : undefined,
	};
}

export function parseResultLines(output: string): ResultRecord[] {
	const records: ResultRecord[] = [];
	for (const line of output.split(/\r?\n/)) {
		const record = parseRecordLine(line, RESULT_MARKER);
		if (record) {
			records.push(record);
		}
	}
	return records;
}

/** One streamed live-sync event (see LIVE_START_MARKER / LIVE_RESULT_MARKER). */
export type LiveEvent =
	| { kind: 'started'; className: string; label: string }
	| { kind: 'result'; record: ResultRecord };

/** The live event in one output line, if it carries one. */
export function parseLiveLine(line: string): LiveEvent | undefined {
	const record = parseRecordLine(line, LIVE_RESULT_MARKER);
	if (record) {
		return { kind: 'result', record };
	}
	const idx = line.indexOf(LIVE_START_MARKER);
	if (idx === -1) {
		return undefined;
	}
	const [classB64, labelB64] = line.slice(idx + LIVE_START_MARKER.length).split('\t');
	if (!classB64 || labelB64 === undefined) {
		return undefined;
	}
	return { kind: 'started', className: decodeBase64(classB64), label: decodeBase64(labelB64.trimEnd()) };
}

export interface AggregatedResult {
	status: TestStatus;
	message?: string;
	elapsedMs: number;
	matchCount: number;
}

/**
 * Matches every record belonging to a given `@Test` method to one VS Code
 * TestItem. Each record already reflects Lunit's own final, fully-resolved
 * outcome for one test slot (retries/repeats are folded in by Lunit itself
 * before a record is ever emitted -- see luneScriptTemplate.ts). The one case
 * where a single method legitimately maps to several records is `@Each`,
 * which produces one independent record per row, labeled "label (args)".
 * Those are folded into one aggregate here: any row failing fails the item,
 * otherwise all rows skipped skips it, otherwise it passed.
 */
export function aggregateForLabel(
	records: ReadonlyArray<ResultRecord>,
	className: string,
	baseLabel: string,
): AggregatedResult | undefined {
	const matches = records.filter(
		(r) => r.className === className && (r.label === baseLabel || r.label.startsWith(`${baseLabel} (`)),
	);
	if (matches.length === 0) {
		return undefined;
	}

	let anyFailed = false;
	let allSkipped = true;
	let elapsedMs = 0;
	const messages: string[] = [];

	for (const match of matches) {
		elapsedMs += match.elapsedMs;
		if (match.status !== 'skipped') {
			allSkipped = false;
		}
		if (match.status === 'failed') {
			anyFailed = true;
			messages.push(matches.length > 1 ? `${match.label}: ${match.error ?? 'failed'}` : match.error ?? 'Test failed');
		}
	}

	const status: TestStatus = anyFailed ? 'failed' : allSkipped ? 'skipped' : 'passed';
	if (status === 'skipped') {
		const reasons = matches.map((m) => m.error).filter((m): m is string => !!m);
		if (reasons.length > 0) {
			messages.push(...reasons);
		}
	}

	return {
		status,
		message: messages.length > 0 ? messages.join('\n') : undefined,
		elapsedMs,
		matchCount: matches.length,
	};
}
