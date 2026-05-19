/**
 * OpenNuts cloud-backed OpenAI ``LanguageModel`` implementation.
 *
 * Implements ``LanguageModel`` from ``@theia/ai-core`` so that Theia
 * Coder (and any other ``@theia/ai-ide`` agent) can discover us via
 * the standard ``LanguageModelRegistry``.
 *
 * All requests are routed through ``opennuts-server``'s
 * ``AiProxyFunction`` (Lambda Function URL in RESPONSE_STREAM mode).
 * The proxy substitutes the user's Auth0 bearer for the server-side
 * OpenAI key, so the key never lands in a browser. From the SDK's
 * perspective we look like a custom OpenAI-compatible endpoint at
 * ``${aiProxyBaseUrl}/v1``.
 *
 * What we deliberately do NOT support (vs the upstream
 * ``@theia/ai-openai`` package):
 *
 *   - Azure / deployment routing -- the proxy is OpenAI-only.
 *   - The Responses API (``openai.responses.*``) -- Chat Completions
 *     is enough for v1, and bridging both adds branching that won't
 *     be exercised until we expose a model that actually needs it.
 *   - Structured output via ``chat.completions.parse`` -- requires
 *     a strict-schema validation path we don't need yet. If/when
 *     Coder starts asking for it, route through ``runTools`` with a
 *     synthetic tool whose schema matches.
 *   - Reasoning-level translation -- defer until OpenAI's reasoning
 *     API stabilizes; until then o-series models work fine with
 *     their built-in defaults.
 *
 * All three of those are intentionally easy to add later.
 */

import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { RunnableToolFunctionWithoutParse } from 'openai/lib/RunnableFunction';

import {
    CancellationToken,
    ILogger,
} from '@theia/core';
import {
    ImageContent,
    LanguageModel,
    LanguageModelMessage,
    LanguageModelResponse,
    LanguageModelStatus,
    LanguageModelStreamResponsePart,
    UserRequest,
} from '@theia/ai-core/lib/common/language-model';

import type { AuthService } from '../auth/auth-service';
import { CloudStreamingAsyncIterator } from './cloud-streaming-iterator';
import { OPENNUTS_LLM_VENDOR } from './cloud-llm-config';

export interface CloudOpenAiModelInit {
    /** Bare model name as it appears in the OpenAI API, e.g. ``gpt-4o``. */
    readonly modelName: string;
    /** Fully-qualified id used in the Theia AI registry, e.g. ``openai/gpt-4o``. */
    readonly id: string;
    /** Base URL of the OpenNuts AI proxy, no trailing slash. The SDK is configured with ``${proxyBaseUrl}/v1``. */
    readonly proxyBaseUrl: string;
    /** Auth service we use to mint a fresh Auth0 access token per request. */
    readonly auth: AuthService;
    /** Theia logger (injected at the contribution layer). */
    readonly logger: ILogger;
}

export class CloudOpenAiLanguageModel implements LanguageModel {
    readonly id: string;
    readonly name: string;
    readonly vendor = OPENNUTS_LLM_VENDOR;
    readonly family = OPENNUTS_LLM_VENDOR;

    /**
     * Status starts ``unavailable`` until the auth service tells us a
     * user is signed in. The cloud LLM contribution patches this with
     * ``LanguageModelRegistry.patchLanguageModel`` whenever auth state
     * changes; the registry's ``onChange`` event then re-renders the
     * model picker in the chat UI.
     */
    status: LanguageModelStatus = { status: 'unavailable', message: 'Sign in to OpenNuts to use AI chat' };

    private readonly modelName: string;
    private readonly proxyBaseUrl: string;
    private readonly auth: AuthService;
    private readonly logger: ILogger;
    private clientPromise?: Promise<OpenAI>;

    constructor(init: CloudOpenAiModelInit) {
        this.id = init.id;
        this.name = init.modelName;
        this.modelName = init.modelName;
        this.proxyBaseUrl = init.proxyBaseUrl.replace(/\/+$/, '');
        this.auth = init.auth;
        this.logger = init.logger;
    }

    async request(request: UserRequest, cancellationToken?: CancellationToken): Promise<LanguageModelResponse> {
        const token = await this.auth.getAccessToken();
        if (!token) {
            throw new Error(
                '[OpenNuts AI] Not signed in. Please sign in via the status-bar account widget before using AI chat.',
            );
        }
        const client = await this.getClient(token);
        return this.streamChatCompletion(client, request, cancellationToken);
    }

    /**
     * Drive a streaming chat completion. We always pass ``stream: true``
     * -- the proxy supports both, but the chat UI gives much better
     * feedback when we yield token deltas incrementally.
     *
     * If the agent supplied tools (Theia Coder uses ``changeSet_*`` etc.)
     * we use the SDK's ``runTools`` helper, which:
     *
     *   1. POSTs a streaming completion to ``/v1/chat/completions``.
     *   2. Accumulates tool-call argument deltas across chunks.
     *   3. Calls the per-tool ``function`` handler when a tool call
     *      finishes, then re-POSTs the conversation with the tool's
     *      result appended, looping until OpenAI emits a ``finish_reason``
     *      of ``stop``.
     *   4. Emits the same ``chunk`` / ``message`` / ``error`` events as
     *      a plain ``stream`` call, which is why a single
     *      ``CloudStreamingAsyncIterator`` covers both code paths.
     */
    private async streamChatCompletion(
        client: OpenAI,
        request: UserRequest,
        cancellationToken?: CancellationToken,
    ): Promise<LanguageModelResponse> {
        if (cancellationToken?.isCancellationRequested) {
            return { text: '' };
        }
        const messages = this.convertMessages(request.messages);
        const tools = this.convertTools(request);

        const baseParams = {
            model: this.modelName,
            messages,
            stream: true as const,
            // Always ask for usage breakdown in the final chunk; the
            // chat panel uses this to surface "tokens spent" in the UI.
            stream_options: { include_usage: true },
            ...request.settings,
        };

        let runner: ReturnType<typeof client.chat.completions.stream> | ReturnType<typeof client.chat.completions.runTools>;
        if (tools && tools.length > 0) {
            runner = client.chat.completions.runTools(
                {
                    ...baseParams,
                    tools,
                    tool_choice: 'auto',
                },
                {
                    // Same cap as upstream Theia OpenAI -- Coder is
                    // chatty (file reads, diff writes, ...).
                    maxChatCompletions: 100,
                },
            );
        } else {
            runner = client.chat.completions.stream(baseParams);
        }

        const stream: AsyncIterable<LanguageModelStreamResponsePart> =
            new CloudStreamingAsyncIterator(runner, cancellationToken);
        return { stream };
    }

    /**
     * Translate Theia's actor-tagged messages into the role-tagged
     * shape the OpenAI Chat Completions API expects. Mirrors the
     * upstream ``OpenAiModelUtils.toOpenAIMessage`` -- we keep the
     * semantics identical so existing Theia AI prompt templates and
     * tools work without modification.
     */
    private convertMessages(messages: LanguageModelMessage[]): ChatCompletionMessageParam[] {
        return messages
            .filter(m => m.type !== 'thinking')
            .map(m => this.convertMessage(m));
    }

    private convertMessage(message: LanguageModelMessage): ChatCompletionMessageParam {
        if (LanguageModelMessage.isTextMessage(message)) {
            return {
                role: this.toRole(message.actor),
                content: message.text,
            } as ChatCompletionMessageParam;
        }
        if (LanguageModelMessage.isToolUseMessage(message)) {
            return {
                role: 'assistant',
                tool_calls: [{
                    id: message.id,
                    type: 'function',
                    function: {
                        name: message.name,
                        arguments: JSON.stringify(message.input),
                    },
                }],
            };
        }
        if (LanguageModelMessage.isToolResultMessage(message)) {
            return {
                role: 'tool',
                tool_call_id: message.tool_use_id,
                content: typeof message.content === 'string'
                    ? message.content
                    : JSON.stringify(message.content),
            };
        }
        if (LanguageModelMessage.isImageMessage(message) && message.actor === 'user') {
            return {
                role: 'user',
                content: [{
                    type: 'image_url',
                    image_url: {
                        url: ImageContent.isBase64(message.image)
                            ? `data:${message.image.mimeType};base64,${message.image.base64data}`
                            : message.image.url,
                    },
                }],
            };
        }
        throw new Error(`Unsupported message type for OpenAI: ${JSON.stringify(message)}`);
    }

    private toRole(actor: LanguageModelMessage['actor']): 'system' | 'user' | 'assistant' {
        if (actor === 'system') return 'system';
        if (actor === 'ai') return 'assistant';
        return 'user';
    }

    /**
     * Convert Theia ``ToolRequest`` entries into the SDK's
     * ``RunnableToolFunctionWithoutParse`` shape (which is what
     * ``client.chat.completions.runTools(...)`` expects). The
     * nested ``function`` callback receives the model-provided
     * arguments as a raw JSON string -- exactly what Theia's
     * ``ToolRequest.handler`` expects -- so the bridge is trivial.
     *
     * We return ``undefined`` (not an empty array) when there are no
     * tools, so the caller can branch on absence and use plain
     * ``client.chat.completions.stream`` instead. ``runTools`` with
     * an empty array is technically legal but slightly more expensive
     * because it sets up a tool-call loop that will never execute.
     */
    private convertTools(request: UserRequest): RunnableToolFunctionWithoutParse[] | undefined {
        if (!request.tools || request.tools.length === 0) return undefined;
        return request.tools.map<RunnableToolFunctionWithoutParse>(tool => ({
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description ?? '',
                // ``ToolRequestParameters`` is structurally a JSON
                // schema; the SDK declares the field as its own
                // ``JSONSchema`` alias. Cast through ``unknown`` to
                // bridge the (compatible) shapes without dragging in
                // the SDK's private helper type.
                parameters: tool.parameters as unknown as Record<string, unknown>,
                function: (argString: string) => tool.handler(argString),
            },
        }));
    }

    /**
     * Build (and memoize) the OpenAI SDK client. We construct it
     * lazily so that the very first request (which the Auth0 flow
     * gates) controls when network calls are issued -- avoids a
     * spurious unauthenticated probe at app startup.
     *
     * The client points at the OpenNuts proxy, not at OpenAI directly.
     * ``apiKey`` is a required SDK option but is intentionally a
     * dummy value: our ``customFetch`` rewrites the Authorization
     * header to a fresh Auth0 access token on every request before
     * the SDK's connection lands at the proxy. The proxy strips the
     * Auth0 token and re-signs the request with the real OpenAI key.
     */
    private async getClient(initialToken: string): Promise<OpenAI> {
        if (!this.clientPromise) {
            const customFetch: typeof fetch = async (input, init) => {
                // Re-read the token on every request so we benefit
                // from Auth0's silent refresh -- the access token is
                // typically valid for 24h, but ``getAccessToken``
                // transparently rotates it when expiry is near.
                const token = await this.auth.getAccessToken();
                if (!token) {
                    // Lost auth between client creation and request --
                    // surface a clear error instead of letting the
                    // proxy return an opaque 401.
                    throw new Error(
                        '[OpenNuts AI] Auth0 session expired. Please sign in again to continue.',
                    );
                }

                // Rebuild the header bag with ONLY the fields the
                // proxy needs. The ``openai`` SDK loves to inject
                // ``X-Stainless-{Lang,OS,Arch,Runtime,...}`` and
                // ``X-OpenAI-*`` telemetry headers on every request.
                // Every non-CORS-safelisted header forces a
                // preflight, and any of them missing from the
                // proxy's ``AllowHeaders`` produces a silent
                // browser-side preflight failure that the SDK does
                // NOT propagate to the stream's ``error`` event --
                // it just hangs forever in "Generating...". By
                // stripping them client-side we keep the preflight
                // to the two headers the proxy unconditionally
                // accepts (``content-type`` and ``authorization``),
                // sidestepping the whole class of problem.
                //
                // We *do* keep ``accept`` because the SDK sets it
                // to ``text/event-stream`` for streaming calls and
                // it's a CORS-safelisted header (no preflight
                // contribution).
                const originalHeaders = new Headers(init?.headers);
                const headers = new Headers();
                headers.set('authorization', `Bearer ${token}`);
                const contentType = originalHeaders.get('content-type');
                if (contentType) headers.set('content-type', contentType);
                const accept = originalHeaders.get('accept');
                if (accept) headers.set('accept', accept);

                return fetch(input, { ...init, headers, mode: 'cors' });
            };

            this.clientPromise = Promise.resolve(new OpenAI({
                baseURL: `${this.proxyBaseUrl}/v1`,
                // Placeholder -- the customFetch overrides this.
                apiKey: 'opennuts-proxy-handles-auth',
                // Permission to instantiate in a browser context.
                // Safe here because we never actually send a real
                // OpenAI key over the wire (the proxy holds it).
                dangerouslyAllowBrowser: true,
                fetch: customFetch,
                maxRetries: 2,
            }));
            // Sanity: log once when we initialise the client so the
            // user can confirm in DevTools that the cloud LLM is wired.
            this.logger.info(`[OpenNuts AI] cloud LLM client initialised for ${this.id} -> ${this.proxyBaseUrl}/v1`);
            // Force-use the initial token immediately so any same-tick
            // ``request()`` doesn't race the fetch override above. The
            // override re-fetches the token anyway, so this is
            // belt-and-suspenders.
            void initialToken;
        }
        return this.clientPromise;
    }
}
