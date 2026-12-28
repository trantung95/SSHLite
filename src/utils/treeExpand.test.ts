import { collapseViews, expandAllInViews, expandFirstLevelInViews, ExpandableTreeView } from './treeExpand';

function makeView(topItems: unknown[] | Error) {
  const reveal = jest.fn().mockResolvedValue(undefined);
  const getChildren = jest.fn().mockImplementation(() => {
    if (topItems instanceof Error) { throw topItems; }
    return topItems;
  });
  return { reveal, getChildren, view: { reveal } as any };
}

describe('expandAllInViews (issue #16)', () => {
  /** Provider over a plain "parent -> children" map; '' is the root. */
  function tree(children: Record<string, string[]>) {
    const reveal = jest.fn().mockResolvedValue(undefined);
    const getChildren = jest.fn().mockImplementation((item?: string) => children[item ?? ''] ?? []);
    return { reveal, getChildren, view: { reveal } as any, provider: { getChildren } };
  }
  const revealed = (reveal: jest.Mock) => reveal.mock.calls.map((c) => c[0]);

  it('opens local trees completely, not just the first level', async () => {
    const t = tree({ '': ['server'], server: ['user'], user: ['folder'] });
    await expandAllInViews([{ view: t.view, provider: t.provider }]);
    expect(t.reveal.mock.calls).toEqual([['server', { expand: 3, select: false, focus: false }]]);
  });

  it('opens the loaded folders after the top items, then scrolls back, without reading any children', async () => {
    const t = tree({ '': ['conn'], conn: ['a', 'b'] });
    const getLoadedFolders = () => ['a', 'a/x'];
    await expandAllInViews([{ view: t.view, provider: t.provider, getLoadedFolders }]);

    expect(revealed(t.reveal)).toEqual(['conn', 'a', 'a/x', 'conn']);
    expect(t.reveal).toHaveBeenLastCalledWith('conn', { expand: false, select: false, focus: false });
    expect(t.getChildren.mock.calls).toEqual([[]]);
  });

  it('continues with the other items and views when one cannot be revealed', async () => {
    const t = tree({ '': ['bad', 'good'] });
    t.reveal.mockRejectedValueOnce(new Error('not revealable'));
    const boom = makeView(new Error('provider boom'));
    const last = tree({ '': ['z'] });
    await expandAllInViews([
      { view: undefined, provider: t.provider },
      { view: boom.view, provider: { getChildren: boom.getChildren } },
      { view: t.view, provider: t.provider },
      { view: last.view, provider: last.provider },
    ]);
    expect(revealed(t.reveal)).toEqual(['bad', 'good']);
    expect(revealed(last.reveal)).toEqual(['z']);
  });
});

describe('expandFirstLevelInViews', () => {
  it('reveals every top-level item one level deep', async () => {
    const v = makeView(['x', 'y']);
    await expandFirstLevelInViews([{ view: v.view, provider: { getChildren: v.getChildren } }]);
    expect(v.reveal).toHaveBeenCalledTimes(2);
  });

  it('skips views that failed to register (undefined view)', async () => {
    const getChildren = jest.fn().mockResolvedValue(['x']);
    await expect(
      expandFirstLevelInViews([{ view: undefined, provider: { getChildren } }])
    ).resolves.toBeUndefined();
    // getChildren is only reached after the view-presence check.
    expect(getChildren).not.toHaveBeenCalled();
  });

  it('ignores an unrevealable item without aborting the rest', async () => {
    const reveal = jest
      .fn()
      .mockRejectedValueOnce(new Error('not revealable'))
      .mockResolvedValueOnce(undefined);
    const getChildren = jest.fn().mockResolvedValue(['bad', 'good']);
    await expandFirstLevelInViews([{ view: { reveal } as any, provider: { getChildren } }]);
    expect(reveal).toHaveBeenCalledTimes(2);
  });
});

describe('collapseViews (R10)', () => {
  it('collapses each view by its own command and goes on when one is missing', async () => {
    const execute = jest.fn().mockRejectedValueOnce(new Error('command not found')).mockResolvedValue(undefined);
    await collapseViews(['a', 'b'], execute);
    expect(execute.mock.calls).toEqual([
      ['workbench.actions.treeView.a.collapseAll'],
      ['workbench.actions.treeView.b.collapseAll'],
    ]);
  });
});
