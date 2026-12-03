// How large a model's context window is: from the model list, Pi's catalog, or what an overflow error said.
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

/** Used when nothing says better; too small only compacts early, too large makes requests fail. */
export const DEFAULT_CONTEXT_WINDOW = 64_000;
const MIN_WINDOW = 4_000;
const MAX_WINDOW = 10_000_000;

/** The window Pi's built-in catalog knows for this model name, the smallest when providers disagree. */
export function catalogWindow(modelId: string): number | undefined {
	const name = bareName(modelId);
	let smallest: number | undefined;
	for (const provider of getBuiltinProviders()) {
		for (const model of getBuiltinModels(provider)) {
			if (bareName(model.id) !== name || !plausible(model.contextWindow)) continue;
			smallest = smallest === undefined ? model.contextWindow : Math.min(smallest, model.contextWindow);
		}
	}
	return smallest;
}

/** The best known window: the endpoint's own figure, then the catalog, then the default. */
export function resolveWindow(modelId: string, listed: number | undefined): number {
	if (listed !== undefined && plausible(listed)) return listed;
	return catalogWindow(modelId) ?? DEFAULT_CONTEXT_WINDOW;
}

// Wordings providers use for "the context is full", each capturing the limit. See pi-ai's utils/overflow.ts.
const LIMIT_PATTERNS = [
	/maximum context length (?:is|of) (\d+)/i,
	/maximum context length \((\d+)\)/i,
	/(\d+) tokens? > (\d+) maximum/i,
	/too large for model with (\d+) maximum context length/i,
	/longer than the model's context length \((\d+) tokens\)/i,
	/maximum allowed input length of (\d+)/i,
	/maximum prompt length is (\d+)/i,
	/configured context size is (\d+)/i,
	/range of input length should be \[1,\s*(\d+)\]/i,
	/context (?:length|window|size) (?:is |of )?(\d+)/i,
];

/** The limit an overflow error names, when it names one. */
export function windowFromError(message: string): number | undefined {
	for (const pattern of LIMIT_PATTERNS) {
		const match = pattern.exec(message);
		if (!match) continue;
		// "X tokens > Y maximum" names the request size first and the limit second.
		const value = Number(match[match.length - 1]);
		if (plausible(value)) return value;
	}
	return undefined;
}

/** Whether a number can be a context window, for figures from third-party responses and the page. */
export function plausible(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_WINDOW && value <= MAX_WINDOW;
}

/** Compaction settings scaled to the window, so small windows keep room for the reply and the summary. */
export function compactionFor(window: number): { reserveTokens: number; keepRecentTokens: number } {
	return {
		reserveTokens: Math.min(16_384, Math.floor(window * 0.2)),
		keepRecentTokens: Math.min(20_000, Math.floor(window * 0.25)),
	};
}

/** "openrouter/deepseek/deepseek-chat" and "deepseek-chat" name the same model. */
function bareName(id: string): string {
	return (id.split("/").pop() ?? id).toLowerCase();
}
