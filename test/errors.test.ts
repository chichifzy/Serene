import assert from "node:assert/strict";
import { test } from "node:test";

const { readError, kindOf } = await import("../src/errors.ts");

const CONCURRENCY =
	"litellm.APIConnectionError: APIConnectionError: OpenAIException - litellm.InternalServerError: InternalServerError: Nexus_oaiException - Concurrency limit exceeded for account, please retry later";

test("a chain of wrappers is read by what the endpoint said", () => {
	const failure = readError(CONCURRENCY);
	assert.equal(failure.label, "端点繁忙");
	assert.equal(failure.detail, "Concurrency limit exceeded for account, please retry later");
	assert.equal(failure.raw, CONCURRENCY);
});

test("the exception a Python traceback ends with is what counts", () => {
	const message = [
		"litellm.InternalServerError: InternalServerError: Nexus_oaiException - Concurrency limit exceeded for account, please retry later",
		"Traceback (most recent call last):",
		'  File "/app/proxy/server.py", line 412, in handle_request',
		"openai.APIStatusError: Error code: 401 - {'error': {'message': 'Invalid API key'}}",
	].join("\n");
	const failure = readError(message);
	assert.equal(failure.label, "密钥或权限");
	assert.equal(failure.detail, "Error code: 401 - {'error': {'message': 'Invalid API key'}}");
});

test("a message already meant for a person is left as it is", () => {
	for (const message of ["请求失败（502）", "fetch failed"]) {
		const failure = readError(message);
		assert.equal(failure.detail, message);
		assert.equal(failure.raw, message);
	}
});

test("kinds, and how long to wait", () => {
	assert.equal(kindOf(CONCURRENCY), "busy");
	assert.equal(kindOf("litellm.RateLimitError: RateLimitError: OpenAIException - Error code: 429 - retry after 12 seconds"), "rate");
	assert.equal(kindOf("APIConnectionError: Connection error."), "network");
	assert.equal(readError("RateLimitError: Error code: 429 - retry after 12 seconds").retryAfterMs, 12_000);
	assert.equal(readError("RateLimitError: Error code: 429 - try again in 90 s").retryAfterMs, 60_000);
	assert.equal(readError(CONCURRENCY).retryAfterMs, undefined);
});
