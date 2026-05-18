/**
 * Container factory for the OpenNuts explorer.
 *
 * Mirrors ``createFileNavigatorContainer`` from @theia/navigator but
 * substitutes our tree / model / widget classes. Every other
 * dependency (decorator service, search service, props, etc.)
 * inherits the upstream defaults so existing functionality -- file
 * decorations, drag-and-drop, search highlighting, context menus --
 * keeps working out of the box.
 *
 * The container is reused by ``OpenNuts-frontend-module``'s rebind
 * of ``FileNavigatorWidget`` so Theia's ``WidgetFactory`` (still
 * keyed on ``FILE_NAVIGATOR_ID``) transparently hands out our
 * subclass.
 */

import { interfaces } from '@theia/core/shared/inversify';
import { createFileTreeContainer } from '@theia/filesystem/lib/browser';
import { FILE_NAVIGATOR_PROPS } from '@theia/navigator/lib/browser/navigator-container';
import { FileNavigatorTree } from '@theia/navigator/lib/browser/navigator-tree';
import { FileNavigatorModel } from '@theia/navigator/lib/browser/navigator-model';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';
import { NavigatorDecoratorService } from '@theia/navigator/lib/browser/navigator-decorator-service';

import { OpenNutsExplorerTree } from './opennuts-explorer-tree';
import { OpenNutsExplorerModel } from './opennuts-explorer-model';
import { OpenNutsExplorerWidget } from './opennuts-explorer-widget';

/**
 * Build the explorer's inversify child container. Wires every
 * upstream interface to our concrete classes so a caller that asks
 * the container for ``FileNavigatorWidget`` (which is how
 * ``createFileNavigatorWidget`` discovers the widget) gets our
 * subclass.
 */
export function createOpenNutsExplorerContainer(parent: interfaces.Container) {
    const child = createFileTreeContainer(parent, {
        tree: OpenNutsExplorerTree,
        model: OpenNutsExplorerModel,
        widget: OpenNutsExplorerWidget,
        decoratorService: NavigatorDecoratorService,
        props: FILE_NAVIGATOR_PROPS,
    });

    // The base ``FileNavigatorModel`` injects ``FileNavigatorTree``
    // by class, not by interface. We bind the upstream symbols to
    // our subclasses so the inherited @inject sites resolve to the
    // OpenNuts implementations.
    child.bind(FileNavigatorTree).toService(OpenNutsExplorerTree);
    child.bind(FileNavigatorModel).toService(OpenNutsExplorerModel);
    child.bind(FileNavigatorWidget).toService(OpenNutsExplorerWidget);

    return child;
}

/**
 * Produce the widget from the explorer container. Drop-in replacement
 * for ``createFileNavigatorWidget`` used by the rebound
 * ``WidgetFactory`` in ``OpenNuts-frontend-module``.
 */
export function createOpenNutsExplorerWidget(parent: interfaces.Container): OpenNutsExplorerWidget {
    return createOpenNutsExplorerContainer(parent).get(OpenNutsExplorerWidget);
}
