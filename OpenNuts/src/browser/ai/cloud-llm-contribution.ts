/**
 * Frontend application contribution -- wires the OpenNuts cloud
 * LanguageModel(s) into Theia AI's ``LanguageModelRegistry``.
 *
 * Lifecycle:
 *
 *   1. ``onStart`` (called once, after the inversify container is
 *      ready and Theia has finished routing core widgets):
 *        - read the cloud config (loaded by AuthService.onStart)
 *        - bail with a warning if ``aiProxyBaseUrl`` is empty
 *        - read the model-list preference (or its default)
 *        - construct one ``CloudOpenAiLanguageModel`` per entry
 *        - register them with ``LanguageModelRegistry.addLanguageModels``
 *        - patch their status based on the current auth state
 *
 *   2. ``AuthService.onDidChangeState`` -- whenever the user signs in
 *      or out, patch each model's ``status`` (ready vs unavailable).
 *      The registry's ``onChange`` event drives the chat UI to
 *      refresh the model selector and the "No Language Model
 *      Providers Available" message disappears the moment the user
 *      authenticates.
 *
 *   3. Preference changes (``ai-features.openNuts.models``) -- not
 *      handled in v1. Re-evaluate when we have evidence that anyone
 *      wants to extend the list at runtime without restarting.
 */

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ILogger } from '@theia/core';
import {
    LanguageModelRegistry,
    type LanguageModel,
} from '@theia/ai-core/lib/common/language-model';

import { AuthService, AuthState } from '../auth/auth-service';
import { CloudOpenAiLanguageModel } from './cloud-openai-language-model';
import {
    DEFAULT_OPENNUTS_MODELS,
    makeModelId,
} from './cloud-llm-config';

@injectable()
export class CloudLlmContribution implements FrontendApplicationContribution {

    @inject(AuthService)
    protected readonly auth!: AuthService;

    @inject(LanguageModelRegistry)
    protected readonly registry!: LanguageModelRegistry;

    @inject(ILogger)
    protected readonly logger!: ILogger;

    private models: CloudOpenAiLanguageModel[] = [];

    @postConstruct()
    protected init(): void {
        // Subscribe early so the very first auth-state change after
        // ``onStart`` is captured even if it fires before our own
        // initial status patch lands.
        this.auth.onDidChangeState(state => this.applyAuthState(state));
    }

    async onStart(): Promise<void> {
        // AuthService completes its own ``onStart`` (which loads the
        // cloud config) before contributions order higher than it in
        // the inversify graph run; but the framework gives no
        // ordering guarantee, so we wait politely for the config to
        // be set rather than racing it.
        const config = await this.waitForCloudConfig();
        if (!config.aiProxyBaseUrl) {
            this.logger.warn(
                '[OpenNuts AI] aiProxyBaseUrl is empty in auth-config.json; the cloud LLM provider will not register any models.',
            );
            return;
        }

        const modelNames = [...DEFAULT_OPENNUTS_MODELS];
        for (const name of modelNames) {
            const model = new CloudOpenAiLanguageModel({
                modelName: name,
                id: makeModelId(name),
                proxyBaseUrl: config.aiProxyBaseUrl,
                auth: this.auth,
                logger: this.logger,
            });
            this.models.push(model);
        }

        // Register *as is* (status starts ``unavailable``). The
        // applyAuthState call below patches status if the user is
        // already signed in (e.g. session restored from localStorage).
        this.registry.addLanguageModels(this.models);
        this.logger.info(
            `[OpenNuts AI] registered ${this.models.length} cloud language model(s) via proxy ${config.aiProxyBaseUrl}`,
        );

        // Apply the current auth state immediately. If the user was
        // already signed in when the IDE booted (Auth0 silent
        // refresh succeeded) this flips every model to ready before
        // the chat UI has even rendered.
        this.applyAuthState(this.auth.state);
    }

    private async waitForCloudConfig(): Promise<{ aiProxyBaseUrl: string }> {
        // Try a few times; AuthService.cloudConfig throws until its
        // own onStart completes. 100 ms total upper bound; in
        // practice the config is ready before our own onStart runs.
        for (let i = 0; i < 10; i++) {
            try {
                return this.auth.cloudConfig;
            } catch {
                await new Promise(r => setTimeout(r, 10));
            }
        }
        // Last-ditch attempt -- let the error propagate to the caller.
        return this.auth.cloudConfig;
    }

    private applyAuthState(state: AuthState): void {
        if (this.models.length === 0) return;
        const ready = state.kind === 'authenticated';
        const patch: Partial<LanguageModel> = ready
            ? { status: { status: 'ready' } }
            : { status: { status: 'unavailable', message: 'Sign in to OpenNuts to use AI chat' } };
        for (const model of this.models) {
            void this.registry.patchLanguageModel(model.id, patch);
        }
    }
}
