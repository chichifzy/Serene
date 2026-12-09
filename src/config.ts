// Serene's data directory, the connection settings and the Pi models.json derived from them.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { plausible, resolveWindow } from "./context-window.ts";

export type Protocol = "openai-completions" | "anthropic-messages";

export interface Connection {
	baseUrl: string;
	apiKey: string;
	protocol: Protocol;
	model: string;
	/** Tokens the model can take; refined after an overflow error (see context-window.ts). */
	contextWindow: number;
	/** Whether the model takes images, found by a small request at setup (discovery.ts probeVision). Undefined: not tried yet. */
	vision?: boolean;
}

/** Pi provider id under which Serene registers the user's endpoint. */
export const PROVIDER_ID = "serene";

/** Root of everything Serene stores: connection, Pi settings, sessions, skills, mcp.json. */
export const DATA_DIR = process.env.SERENE_HOME ?? join(homedir(), ".serene");
export const SESSIONS_DIR = join(DATA_DIR, "sessions");
const CONNECTION_FILE = join(DATA_DIR, "connection.json");
const MODELS_FILE = join(DATA_DIR, "models.json");
const PREFERENCES_FILE = join(DATA_DIR, "preferences.json");

/** Ordinary actions pass. Important actions: 0 user approval, 1 isolated AI review, 2 bypass. */
export type TrustLevel = 0 | 1 | 2;
export const DEFAULT_TRUST: TrustLevel = 0;

/** Whether a value from the page or a file is a trust level. */
export function isTrustLevel(value: unknown): value is TrustLevel {
	return value === 0 || value === 1 || value === 2;
}

/** The saved trust level, or the default. Kept apart from the connection, so changing the model keeps it. */
export function loadTrust(): TrustLevel {
	if (!existsSync(PREFERENCES_FILE)) return DEFAULT_TRUST;
	// Trust boundary: a file the user may have edited by hand.
	try {
		const raw = JSON.parse(readFileSync(PREFERENCES_FILE, "utf8")) as { trust?: unknown; trustVersion?: unknown };
		if (raw.trustVersion === 2 && isTrustLevel(raw.trust)) return raw.trust;
	} catch {
		// Corrupt or legacy preferences must never opt into AI approval or bypass.
	}
	saveTrust(DEFAULT_TRUST);
	return DEFAULT_TRUST;
}

export function saveTrust(trust: TrustLevel): void {
	mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
	writePrivate(PREFERENCES_FILE, { trust, trustVersion: 2 });
}

/** Reads the saved connection, or undefined before the first setup. */
export function loadConnection(): Connection | undefined {
	if (!existsSync(CONNECTION_FILE)) return undefined;
	// Trust boundary: a file the user may have edited by hand.
	const raw = JSON.parse(readFileSync(CONNECTION_FILE, "utf8")) as Partial<Connection>;
	if (!raw.baseUrl || !raw.apiKey || !raw.model || !raw.protocol) return undefined;
	const contextWindow = plausible(raw.contextWindow) ? raw.contextWindow : resolveWindow(raw.model, undefined);
	const vision = typeof raw.vision === "boolean" ? raw.vision : undefined;
	return { baseUrl: raw.baseUrl, apiKey: raw.apiKey, protocol: raw.protocol, model: raw.model, contextWindow, vision };
}

/** Saves the connection and the matching Pi models.json, both readable by the owner only. */
export function saveConnection(connection: Connection): void {
	mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
	writePrivate(CONNECTION_FILE, connection);
	writePrivate(MODELS_FILE, {
		providers: {
			[PROVIDER_ID]: {
				name: "Serene",
				baseUrl: connection.baseUrl,
				api: connection.protocol,
				apiKey: connection.apiKey,
				// Pi's default User-Agent names pi, its version and the machine; requests go out as Serene instead.
				headers: { "User-Agent": "Serene" },
				// Pi assumes text only for a model it does not know; without "image" it replaces every image with a note.
				// reasoning: Pi turns thinking off for a model not marked as reasoning and never asks for it; some
				// endpoints (glm through the proxy) only stream reasoning_content when asked with reasoning_effort.
				models: [
					{
						id: connection.model,
						contextWindow: connection.contextWindow,
						input: connection.vision ? ["text", "image"] : ["text"],
						// Anthropic models without extended thinking reject the thinking parameter, so only the OpenAI path asks.
						reasoning: connection.protocol === "openai-completions",
						// Pi sends store: false to any endpoint it does not know; the company proxy then drops
						// reasoning_content from the stream, so 如心's thinking never arrives. Leaving store out costs nothing.
						...(connection.protocol === "openai-completions" ? { compat: { supportsStore: false } } : {}),
					},
				],
			},
		},
	});
}

/**
 * Forgets the connection: endpoint, key, model and Pi's caches derived from them.
 * Chat history (sessions/), skills and mcp.json stay.
 */
export function clearConnection(): void {
	for (const name of ["connection.json", "models.json", "auth.json", "models-store.json"]) {
		rmSync(join(DATA_DIR, name), { force: true });
	}
}

function writePrivate(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
}

/** The key with all but its edges hidden, for showing in the page. */
export function maskKey(key: string): string {
	if (key.length <= 8) return "****";
	return `${key.slice(0, 3)}****${key.slice(-4)}`;
}
