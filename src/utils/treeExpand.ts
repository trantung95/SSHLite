/**
 * Tree expand/collapse helpers for the "Expand All" toolbar button (issue #16).
 *
 * The button used to run `list.expandRecursively`, a command that no VS Code
 * version has, so it always failed or (after the first fix) expanded only the
 * first level. Contributed trees can only be expanded through `TreeView.reveal`.
 *
 * Kept as a pure module (no direct `vscode` import) so the logic is unit-testable
 * without the full extension host.
 */

/** Minimal shape of a tree view we need to expand its top-level items. */
export interface ExpandableTreeView {
  view:
    | {
        reveal(
          item: unknown,
          options?: { expand?: boolean | number; select?: boolean; focus?: boolean },
        ): Thenable<void>;
      }
    | undefined;
  provider: { getChildren(element?: unknown): unknown };
  /**
   * Set for a tree whose children come from a server: the folders already loaded,
   * parents first. Only those are expanded below the top level. Without it, expanding
   * is plain local work.
   */
  getLoadedFolders?: () => unknown[];
}

/** Deepest level `TreeView.reveal` can expand in one call. */
const MAX_REVEAL_DEPTH = 3;

/** The four SSH Lite tree views; their expand buttons work together. */
export const SSH_LITE_TREE_VIEWS = [
  'sshLite.hosts',
  'sshLite.fileExplorer',
  'sshLite.activity',
  'sshLite.portForwards',
] as const;

/**
 * Collapse the trees of the given views. `list.collapseAll` acts only on the list that was
 * focused last, so each view is collapsed by its own command (VS Code registers
 * `workbench.actions.treeView.<view id>.collapseAll` for every contributed tree view).
 */
export async function collapseViews(
  viewIds: readonly string[],
  executeCommand: (command: string) => Thenable<unknown>
): Promise<void> {
  for (const viewId of viewIds) {
    try {
      await executeCommand(`workbench.actions.treeView.${viewId}.collapseAll`);
    } catch {
      /* the view was never shown */
    }
  }
}

/**
 * Expand only the top-level items of each view by revealing them one level deep.
 * Every step is defensive: a missing view, a throwing provider, or an
 * unrevealable item is skipped rather than aborting the whole operation.
 */
export async function expandFirstLevelInViews(views: ExpandableTreeView[]): Promise<void> {
  for (const { view, provider } of views) {
    if (!view) {
      continue; // tree view may have failed to register (see safeStep at activate)
    }
    try {
      const topItems = await Promise.resolve(provider.getChildren());
      if (Array.isArray(topItems)) {
        for (const item of topItems) {
          try {
            await view.reveal(item, { expand: 1, select: false, focus: false });
          } catch {
            /* item may not be revealable */
          }
        }
      }
    } catch {
      /* provider may fail */
    }
  }
}

/**
 * Expand everything that is available without asking a server for more. Local trees
 * (at most three levels deep) open completely; a tree with `getLoadedFolders` opens
 * its top items and then every loaded folder.
 */
export async function expandAllInViews(views: ExpandableTreeView[]): Promise<void> {
  for (const { view, provider, getLoadedFolders } of views) {
    if (!view) {
      continue;
    }
    try {
      // Listed before anything opens: opening a folder can preload its children, and
      // following those would crawl the server.
      const folders = getLoadedFolders?.() ?? [];
      const roots = await Promise.resolve(provider.getChildren());
      const topItems = Array.isArray(roots) ? roots : [];
      const expand = getLoadedFolders ? 1 : MAX_REVEAL_DEPTH;
      for (const item of [...topItems, ...folders]) {
        await tryReveal(view, item, expand);
      }
      if (folders.length > 0) {
        await tryReveal(view, topItems[0], false); // revealing scrolls: go back to the top
      }
    } catch {
      /* provider may fail */
    }
  }
}

async function tryReveal(view: NonNullable<ExpandableTreeView['view']>, item: unknown, expand: number | false): Promise<void> {
  try {
    await view.reveal(item, { expand, select: false, focus: false });
  } catch {
    /* item may not be revealable, for example hidden by a filter */
  }
}
