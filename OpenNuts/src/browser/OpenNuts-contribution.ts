import { injectable, inject } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandRegistry, MenuContribution, MenuModelRegistry, MessageService } from '@theia/core/lib/common';
import { CommonMenus } from '@theia/core/lib/browser';

export const OpenNutsCommand: Command = {
    id: 'OpenNuts.command',
    label: 'Say Hello'
};

@injectable()
export class OpenNutsCommandContribution implements CommandContribution {
    
    @inject(MessageService)
    protected readonly messageService!: MessageService;

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(OpenNutsCommand, {
            execute: () => this.messageService.info('Hello World!')
        });
    }
}

@injectable()
export class OpenNutsMenuContribution implements MenuContribution {

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(CommonMenus.EDIT_FIND, {
            commandId: OpenNutsCommand.id,
            label: OpenNutsCommand.label
        });
    }
}
