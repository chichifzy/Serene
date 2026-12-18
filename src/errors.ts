// What the page says when a request fails instead of showing the raw exception: a sentence in the user's words, the
// kind of failure, and the exception itself kept underneath for whoever wants it.

/** How a failure is put to the page: an error event, or a message of hers marked failed. */
export interface Failure {
	/** A few words for the card's heading: "端点繁忙". */
	label: string;
	/** One short line: what happened, in plain words. */
	title: string;
	/** One sentence: what to do, or what it means. For a failure nothing recognizes, what came back. */
	detail: string;
	/** The exception as it came, for the line under the card. */
	raw: string;
	/** Waits before it is worth trying again. */
	retryAfterMs?: number;
}

// Exception class names, as providers and litellm-style proxies nest them in their messages.
const CLASS_NAMES = /(?:^|[\s:])([A-Z][A-Za-z_]*(?:Error|Exception))\b/g;

type Kind = "busy" | "rate" | "auth" | "network" | "timeout" | "quota" | "context" | "model" | "unknown";

/** Orders the kinds by how well a word alone proves them, so a message naming several is read by the strongest. */
const KIND_ORDER: Kind[] = ["busy", "rate", "auth", "timeout", "quota", "context", "network", "model", "unknown"];

const KIND_RULES: { kind: Kind; pattern: RegExp }[] = [
	{ kind: "busy", pattern: /concurrency limit|too many concurrent|concurrent (requests?|sessions?)|server (is )?busy|overloaded|capacity|排队|并发/i },
	{ kind: "rate", pattern: /rate limit|rate_limit|429|throttl|too many requests|限流|请求过多/i },
	{ kind: "auth", pattern: /\b401\b|\b403\b|unauthori[sz]ed|invalid (api[ _-]?key|token)|authentication|permission denied|forbidden|密钥|鉴权|认证/i },
	{ kind: "timeout", pattern: /timed? ?out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|超时/i },
	{ kind: "quota", pattern: /insufficient|quota|billing|credit|balance|余额|额度/i },
	{ kind: "context", pattern: /context (length|window)|maximum context|prompt is too long|too many tokens|上下文/i },
	{ kind: "network", pattern: /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed|network|DNS|connection/i },
	{ kind: "model", pattern: /\b404\b|model not found|does not exist|not supported|unsupported|模型/i },
];

const KIND_TEXT: Record<Kind, { label: string; title: string; detail: string }> = {
	busy: {
		label: "端点繁忙",
		title: "端点的额度正被占满，这一句没送出去",
		detail: "同一个账号同时在跑的请求太多（别的终端或同事在用），等一会儿再试一次就好。",
	},
	rate: {
		label: "限流",
		title: "请求太密，被限流了",
		detail: "稍等几秒再发，连着发得太快就会这样。",
	},
	auth: {
		label: "密钥或权限",
		title: "这次请求没通过鉴权",
		detail: "在设置里看看密钥和接口地址，换了或过期了都要重新填一次。",
	},
	timeout: {
		label: "超时",
		title: "端点迟迟没回话，先断了",
		detail: "网络慢或端点排队长，再试一次；老是超时就该换个地址了。",
	},
	quota: {
		label: "额度",
		title: "账号的额度或余额不够了",
		detail: "端点那边拒绝了这个请求，充值或换个账号之后再试。",
	},
	context: {
		label: "上下文",
		title: "对话太长，超出了模型的上下文",
		detail: "如心会自己压缩一段再发；还不行就把这几句重新说一遍或新开一个对话。",
	},
	network: {
		label: "网络",
		title: "连不上端点",
		detail: "看看网络或代理；地址和端口对不对，在设置里能改。",
	},
	model: {
		label: "模型",
		title: "端点不认这个模型",
		detail: "模型名可能写错了，或这个账号没开通它，在设置里换一个。",
	},
	unknown: {
		label: "出错了",
		title: "这一句没得到回答",
		detail: "再试一次；总是这样就把下面那行交给懂的人看看。",
	},
};

/**
 * The wording inside the wrappers: the last sentence that is not a code location or a traceback header, with the class
 * names taken off and the quotes kept intact ("{'error': {'message': 'Invalid API key'}}").
 */
export function innermost(message: string): string {
	const said = message
		.split(/\r?\n/)
		.map((line) => line.trim())
		.map((line) => line.replace(/^\s*File\s+"[^"]*",\s*line\s+\d+.*$/i, ""))
		.filter((line) => line && !/^Traceback\b/i.test(line) && !/^During handling of the above/.test(line));
	const last = said.at(-1) ?? "";
	return stripClasses(last);
}

/** A line with the chain of class names in front of its wording taken away. */
function stripClasses(line: string): string {
	let text = line;
	for (let before = ""; before !== text; ) {
		before = text;
		text = text.trim().replace(/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*:\s*/, "");
		const named = CLASS_NAMES.exec(text);
		if (named?.index === 0) text = text.slice(named[0].length);
		else text = text.replace(CLASS_NAMES, "");
		text = text.replace(/^[\s:]*-+[\s:]*/, "").trim();
	}
	return text.replace(/\s+/g, " ");
}

/**
 * The kind of failure a message names. What the endpoint said comes first, since a wrapper reads as "APIConnectionError"
 * even when the endpoint refused for another reason; the whole message is the fallback.
 */
export function kindOf(message: string): Kind {
	return kindFrom(innermost(message)) ?? kindFrom(message) ?? "unknown";
}

function kindFrom(message: string): Kind | undefined {
	for (const kind of KIND_ORDER) {
		const rule = KIND_RULES.find((item) => item.kind === kind);
		if (rule?.pattern.test(message)) return kind;
	}
	return undefined;
}

/**
 * Turns what came back into a card the page can show. A wrapper of wrappers ("litellm.APIConnectionError:
 * APIConnectionError: OpenAIException - litellm.InternalServerError: …", also as Python prints one) is read by the
 * wording inside all of them, so the page gets the line the endpoint actually said and not the chain around it.
 */
export function readError(message: string): Failure {
	const raw = message.replace(/\s+/g, " ").trim();
	const retry = retryAfterMs(raw);
	if (!raw) return { ...KIND_TEXT.unknown, raw: "" };
	// Nothing that reads like an exception is a message meant for a person already ("请求失败（502）").
	if (!CLASS_NAMES.test(raw)) return { ...KIND_TEXT.unknown, detail: raw.slice(0, 200), raw, retryAfterMs: retry };
	CLASS_NAMES.lastIndex = 0;
	const kind = kindOf(message);
	const text = KIND_TEXT[kind];
	const said = innermost(message);
	const detail = said && said.length <= 200 ? said : text.detail;
	return { label: text.label, title: text.title, detail, raw, retryAfterMs: retry };
}

/** How long to hold back before trying the same thing again, when the message says. */
export function retryAfterMs(message: string): number | undefined {
	const seconds = /\bretry[- ]after[:\s]*(\d+)/i.exec(message) ?? /try again in (\d+)\s*(?:s|seconds?)/i.exec(message);
	if (seconds) return Math.min(60_000, Number(seconds[1]) * 1000);
	const minutes = /\bretry[- ]after[:\s]*(\d+)\s*(?:m|minutes?)/i.exec(message);
	if (minutes) return Math.min(10 * 60_000, Number(minutes[1]) * 60_000);
	return undefined;
}
