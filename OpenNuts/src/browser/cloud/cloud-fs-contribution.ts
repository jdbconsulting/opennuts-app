/**
 * CloudFsContribution
 *
 * Surface area:
 *
 *   - Registers the CloudFileSystemProvider against the
 *     ``opennuts-cloud`` URI scheme on FileService activation.
 *
 *   - Adds the "OpenNuts: Open Cloud Project…" command, which:
 *       1. ensures the user is signed in (kicks Auth0 redirect if not),
 *       2. lists projects via the Lambda,
 *       3. shows a quick-pick of projects,
 *       4. addRoot's the picked project at ``opennuts-cloud:/<id>/``.
 *
 *   - Adds a "OpenNuts: New Cloud Project…" command, which prompts for
 *     a name, POSTs to the server, and mounts the freshly created
 *     project as a workspace root.
 *
 *   - Unregisters the provider (or, more accurately, ignores future
 *     activations) and removes cloud workspace roots when the user
 *     signs out, so we don't leak access tokens / stale URIs into a
 *     post-logout session.
 *
 * Future refinements (not blocking the auth-driven happy path):
 *
 *   - A custom LabelProvider that shows the project's friendly name
 *     in the workspace navigator instead of the bare UUID.
 *   - A "Refresh Cloud Files" command that calls
 *     ``provider.invalidate(projectId)`` and re-reads.
 *   - Per-key delete + rename via new server endpoints.
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
    MessageService,
} from '@theia/core/lib/common';
import { QuickInputService } from '@theia/core/lib/browser';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser';

import { AuthService } from '../auth/auth-service';
import { CloudApiClient } from './cloud-api-client';
import {
    CloudFileSystemProvider,
    OPENNUTS_CLOUD_SCHEME,
    cloudProjectRootUri,
} from './cloud-fs-provider';

export const OPEN_CLOUD_PROJECT: Command = {
    id: 'opennuts.cloud.openProject',
    label: 'OpenNuts: Open Cloud Folder…',
};

export const NEW_CLOUD_PROJECT: Command = {
    id: 'opennuts.cloud.newProject',
    label: 'OpenNuts: New Cloud Folder…',
};

@injectable()
export class CloudFsContribution
    implements FrontendApplicationContribution, CommandContribution {

    @inject(AuthService)
    protected readonly authService!: AuthService;

    @inject(CloudFileSystemProvider)
    protected readonly provider!: CloudFileSystemProvider;

    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(MessageService)
    protected readonly messageService!: MessageService;

    @inject(QuickInputService)
    protected readonly quickInputService!: QuickInputService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(OPEN_CLOUD_PROJECT, {
            execute: () => this.openCloudProjectInteractive(),
        });
        commands.registerCommand(NEW_CLOUD_PROJECT, {
            execute: () => this.newCloudProjectInteractive(),
        });
    }

    onStart(): void {
        // When the user signs out, drop all cloud roots so the
        // workspace doesn't try to keep listing them with a stale
        // (or absent) token.
        this.authService.onDidChangeState(state => {
            if (state.kind !== 'authenticated') {
                this.dropAllCloudRoots().catch(err =>
                    console.warn('[OpenNuts cloud] failed to clean up roots on logout', err));
                this.provider.invalidate();
            }
        });
    }

    private async ensureAuthenticated(): Promise<boolean> {
        if (this.authService.state.kind === 'authenticated') {
            return true;
        }
        const proceed = window.confirm(
            'You need to sign in to OpenNuts to open cloud projects. Sign in now?',
        );
        if (!proceed) {
            return false;
        }
        await this.authService.login();
        // login() redirects, so we never actually return; this line is
        // here for type-completeness.
        return false;
    }

    private async openCloudProjectInteractive(): Promise<void> {
        if (!await this.ensureAuthenticated()) {
            return;
        }
        const api = new CloudApiClient(this.authService);
        let projects;
        try {
            projects = await api.listProjects();
        } catch (err) {
            this.messageService.error(
                `Could not list cloud projects: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }
        if (projects.length === 0) {
            const create = window.confirm(
                'You have no OpenNuts cloud projects yet. Create one now?',
            );
            if (create) {
                await this.newCloudProjectInteractive();
            }
            return;
        }
        const choice = await this.quickInputService.showQuickPick(
            projects.map(p => ({
                label: p.name,
                description: p.id,
                detail: `Last updated ${new Date(p.updatedAt).toLocaleString()}`,
                project: p,
            })),
            { placeholder: 'Pick a cloud project to mount in this workspace' },
        );
        if (!choice) return;
        await this.mountProject(choice.project.id, choice.project.name);
    }

    private async newCloudProjectInteractive(): Promise<void> {
        if (!await this.ensureAuthenticated()) {
            return;
        }
        const name = window.prompt('Name for the new cloud project:');
        if (!name) return;
        const trimmed = name.trim();
        if (!trimmed) return;
        const api = new CloudApiClient(this.authService);
        try {
            const project = await api.createProject(trimmed);
            await this.mountProject(project.id, project.name);
        } catch (err) {
            this.messageService.error(
                `Could not create project: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    private async mountProject(projectId: string, label: string): Promise<void> {
        const uri = cloudProjectRootUri(projectId);
        try {
            this.provider.invalidate(projectId);
            await this.workspaceService.addRoot(uri);
            this.messageService.info(`Mounted cloud project "${label}".`);
        } catch (err) {
            this.messageService.error(
                `Could not mount project: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    private async dropAllCloudRoots(): Promise<void> {
        const roots = this.workspaceService.tryGetRoots();
        const keep: URI[] = [];
        for (const root of roots) {
            const uri = new URI(root.resource.toString());
            if (uri.scheme !== OPENNUTS_CLOUD_SCHEME) {
                keep.push(uri);
            }
        }
        if (keep.length !== roots.length) {
            await this.workspaceService.spliceRoots(0, roots.length, ...keep);
        }
    }
}
