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

import { OpenNutsCommandContribution, OpenNutsMenuContribution } from './OpenNuts-contribution';
import { GmkService } from './kernel/gmk-service';
import { OpenNutsLanguageContribution } from './language/opennuts-language-contribution';
import {
    OpenNutsViewerPairContribution,
    createOpenNutsViewerFactory,
} from './viewer/opennuts-viewer-contribution';

import { SchemlangService } from './schemlang/schemlang-service';
import { SchemlangLanguageContribution } from './schemlang/schemlang-language-contribution';
import {
    SchemlangViewerPairContribution,
    createSchemlangViewerFactory,
} from './schemlang/schemlang-viewer-contribution';

import { AuthService } from './auth/auth-service';
import { AuthStatusBarContribution } from './auth/auth-status-bar-contribution';
import { LocalFileSystemProvider } from './local/local-fs-provider';
import { LocalFsContribution } from './local/local-fs-contribution';
import { CloudFileSystemProvider } from './cloud/cloud-fs-provider';
import { CloudFsContribution } from './cloud/cloud-fs-contribution';
import { createOpenNutsExplorerWidget } from './explorer/opennuts-explorer-container';
import { OpenNutsExplorerContribution } from './explorer/opennuts-explorer-contribution';
import { OpenNutsWorkingDirectoryProvider } from './editor/opennuts-working-directory-provider';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    // Hello-world command kept as a low-cost activation probe.
    bind(CommandContribution).to(OpenNutsCommandContribution);
    bind(MenuContribution).to(OpenNutsMenuContribution);

    // ---- OpenNuts (.opennuts) ---------------------------------------
    bind(GmkService).toSelf().inSingletonScope();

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
});
