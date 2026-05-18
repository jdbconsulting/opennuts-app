/**
 * OpenNutsWorkingDirectoryProvider
 *
 * The base ``UserWorkingDirectoryProvider`` -- shipped by
 * ``@theia/core`` -- decides where ``File > Save`` / ``Save As`` /
 * ``Open File…`` dialogs open. The default implementation tries the
 * current selection first and otherwise falls back to
 * ``EnvVariablesServer.getHomeDirUri()``.
 *
 * In Theia's browser-only target ``getHomeDirUri`` returns the empty
 * string (see ``@theia/core/lib/browser-only/frontend-only-application-
 * module.ts``). The upstream ``DefaultFileDialogService.getRootNode``
 * then tries ``fileService.resolve(new URI(''))``, throws (no provider
 * is registered for the empty scheme), catches, and returns
 * ``undefined`` -- so ``showSaveDialog`` quietly resolves to
 * ``undefined`` and the dialog never opens.
 *
 * That makes ``Save`` on an untitled document a silent no-op (the
 * close-with-save flow ends up here too, which is the user-visible
 * "click Save in the confirm dialog and nothing happens" bug).
 *
 * Our fix prefers, in order:
 *
 *   1. The current explorer selection (a directory or a file's
 *      parent, same as upstream).
 *   2. The most recently focused editor's resource (also same as
 *      upstream's bookkeeping; we just consult it before falling
 *      back).
 *   3. The OPFS root ``file:///``, which is always present in a
 *      browser-only Theia and resolvable via the OPFS provider.
 *
 * The OPFS root is the right default because every browser-only
 * OpenNuts session has it; local mounts and cloud projects come and
 * go but OPFS is always there. A future iteration of the dialogs
 * will let the user switch between the three storage domains from
 * inside the dialog -- this fix only ensures the dialog opens at
 * all.
 */

import { injectable } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { UserWorkingDirectoryProvider } from '@theia/core/lib/browser/user-working-directory-provider';

/**
 * The OPFS root URI used as a last-resort default. Theia's browser-
 * only filesystem module registers the OPFS provider against the
 * ``file`` scheme at ``file:///``, so this URI is always resolvable
 * in our target.
 */
const OPFS_ROOT_URI = new URI('file:///');

@injectable()
export class OpenNutsWorkingDirectoryProvider extends UserWorkingDirectoryProvider {

    override async getUserWorkingDir(): Promise<URI> {
        const fromSelection = await this.getFromSelection();
        if (fromSelection) {
            return fromSelection;
        }
        const fromLast = await this.getFromLastOpenResource();
        if (fromLast) {
            return fromLast;
        }
        return OPFS_ROOT_URI;
    }
}
