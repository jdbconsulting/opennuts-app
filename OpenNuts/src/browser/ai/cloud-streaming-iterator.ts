/**
 * Adapter -- ``openai`` SDK's ``ChatCompletionStream`` / ``ChatCompletionStreamingRunner``
 * event stream  ->  Theia AI's ``AsyncIterable<LanguageModelStreamResponsePart>``.
 *
 * Near-direct port of the upstream
 * ``@theia/ai-openai/lib/node/openai-streaming-iterator.js`` shipped
 * by Theia 1.71.1. It lives in the OpenNuts extension rather than the
 * upstream package because the upstream package's ``LanguageModel``
 * registration only fires in a Node backend (see frontend-module vs
 * backend-module in @theia/ai-openai); the browser-only OpenNuts
 * deploy has no Node backend so we re-host this small helper.
 *
 * Behavioural intent (kept verbatim from upstream):
 *
 *   - ``message`` events with role 'tool' surface as completed
 *     tool-call results.
 *   - ``chunk`` events emit a text/tool_call/usage/reasoning part
 *     depending on the chunk shape.
 *   - ``end`` cleans up listeners and resolves outstanding ``next()``s.
 *   - ``error`` / ``abort`` propagate as a terminal rejection.
 *
 * The class is deliberately a self-contained iterator (rather than an
 * async generator) so that ``cancellationToken.onCancellationRequested``
 * can deterministically abort the underlying SDK runner.
 */

import {
    LanguageModelStreamResponsePart,
    ToolCall,
    ToolCallResult,
} from '@theia/ai-core/lib/common/language-model';
import {
    CancellationError,
    CancellationToken,
    DisposableCollection,
} from '@theia/core';
import { Deferred } from '@theia/core/lib/common/promise-util';

/**
 * Minimal structural type covering both ``ChatCompletionStream`` and
 * ``ChatCompletionStreamingRunner``. The OpenAI SDK doesn't export a
 * common supertype that's stable across minor versions, so we depend
 * only on the event-emitter methods we actually use. Both classes
 * extend ``AbstractChatCompletionRunner`` which provides exactly this
 * surface.
 */
interface RunnerLike {
    on(event: string, fn: (...args: unknown[]) => void): this;
    once(event: string, fn: (...args: unknown[]) => void): this;
    off(event: string, fn: (...args: unknown[]) => void): this;
    abort(): void;
}

interface ChatChunk {
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    choices?: Array<{
        delta?: {
            content?: string;
            tool_calls?: ToolCall[];
            // ``role`` and other delta fields are allowed but we
            // don't act on them directly.
            [key: string]: unknown;
        };
    }>;
}

interface ChatSnapshot {
    choices?: Array<{ message?: Record<string, unknown> }>;
}

interface ToolMessageEvent {
    role?: string;
    tool_call_id?: string;
    content?: unknown;
}

export class CloudStreamingAsyncIterator implements AsyncIterableIterator<LanguageModelStreamResponsePart> {
    private readonly requestQueue: Array<Deferred<IteratorResult<LanguageModelStreamResponsePart>>> = [];
    private readonly messageCache: LanguageModelStreamResponsePart[] = [];
    private done = false;
    private terminalError: unknown = undefined;
    private readonly toDispose = new DisposableCollection();
    private readonly runner: RunnerLike;

    constructor(runner: RunnerLike, cancellationToken?: CancellationToken) {
        this.runner = runner;

        this.listen('error', (...args) => {
            const error = args[0];
            console.error('[OpenNuts AI] error in chat completion stream:', error);
            this.terminalError = error;
            this.dispose();
        });
        this.listen('abort', () => {
            this.terminalError = new CancellationError();
            this.dispose();
        }, true);
        this.listen('message', (...args) => {
            const message = args[0] as ToolMessageEvent;
            if (message && message.role === 'tool') {
                this.handleIncoming({
                    tool_calls: [{
                        id: message.tool_call_id,
                        finished: true,
                        result: tryParseToolResult(message.content),
                    }],
                });
            }
        });
        this.listen('end', () => {
            this.dispose();
        }, true);
        this.listen('chunk', (...args) => {
            const chunk = args[0] as ChatChunk | undefined;
            const snapshot = args[1] as ChatSnapshot | undefined;
            if (!chunk) return;

            // Usage parts come on the final chunk when we request
            // ``stream_options: { include_usage: true }``.
            if (chunk.usage) {
                const inputTokens = chunk.usage.prompt_tokens ?? 0;
                const outputTokens = chunk.usage.completion_tokens ?? 0;
                if (inputTokens > 0 || outputTokens > 0) {
                    this.handleIncoming({
                        input_tokens: inputTokens,
                        output_tokens: outputTokens,
                    });
                }
            }

            // o-series reasoning tokens land on a non-standard
            // ``message.reasoning`` field. Surface them as thinking
            // parts and scrub them from the snapshot so the SDK's
            // own internal accumulator doesn't choke on a field it
            // doesn't recognise.
            const snapshotMsg = snapshot?.choices?.[0]?.message;
            if (snapshotMsg && 'reasoning' in snapshotMsg) {
                const reasoning = snapshotMsg['reasoning'];
                if (typeof reasoning === 'string' && reasoning.length > 0) {
                    this.handleIncoming({ thought: reasoning, signature: '' });
                }
                delete snapshotMsg['reasoning'];
                delete snapshotMsg['channel'];
                return;
            }

            const delta = chunk.choices?.[0]?.delta;
            if (delta) {
                // The delta shape from the OpenAI Chat Completions
                // API matches Theia's ``TextResponsePart`` /
                // ``ToolCallResponsePart`` shape closely enough that
                // spreading it works: ``content`` becomes the text
                // part, ``tool_calls`` becomes the tool-call part.
                this.handleIncoming({ ...delta } as unknown as LanguageModelStreamResponsePart);
            }
        });

        if (cancellationToken) {
            this.toDispose.push(
                cancellationToken.onCancellationRequested(() => runner.abort()),
            );
        }
    }

    [Symbol.asyncIterator](): AsyncIterableIterator<LanguageModelStreamResponsePart> {
        return this;
    }

    next(): Promise<IteratorResult<LanguageModelStreamResponsePart>> {
        if (this.messageCache.length && this.requestQueue.length) {
            throw new Error('Assertion error: cache and queue should not both be populated.');
        }
        if (this.messageCache.length) {
            return Promise.resolve({ done: false, value: this.messageCache.shift()! });
        }
        if (this.terminalError) {
            return Promise.reject(this.terminalError);
        }
        if (this.done) {
            return Promise.resolve({ done: true, value: undefined });
        }
        const deferred = new Deferred<IteratorResult<LanguageModelStreamResponsePart>>();
        this.requestQueue.push(deferred);
        return deferred.promise;
    }

    private handleIncoming(part: LanguageModelStreamResponsePart): void {
        if (this.messageCache.length && this.requestQueue.length) {
            throw new Error('Assertion error: cache and queue should not both be populated.');
        }
        const waiter = this.requestQueue.shift();
        if (waiter) {
            waiter.resolve({ done: false, value: part });
        } else {
            this.messageCache.push(part);
        }
    }

    private listen(event: string, handler: (...args: unknown[]) => void, once = false): void {
        if (once) {
            this.runner.once(event, handler);
        } else {
            this.runner.on(event, handler);
        }
        this.toDispose.push({ dispose: () => this.runner.off(event, handler) });
    }

    private dispose(): void {
        this.done = true;
        this.toDispose.dispose();
        if (this.terminalError) {
            this.requestQueue.forEach(req => req.reject(this.terminalError));
        } else {
            this.requestQueue.forEach(req => req.resolve({ done: true, value: undefined }));
        }
        this.requestQueue.length = 0;
    }
}

/**
 * Best-effort decode of a ``role: tool`` message ``content`` into a
 * Theia ``ToolCallResult``. The OpenAI SDK passes it through as an
 * opaque ``unknown``; in practice it is either a string of JSON-encoded
 * tool output, or an array of ``{ type: 'text', text: '...' }``
 * blocks for the newer multipart tool-result shape.
 */
function tryParseToolResult(result: unknown): ToolCallResult {
    try {
        if (typeof result === 'string') {
            return JSON.parse(result) as ToolCallResult;
        }
        if (Array.isArray(result)) {
            return {
                content: result.map((part: { text?: string }) => ({
                    type: 'text',
                    text: typeof part.text === 'string' ? part.text : '',
                })),
            };
        }
        return result as ToolCallResult;
    } catch {
        return result as ToolCallResult;
    }
}
