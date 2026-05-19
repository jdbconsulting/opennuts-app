/**
 * Inversify bindings for the OpenNuts frontend extension.
 *
 * The extension drives two pairs of editor/viewer widgets:
 *
 *   .opennuts files
 *     - GmkService                          : kernel WASM client (singleton)
 *     - OpenNutsLanguageContribution        : Monaco language + diagnostics
 *     - OpenNutsViewerWidgetFactory         : per-URI 3D viewer factory
 *     - OpenNutsViewerPairContribution      : enforces 1:1 editor <-> viewer
 *                                             pairing for every .opennuts file
 *
 *   .schemlang files
 *     - SchemlangService                    : language-server WASM client
 *     - SchemlangLanguageContribution       : Monaco language + diagnostics
 *     - SchemlangViewerWidgetFactory        : per-URI schematic viewer factory
 *     - SchemlangViewerPairContribution     : same 1:1 editor <-> viewer
 *                                             pairing for every .schemlang file
 *
 * The viewer widgets themselves are NOT bound in the root container --
 * each factory creates a child container per widget so it can inject
 * the URI-specific options (see opennuts-viewer-contribution.ts and
 * schemlang-viewer-contribution.ts).
 */

import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import {
    FrontendApplicationContribution,
    KeybindingContribution,
    WidgetFactory,
} from '@theia/core/lib/browser';
import { UserWorkingDirectoryProvider } from '@theia/core/lib/browser/user-working-directory-provider';
import { ContainerModule } from '@theia/core/shared/inversify';
import { FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';

import './style/opennuts.css';
import './style/schemlang.css';
import './style/explorer.css';
import './style/opennuts-light-theme.css';

import { OpenNutsCommandContribution, OpenNutsMenuContribution } from './OpenNuts-contribution';
import { GmkService } from './kernel/gmk-service';
import { OpenNutsLanguageContribution } from './language/opennuts-language-contribution';
import {
    OpenNutsViewerPairContribution,
    createOpenNutsViewerFactory,
} from './viewer/opennuts-viewer-contribution';
import { bindOpenNutsViewerPreferences } from './viewer/viewer-preferences';

import { SchemlangService } from './schemlang/schemlang-service';
import { SchemlangLanguageContribution } from './schemlang/schemlang-language-contribution';
import {
    SchemlangViewerPairContribution,
    createSchemlangViewerFactory,
} from './schemlang/schemlang-viewer-contribution';

import { DefaultChatAgentId, FallbackChatAgentId } from '@theia/ai-chat/lib/common/chat-agent-service';
import { OrchestratorChatAgentId } from '@theia/ai-ide/lib/common/orchestrator-chat-agent';
import { UniversalChatAgentId } from '@theia/ai-ide/lib/common/universal-chat-agent';
import {
    LanguageModelFrontendDelegate,
    LanguageModelRegistryFrontendDelegate,
} from '@theia/ai-core/lib/common/language-model-delegate';

import { AboutDialog } from '@theia/core/lib/browser/about-dialog';

import { AuthService } from './auth/auth-service';
import { AuthStatusBarContribution } from './auth/auth-status-bar-contribution';
import { bindAccountMenu } from './auth/account-menu/account-menu-contribution';
import { OpenNutsAboutDialog } from './about/opennuts-about-dialog';
import { bindOpenNutsLogo } from './top-bar-logo/opennuts-logo-contribution';
import { CloudLlmContribution } from './ai/cloud-llm-contribution';
import { bindOpenNutsAiPreferences } from './ai/cloud-llm-config';
import { LocalFileSystemProvider } from './local/local-fs-provider';
import { LocalFsContribution } from './local/local-fs-contribution';
import { CloudFileSystemProvider } from './cloud/cloud-fs-provider';
import { CloudFsContribution } from './cloud/cloud-fs-contribution';
import { createOpenNutsExplorerWidget } from './explorer/opennuts-explorer-container';
import { OpenNutsExplorerContribution } from './explorer/opennuts-explorer-contribution';
import { OpenNutsWorkingDirectoryProvider } from './editor/opennuts-working-directory-provider';
import { OpenNutsLightThemeContribution } from './theme/opennuts-light-theme-contribution';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    // Hello-world command kept as a low-cost activation probe.
    bind(CommandContribution).to(OpenNutsCommandContribution);
    bind(MenuContribution).to(OpenNutsMenuContribution);

    // ---- Theme --------------------------------------------------------
    //
    // Register "OpenNuts Light" as a fifth entry in
    // ``workbench.colorTheme`` alongside the four Theia builtins. It's
    // a thin chrome-only re-skin of "Light (Theia)" with stronger
    // borders, a darker sidebar and a more visible Monaco scrollbar
    // (see ``theme/opennuts-light-theme-contribution.ts`` and
    // ``style/opennuts-light-theme.css``). Bound first so its
    // ``initialize()`` runs as early as possible in
    // FrontendApplication.startContributions -- minimising the brief
    // flash of the default theme that always happens on reload when a
    // non-builtin theme is selected.
    bind(OpenNutsLightThemeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(OpenNutsLightThemeContribution);

    // ---- OpenNuts (.opennuts) ---------------------------------------
    bind(GmkService).toSelf().inSingletonScope();

    // 3D viewer mouse + modifier settings. Adds two preferences:
    // ``opennuts.viewer.controls.preset`` and
    // ``opennuts.viewer.controls.bindings``. Each ``OpenNutsViewerWidget``
    // injects PreferenceService and reads both at refresh-time.
    bindOpenNutsViewerPreferences(bind);

    bind(OpenNutsLanguageContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(OpenNutsLanguageContribution);

    // Per-URI viewer widget factory. We bind via toDynamicValue so the
    // factory can access the parent inversify container directly (the
    // standard pattern -- see node_modules/@theia/terminal/.../terminal-
    // frontend-module.ts).
    bind(WidgetFactory).toDynamicValue(createOpenNutsViewerFactory).inSingletonScope();

    bind(OpenNutsViewerPairContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(OpenNutsViewerPairContribution);
    bind(CommandContribution).toService(OpenNutsViewerPairContribution);
    bind(MenuContribution).toService(OpenNutsViewerPairContribution);
    bind(KeybindingContribution).toService(OpenNutsViewerPairContribution);

    // ---- SchemLang (.schemlang) -------------------------------------
    bind(SchemlangService).toSelf().inSingletonScope();

    bind(SchemlangLanguageContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SchemlangLanguageContribution);

    bind(WidgetFactory).toDynamicValue(createSchemlangViewerFactory).inSingletonScope();

    bind(SchemlangViewerPairContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SchemlangViewerPairContribution);
    bind(CommandContribution).toService(SchemlangViewerPairContribution);
    bind(MenuContribution).toService(SchemlangViewerPairContribution);
    bind(KeybindingContribution).toService(SchemlangViewerPairContribution);

    // ---- Cloud integration ------------------------------------------
    //
    // AuthService is the linchpin: it loads runtime config, runs the
    // Auth0 handshake on app start, and emits state changes that the
    // status bar and cloud-fs contributions both subscribe to.
    bind(AuthService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AuthService);

    bind(AuthStatusBarContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AuthStatusBarContribution);
    bind(CommandContribution).toService(AuthStatusBarContribution);

    // Top-bar "Account" chip (avatar + name on the right of the menu
    // bar, opens a native Theia dropdown with Sign In / Account
    // Preferences / Sign Out). Self-contained behind a single helper
    // so dropdown items can be added without touching this file.
    bindAccountMenu(bind);

    // ---- AI -------------------------------------------------------------
    //
    // Browser-only Theia doesn't load any of the upstream
    // ``@theia/ai-<provider>`` packages because they implement their
    // LanguageModels in ``lib/node/``. CloudLlmContribution registers
    // OpenAI-compatible models that route through
    // ``opennuts-server``'s AiProxyFunction (Auth0-gated SSE Lambda),
    // so the API key stays on the server. See
    // ``ai/cloud-llm-contribution.ts``.
    bindOpenNutsAiPreferences(bind);
    bind(CloudLlmContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(CloudLlmContribution);

    // CRITICAL fix for browser-only Theia + AI:
    //
    // ``@theia/ai-core``'s ``FrontendLanguageModelRegistryImpl.init()``
    // does
    //
    //     Promise.allSettled([
    //         this.registryDelegate.getLanguageModelDescriptions(),
    //         ...contributions,
    //     ]).then(() => this.markInitialized());
    //
    // ``registryDelegate`` is a JSON-RPC proxy to the (non-existent)
    // backend at ``/services/languageModelRegistryDelegatePath``. In
    // browser-only mode @theia/core rebinds RemoteConnectionProvider
    // to ``FrontendOnlyServiceConnectionProvider``, which creates a
    // proxy whose method calls return promises that NEVER resolve
    // (there is no socket). ``Promise.allSettled`` waits forever,
    // ``markInitialized`` is never called, and every later
    // ``await registry.initialized`` (in ``selectLanguageModels``,
    // ``getLanguageModels``, ``patchLanguageModel``, etc.) hangs
    // forever -- presenting as a chat stuck on "Generating..." with
    // zero network traffic and no errors.
    //
    // Rebinding both backend delegates to local stubs that resolve
    // immediately lets the registry initialise normally; the
    // ``addLanguageModels`` path we use from ``CloudLlmContribution``
    // is unaffected.
    rebind(LanguageModelRegistryFrontendDelegate).toConstantValue({
        getLanguageModelDescriptions: async () => [],
    });
    rebind(LanguageModelFrontendDelegate).toConstantValue({
        cancel: () => { /* no backend models to cancel */ },
        request: async () => {
            // Only invoked by ``createFrontendLanguageModel`` for
            // models the registry received from the backend over
            // RPC. We never register such models (every model goes
            // in via ``addLanguageModels`` from
            // ``CloudLlmContribution`` and ships its own ``request``
            // implementation), so this path is unreachable.
            throw new Error(
                '[OpenNuts AI] backend language-model delegate is not available in browser-only mode',
            );
        },
    });

    // The upstream ``@theia/ai-ide`` package ships several chat agents
    // (Coder, Orchestrator, Universal, Architect, ...) but does NOT
    // bind ``DefaultChatAgentId`` or ``FallbackChatAgentId``; Theia
    // expects each IDE distribution to pick its own defaults. Without
    // these bindings the chat service has no idea which agent to
    // route to when the user types a plain message and dies with
    // "No agent was found to handle this request." (see
    // ``@theia/ai-chat/.../chat-service.js`` ``getAgent``).
    //
    // Orchestrator inspects the prompt and dispatches to the best
    // sub-agent (Coder for code edits, Architect for design, etc.),
    // so it's the right default for a coding-focused IDE. Universal
    // is the generic-purpose fallback in case Orchestrator itself is
    // disabled in user settings.
    bind(DefaultChatAgentId).toConstantValue({ id: OrchestratorChatAgentId });
    bind(FallbackChatAgentId).toConstantValue({ id: UniversalChatAgentId });

    // Local-disk file access via the File System Access API.
    //
    // FileServiceContribution is bound on the provider itself because
    // FileService.init() synchronously asks the inversify container for
    // all FileServiceContributions in its @postConstruct; we must keep
    // the contribution's dependency graph sync-resolvable. The
    // companion ``LocalFsContribution`` carries the heavier deps
    // (WorkspaceService, MessageService, etc.) and only participates as
    // FrontendApplicationContribution + CommandContribution.
    bind(LocalFileSystemProvider).toSelf().inSingletonScope();
    bind(FileServiceContribution).toService(LocalFileSystemProvider);
    bind(LocalFsContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(LocalFsContribution);
    bind(CommandContribution).toService(LocalFsContribution);

    // opennuts-server-backed cloud projects. Same split as above.
    bind(CloudFileSystemProvider).toSelf().inSingletonScope();
    bind(FileServiceContribution).toService(CloudFileSystemProvider);
    bind(CloudFsContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(CloudFsContribution);
    bind(CommandContribution).toService(CloudFsContribution);

    // ---- Explorer fork ------------------------------------------------
    //
    // Replace the upstream FileNavigatorWidget binding with a builder
    // that produces our OpenNutsExplorerWidget. The Theia
    // ``WidgetFactory`` for the ``files`` view id (bound in
    // navigator-frontend-module) does
    //
    //     container.get(FileNavigatorWidget)
    //
    // to materialise the widget, so a single ``rebind`` at this slot
    // swaps in our subclass everywhere -- view container, command
    // palette, layout migrations -- without forking the upstream view
    // wiring.
    rebind(FileNavigatorWidget).toDynamicValue(
        ctx => createOpenNutsExplorerWidget(ctx.container),
    );

    bind(OpenNutsExplorerContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(OpenNutsExplorerContribution);

    // ---- File-dialog working directory --------------------------------
    //
    // The base UserWorkingDirectoryProvider falls back to the user's
    // home directory, which in browser-only mode is an empty string
    // and causes File > Save / Save As to silently no-op (the file
    // dialog can't resolve the empty URI). Default to the OPFS root
    // instead, which is always present in our target.
    rebind(UserWorkingDirectoryProvider).to(OpenNutsWorkingDirectoryProvider).inSingletonScope();

    // ---- Help > About -------------------------------------------------
    //
    // Swap the upstream AboutDialog for our branded variant. The
    // ``OPEN_ABOUT_DIALOG`` command in @theia/core resolves the dialog
    // via ``container.get(AboutDialog)``, so one rebind replaces it
    // wherever the menu / command palette opens it from.
    rebind(AboutDialog).to(OpenNutsAboutDialog).inSingletonScope();

    // ---- Top-bar logo -------------------------------------------------
    //
    // Replace Theia's stock 32x18 logo slot on the far left of
    // ``#theia-top-panel`` with our branded mark. Hover shows the
    // build revision (SemVer + git SHA + dirty flag + timestamp);
    // click opens the About dialog. Everything else inherited from
    // BrowserMenuBarContribution (menu bar layout, visibility prefs)
    // stays unchanged.
    bindOpenNutsLogo(rebind);
});
