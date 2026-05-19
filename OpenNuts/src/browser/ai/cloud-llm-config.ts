/**
 * Configuration surface for the OpenNuts cloud LLM provider.
 *
 * The IDE talks to ``opennuts-server``'s ``AiProxyFunction`` for all
 * LLM calls. Which OpenAI models we expose is intentionally driven
 * by config rather than by what the OpenAI API happens to return:
 * the proxy is just a passthrough, so any model name the upstream
 * account has access to will work. The defaults below are the
 * models we know Theia Coder works well with as of mid-2026; users
 * can edit the preference to add/remove ids without rebuilding.
 *
 * Model id convention matches the upstream ``@theia/ai-openai``
 * package: ``openai/<model>``. Theia's AI Configuration view groups
 * models by vendor prefix, so keeping ``openai/`` here means our
 * models slot in naturally next to any other ``openai/<...>``
 * entries a future contribution might add.
 */

import { PreferenceContribution, PreferenceSchema } from '@theia/core';
import { interfaces } from '@theia/core/shared/inversify';

/**
 * Preference id for the array of OpenAI model names the IDE should
 * expose to Theia Coder. Lives under ``ai-features`` to sit next to
 * the upstream Theia AI preferences in the Settings UI.
 */
export const OPENNUTS_AI_MODELS_PREF = 'ai-features.openNuts.models';

/**
 * Default model list. Order matters -- it dictates the picker
 * ordering in the AI Configuration view, and the first entry is
 * what Theia Coder picks if the user hasn't switched manually.
 *
 * IMPORTANT: ``gpt-5.5`` must be present. Theia's built-in
 * ``default/code`` and ``default/universal`` aliases (declared in
 * ``@theia/ai-core``'s ``DefaultLanguageModelAliasRegistry``) target
 * ``openai/gpt-5.5`` as their OpenAI fallback. If we ship the IDE
 * without it, every upstream agent (Coder, Orchestrator,
 * Architect, ...) is left without a model and the chat dies with
 * "No agent was found to handle this request". Keep this list
 * aligned with the upstream alias defaults whenever Theia bumps
 * its AI core.
 *
 * Older 4.x names are kept for accounts that haven't been
 * upgraded to the 5.x tier yet; users can switch via the AI
 * Configuration view, or edit ``ai-features.openNuts.models`` to
 * trim the list.
 */
export const DEFAULT_OPENNUTS_MODELS: ReadonlyArray<string> = [
    'gpt-5.5',
    'gpt-5.5-pro',
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-4o',
    'gpt-4o-mini',
];

export const OPENNUTS_AI_PREFERENCES_SCHEMA: PreferenceSchema = {
    title: 'AI Features',
    properties: {
        [OPENNUTS_AI_MODELS_PREF]: {
            type: 'array',
            items: { type: 'string' },
            default: [...DEFAULT_OPENNUTS_MODELS],
            title: 'AI Features',
            markdownDescription:
                'OpenAI model identifiers (e.g. `gpt-4o`, `gpt-4.1-mini`) the OpenNuts cloud LLM provider should expose to Theia Coder. ' +
                'The IDE prefixes each entry with `openai/` when registering with the Theia AI registry, so the displayed model id in chat will be `openai/<model>`. ' +
                'Edits take effect immediately -- removed models disappear from the chat selector and added models appear without a restart.',
        },
    },
};

/** Vendor / provider tag used in model metadata and id prefix. */
export const OPENNUTS_LLM_VENDOR = 'openai';

/**
 * Helper -- compose a full model id from a bare model name. Kept as
 * a function so the prefix logic is in one place.
 */
export function makeModelId(modelName: string): string {
    return `${OPENNUTS_LLM_VENDOR}/${modelName}`;
}

/** Inversify symbol for the preference contribution wiring. */
export function bindOpenNutsAiPreferences(bind: interfaces.Bind): void {
    bind(PreferenceContribution).toConstantValue({ schema: OPENNUTS_AI_PREFERENCES_SCHEMA });
}
