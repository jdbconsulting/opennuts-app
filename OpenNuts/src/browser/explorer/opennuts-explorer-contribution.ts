/**
 * Frontend-application + command contribution for the explorer.
 *
 * Currently slim: it owns the "refresh cloud projects" command that
 * the placeholder rows reference and that we want available in the
 * command palette. Keeping it separate from the model avoids
 * circular DI cycles -- the model is bound inside the explorer's
 * child container, while this contribution is bound in the root.
 *
 * Future home for:
 *   - "Reveal active editor in OpenNuts Explorer" command
 *   - Per-section "collapse all", "expand all" actions
 *   - Drag-and-drop between sections
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
} from '@theia/core/lib/common';
import { WidgetManager } from '@theia/core/lib/browser';

import { FILE_NAVIGATOR_ID } from '@theia/navigator/lib/browser/navigator-widget';

import { OpenNutsExplorerWidget } from './opennuts-explorer-widget';
import { OpenNutsExplorerModel } from './opennuts-explorer-model';

export const REFRESH_CLOUD_PROJECTS: Command = {
    id: 'opennuts.cloud.refreshProjects',
    label: 'OpenNuts: Refresh Cloud Projects',
};

@injectable()
export class OpenNutsExplorerContribution implements CommandContribution {

    @inject(WidgetManager)
    protected readonly widgetManager!: WidgetManager;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(REFRESH_CLOUD_PROJECTS, {
            execute: () => this.refresh(),
        });
    }

    private async refresh(): Promise<void> {
        // ``getOrCreateWidget`` returns the singleton explorer widget
        // (created on Theia start by NavigatorWidgetFactory). We pull
        // the model off it so we can avoid binding the model at the
        // root container level -- the model lives inside the
        // explorer's child container.
        const widget = await this.widgetManager.getOrCreateWidget<OpenNutsExplorerWidget>(FILE_NAVIGATOR_ID);
        const model = widget.model as OpenNutsExplorerModel;
        await model.refreshCloudProjects();
    }
}
