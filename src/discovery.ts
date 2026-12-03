// Checks an endpoint and key: which protocol it speaks, which models it lists, and why it fails when it does.
import type { Protocol } from "./config.ts";
import { plausible } from "./context-window.ts";

/** Why an endpoint could not be used; the page turns each into a friendly sentence. */
export type Problem =
	| "auth" // the key was refused
	| "unreachable" // DNS, refused connection, TLS or timeout
	| "model" // the endpoint does not know this model name
	| "endpoint"; // something answers, but not like a model API

export type CheckResult =
	/** `windows` holds the context window of each model whose list entry states it. */
	| { ok: true; protocol: Protocol; baseUrl: string; models: string[]; windows: Record<string, number> }
	/** Reachable, but no model list: the key can only be verified once a model name is known. */
	| { ok: true; protocol: undefined; baseUrl: string; models: []; windows: Record<string, number> }
	| { ok: false; problem: Problem; detail: string };

export type ProbeResult = { ok: true; protocol: Protocol; baseUrl: string } | { ok: false; problem: Problem; detail: string };

const TIMEOUT_MS = 10_000;
/** Slower than listing: the model has to produce a token. */
const PROBE_TIMEOUT_MS = 30_000;
const ANTHROPIC_VERSION = "2023-06-01";
const WINDOW_FIELDS = ["context_length", "context_window", "max_context_length", "max_model_len", "max_input_tokens"];

/** Tries the OpenAI and Anthropic model-list endpoints. */
export async function checkEndpoint(rawBaseUrl: string, apiKey: string): Promise<CheckResult> {
	const { base, root } = split(rawBaseUrl);
	const outcomes: Outcome[] = [];
	// OpenAI clients append /chat/completions to the base, so the base keeps a /v1 when the list lives there.
	for (const prefix of unique([base, `${root}/v1`])) {
		const outcome = await listModels(`${prefix}/models`, { authorization: `Bearer ${apiKey}` });
		if (outcome.kind === "ok") return { ok: true, protocol: "openai-completions", baseUrl: prefix, models: outcome.models, windows: outcome.windows };
		outcomes.push(outcome);
		// Nothing listens at this host; the other paths would only repeat the wait.
		if (outcome.kind === "unreachable") return { ok: false, problem: "unreachable", detail: outcome.detail };
	}
	// The Anthropic client appends /v1/messages itself, so its base is the root.
	const outcome = await listModels(`${root}/v1/models?limit=1000`, {
		"x-api-key": apiKey,
		"anthropic-version": ANTHROPIC_VERSION,
	});
	if (outcome.kind === "ok") return { ok: true, protocol: "anthropic-messages", baseUrl: root, models: outcome.models, windows: outcome.windows };
	outcomes.push(outcome);

	const refused = outcomes.find((o) => o.kind === "auth");
	if (refused && refused.kind === "auth") return { ok: false, problem: "auth", detail: refused.detail };
	return { ok: true, protocol: undefined, baseUrl: base, models: [], windows: {} };
}

/**
 * Sends a tiny request with the given model, to verify the key and find the protocol
 * when the endpoint lists no models.
 */
export async function probeModel(rawBaseUrl: string, apiKey: string, model: string): Promise<ProbeResult> {
	const { base, root } = split(rawBaseUrl);
	const messages = [{ role: "user", content: "hi" }];
	const candidates: Array<{ protocol: Protocol; baseUrl: string; url: string; headers: Record<string, string> }> = [
		...unique([base, `${root}/v1`]).map((prefix) => ({
			protocol: "openai-completions" as const,
			baseUrl: prefix,
			url: `${prefix}/chat/completions`,
			headers: { authorization: `Bearer ${apiKey}` },
		})),
		{
			protocol: "anthropic-messages",
			baseUrl: root,
			url: `${root}/v1/messages`,
			headers: { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
		},
	];
	const outcomes: Outcome[] = [];
	for (const candidate of candidates) {
		const outcome = await call(candidate.url, candidate.headers, { model, messages, max_tokens: 16 });
		if (outcome.kind === "ok") return { ok: true, protocol: candidate.protocol, baseUrl: candidate.baseUrl };
		if (outcome.kind === "unreachable") return { ok: false, problem: "unreachable", detail: outcome.detail };
		outcomes.push(outcome);
	}
	// "No such model" means one protocol took the key, so it outranks the other protocol's refusal.
	for (const problem of ["model", "auth"] as const) {
		const match = outcomes.find((o) => o.kind === problem);
		if (match && match.kind !== "ok") return { ok: false, problem, detail: match.detail };
	}
	const first = outcomes[0];
	return { ok: false, problem: "endpoint", detail: first && first.kind !== "ok" ? first.detail : "" };
}

/** A 16×16 red PNG: small enough for any limit, plain enough that a model that really sees it says "red". */
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGN4JidHEmIY1TCqYfhqAAD1FCIQPGaJtgAAAABJRU5ErkJggg==";
const VISION_QUESTION = "What color is this image? Answer with one word.";

/**
 * Whether the model takes images: asks it the color of a small red square. Refused means no. A reply that names
 * another color means the endpoint dropped the image, so no too; an empty reply (a reasoning model out of tokens)
 * counts as yes. Undefined when the endpoint could not be reached, so a later start can try again.
 */
export async function probeVision(baseUrl: string, apiKey: string, protocol: Protocol, model: string): Promise<boolean | undefined> {
	const base = baseUrl.replace(/\/+$/, "");
	const anthropic = protocol === "anthropic-messages";
	const url = anthropic ? `${base}/v1/messages` : `${base}/chat/completions`;
	const headers: Record<string, string> = anthropic
		? { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" }
		: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
	const content = anthropic
		? [
				{ type: "image", source: { type: "base64", media_type: "image/png", data: RED_PNG } },
				{ type: "text", text: VISION_QUESTION },
			]
		: [
				{ type: "text", text: VISION_QUESTION },
				{ type: "image_url", image_url: { url: `data:image/png;base64,${RED_PNG}` } },
			];
	const body = JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content }] });
	const response = await request(url, { method: "POST", headers, body }, PROBE_TIMEOUT_MS);
	if (!(response instanceof Response)) return undefined;
	const text = await response.text().catch(() => "");
	if (!response.ok) {
		console.error(`[serene] ${model} takes no images: HTTP ${response.status} ${text.slice(0, 200)}`);
		return false;
	}
	const reply = replyText(text);
	if (reply === undefined) return false;
	const sees = reply.trim() === "" || /red|红/i.test(reply);
	if (!sees) console.error(`[serene] ${model} did not see the test image, it answered: ${reply.slice(0, 80)}`);
	return sees;
}

/** The text of an OpenAI or Anthropic reply; undefined when the body is neither. */
function replyText(raw: string): string | undefined {
	try {
		// Trust boundary: a third-party response.
		const body = JSON.parse(raw) as {
			choices?: { message?: { content?: unknown } }[];
			content?: { type?: unknown; text?: unknown }[];
		};
		const openai = body.choices?.[0]?.message?.content;
		if (typeof openai === "string") return openai;
		if (openai === null) return "";
		if (Array.isArray(body.content)) {
			return body.content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("");
		}
		return undefined;
	} catch {
		return undefined;
	}
}

type Outcome = { kind: "ok"; models: string[]; windows: Record<string, number> } | { kind: "auth" | "unreachable" | "model" | "other"; detail: string };

async function listModels(url: string, headers: Record<string, string>): Promise<Outcome> {
	const response = await request(url, { headers }, TIMEOUT_MS);
	if (!(response instanceof Response)) return response;
	if (!response.ok) return failure(response.status, await response.text().catch(() => ""));
	try {
		// Trust boundary: a third-party response; both protocols return { data: [{ id }] }.
		const body = (await response.json()) as { data?: unknown };
		if (!Array.isArray(body.data)) return { kind: "other", detail: "no data array" };
		const ids = new Set<string>();
		const windows: Record<string, number> = {};
		for (const entry of body.data) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			if (typeof record.id !== "string" || !record.id) continue;
			ids.add(record.id);
			// Services that state the window use one of these names (OpenRouter, vLLM, Anthropic, Together…).
			const window = WINDOW_FIELDS.map((field) => record[field]).find(plausible);
			if (window !== undefined) windows[record.id] = window;
		}
		return ids.size > 0 ? { kind: "ok", models: [...ids].sort(), windows } : { kind: "other", detail: "empty list" };
	} catch {
		return { kind: "other", detail: "not json" };
	}
}

async function call(url: string, headers: Record<string, string>, body: unknown): Promise<Outcome> {
	const response = await request(
		url,
		{ method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) },
		PROBE_TIMEOUT_MS,
	);
	if (!(response instanceof Response)) return response;
	const text = await response.text().catch(() => "");
	// A web page answering 200 is not a model API.
	if (response.ok) return looksLikeJson(text) ? { kind: "ok", models: [], windows: {} } : { kind: "other", detail: "not json" };
	// Some models reject max_tokens by name: the endpoint, the key and the model were all accepted.
	if (response.status === 400 && /max_(completion_)?tokens/i.test(text)) return { kind: "ok", models: [], windows: {} };
	return failure(response.status, text);
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response | Outcome> {
	try {
		return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		return { kind: "unreachable", detail: networkReason(error) };
	}
}

function failure(status: number, text: string): Outcome {
	const detail = `HTTP ${status} ${text.slice(0, 200)}`.trim();
	if (status === 401 || status === 403) return { kind: "auth", detail };
	if ((status === 400 || status === 404 || status === 422) && /model/i.test(text)) return { kind: "model", detail };
	return { kind: "other", detail };
}

/** A short reason for a failed fetch: ENOTFOUND, ECONNREFUSED, TIMEOUT, CERT and so on. */
function networkReason(error: unknown): string {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "TIMEOUT";
	const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
	const code = typeof cause?.code === "string" ? cause.code : "";
	if (/CERT|SSL|TLS/i.test(code)) return "CERT";
	return code || (error instanceof Error ? error.message : String(error));
}

function looksLikeJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

function split(rawBaseUrl: string): { base: string; root: string } {
	const base = rawBaseUrl.trim().replace(/\/+$/, "");
	return { base, root: base.replace(/\/v1$/, "") };
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}
