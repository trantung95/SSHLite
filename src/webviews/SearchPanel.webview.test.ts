/**
 * The search page itself (webview-src/search), run in a small fake document.
 */
import { findSearchMatch } from '../utils/searchMatch';
import { FakeNode, loadSearchWebview } from '../__mocks__/webviewDom';

const server = (o: Record<string, unknown> = {}) => ({
  id: 's1', name: 'web', host: 'h', port: 22, username: 'u', connected: true, checked: true,
  disabled: false, searchPaths: [{ path: '/var' }], hasCredential: true, ...o,
});
const state = (o: Record<string, unknown> = {}) => ({
  type: 'state', scopes: [], serverList: [server()], isSearching: false,
  findFilesMode: false, wholeWord: false, sortOrder: 'checked', globalMaxSearchProcesses: 2, ...o,
});
const row = (path: string, match = 'x', line = 1) => ({ path, line, match, connectionId: 's1', connectionName: 'web' });
const batch = (searchId: number, results: unknown[], done = false) => ({
  type: 'searchBatch', searchId, results, totalResults: results.length, completedCount: 1, totalCount: 2, hitLimit: false, limit: 2000, done,
});

describe('search webview', () => {
  let page: ReturnType<typeof loadSearchWebview>;

  beforeEach(() => {
    page = loadSearchWebview();
    page.receive(state());
  });

  const search = (query: string, searchId: number) => {
    page.$('searchInput').value = query;
    page.$('searchBtn').click();
    page.receive({ type: 'searching', query, scopeServers: [{ id: 's1', name: 'web' }], searchId });
  };
  const sent = (type: string) => page.sent.filter((m) => m.type === type);
  const highlighted = () => page.all('.match-highlight').map((n) => n.textContent);
  const text = (id: string) => page.$(id).textContent.replace(/\s+/g, ' ').trim();
  const paths = (selector = '.match-item') => page.all(selector).map((n) => n.dataset.path);
  /** Press the button that opens and closes everything until it did what its label said */
  const pressExpand = (label: string) => {
    for (let i = 0; i < 3; i++) {
      const button = page.$('expandToggleBtn');
      const said = button.title;
      button.click();
      if (said === label) return;
    }
    throw new Error(`no button "${label}"`);
  };
  const isActive = (id: string) => page.$(id).classList.contains('active');

  it('opens exactly the file that was clicked, whatever its name', () => {
    const names = ['/a/say "hi".txt', "/a/it's.txt", '/a/x:12:y.txt', '/a/<b>&amp;.txt'];
    search('x', 1);
    page.receive(batch(1, names.map((p) => row(p)), true));
    pressExpand('Expand All');
    for (const item of page.all('.match-item')) item.click();
    expect(sent('openResult').map((m) => m.result.path)).toEqual(names);
  });

  describe('highlight', () => {
    const show = (query: string, text: string, ...toggles: string[]) => {
      toggles.forEach((id) => page.$(id).click());
      search(query, 1);
      page.receive(batch(1, [row('/a', text)], true));
      pressExpand('Expand All');
      expect(page.all('.match-text').map((n) => n.textContent)).toEqual([text]);
      return highlighted();
    };

    it('takes special characters literally', () => {
      expect(show('a.b(', 'a.b( axb( A.B(')).toEqual(['a.b(', 'A.B(']);
    });
    it('marks what the regular expression matched', () => {
      expect(show('fo+|\\d{2}', 'fooo 42 f 7', 'regexBtn')).toEqual(['fooo', '42']);
    });
    it('marks whole words only', () => {
      expect(show('foo', 'foobar foo_x foo-y Foo', 'wholeWordBtn')).toEqual(['foo', 'Foo']);
    });
    it('respects the case', () => {
      expect(show('Foo', 'foo Foo', 'caseSensitiveBtn')).toEqual(['Foo']);
    });
    it('shows the plain line for an expression JavaScript does not know', () => {
      expect(show('(?i)abc', 'abc', 'regexBtn')).toEqual([]);
    });
    it('keeps to the search that found the line, not to what is typed now', () => {
      show('foo', 'foo bar');
      page.$('searchInput').value = 'bar';
      page.$('treeViewBtn').click();
      page.all('.tree-match-item').forEach((n) => n.click());
      expect(highlighted()).toEqual(['foo']);
      expect(sent('openResult').pop()).toMatchObject({ query: 'foo' });
    });
  });

  it('does not reset Find Files and Whole Word when a state message arrives', () => {
    page.$('wholeWordBtn').click();
    page.$('findFilesBtn').click();
    page.receive(state());
    expect(isActive('findFilesBtn')).toBe(true);
    page.$('findFilesBtn').click();
    expect([isActive('findFilesBtn'), isActive('wholeWordBtn')]).toEqual([false, true]);
  });

  it('takes the toggles over from the first state of a reopened panel', () => {
    page = loadSearchWebview();
    page.receive(state({ findFilesMode: true }));
    expect(isActive('findFilesBtn')).toBe(true);
    expect(page.$('findFilesBtn').title).toMatch(/^Search File Content/);
    page = loadSearchWebview();
    page.receive(state({ wholeWord: true }));
    expect(isActive('wholeWordBtn')).toBe(true);
  });

  describe('a kept tab', () => {
    beforeEach(() => {
      search('first', 1);
      page.receive(batch(1, [row('/one')]));
      page.receive({ type: 'searchNotice', searchId: 1, notices: ['web: about the first'] });
      jest.useFakeTimers();
    });
    afterEach(() => jest.useRealTimers());

    const keepAndSearchAgain = () => {
      page.receive(batch(1, [], true));
      page.receive({ type: 'searching', query: 'first', scopeServers: [], searchId: 1 });
      page.receive({ ...batch(1, [row('/one')]), done: false });
      jest.advanceTimersByTime(200);
      page.$('keepResultsBtn').click();
      search('second', 2);
    };
    const openKept = () => page.all('.result-tab')[0].click();

    it('keeps receiving its own results while a new search runs', () => {
      keepAndSearchAgain();
      page.receive(batch(1, [row('/late')]));
      page.receive(batch(2, [row('/two')]));
      page.receive(batch(1, [row('/last')], true));
      openKept();
      expect(paths('.file-header')).toEqual(['/one', '/late', '/last']);
    });

    it('keeps its name and options when a new search is started from it', () => {
      keepAndSearchAgain();
      openKept();
      page.$('wholeWordBtn').click();
      search('third', 3);
      expect(isActive('wholeWordBtn')).toBe(true);
      openKept();
      expect(page.$('searchInput').value).toBe('first');
      expect(isActive('wholeWordBtn')).toBe(false);
    });

    it('is not touched by a cancel of the current search', () => {
      keepAndSearchAgain();
      page.$('cancelBtn').click();
      expect(sent('cancelSearch').pop()).toEqual({ type: 'cancelSearch', searchId: 2 });
      page.receive({ type: 'searchCancelled', searchId: 2 });
      page.receive(batch(1, [row('/late')]));
      openKept();
      expect(paths('.file-header')).toEqual(['/one', '/late']);
    });
  });

  it('keeps the rows found before a cancel', () => {
    search('x', 1);
    page.receive(batch(1, [row('/found')]));
    page.receive({ type: 'searchCancelled', searchId: 1 });
    expect(paths('.file-header')).toEqual(['/found']);
    expect(page.$('searchBtn').style.display).toBe('inline-block');
  });

  it('shows what was not searched, and clears it with the next search', () => {
    search('x', 1);
    page.receive(batch(1, [], true));
    page.receive({ type: 'searchNotice', searchId: 1, notices: ['web: folder not found: /nope', 'web: <b>'] });
    expect(page.$('searchNotices').childNodes.map((n) => n.textContent)).toEqual(['web: folder not found: /nope', 'web: <b>']);
    expect(page.$('searchNotices').style.display).toBe('block');
    page.receive({ type: 'searchNotice', searchId: 99, notices: ['other search'] });
    expect(page.$('searchNotices').textContent).not.toContain('other');
    search('y', 2);
    expect(page.$('searchNotices').style.display).toBe('none');
  });

  it('shows folders named like a JavaScript property in the tree', () => {
    search('x', 1);
    page.receive(batch(1, [row('/constructor/a.txt')], true));
    page.$('treeViewBtn').click();
    expect(page.all('.tree-file').map((n) => n.dataset.path)).toEqual(['/constructor/a.txt']);
  });

  it('does not show the limit warning of the search before', () => {
    search('x', 1);
    page.receive({ ...batch(1, [row('/a')], true), hitLimit: true });
    expect(page.all('.limit-warning')).toHaveLength(1);
    search('y', 2);
    page.receive(batch(2, [row('/a')], true));
    expect(page.all('.limit-warning')).toHaveLength(0);
  });

  it('shows an error only for the search it belongs to', () => {
    search('x', 1);
    search('y', 2);
    page.receive({ type: 'error', searchId: 1, message: 'old' });
    expect(page.$('cancelBtn').style.display).toBe('inline-block');
    page.receive({ type: 'error', searchId: 2, message: 'new' });
    expect(page.$('resultsContainer').textContent).toBe('Error: new');
    expect(page.$('cancelBtn').style.display).toBe('none');
  });

  it('None unchecks the servers and keeps their folders', () => {
    page.receive(state({ serverList: [server(), server({ id: 's2', checked: false })] }));
    page.$('selectNoneBtn').click();
    expect(page.sent.filter((m) => m.type !== 'ready')).toEqual([{ type: 'toggleServers', serverIds: ['s1'], checked: false }]);
  });

  it('accepts 1 worker', () => {
    page.all('.processes-value')[0].click();
    const input = page.all('.processes-input')[0];
    input.value = '1';
    input.fire('keydown', { key: 'Enter' });
    expect(sent('setServerMaxProcesses')).toEqual([{ type: 'setServerMaxProcesses', serverId: 's1', value: 1 }]);
  });

  it('takes 1 to 10 workers and says what they are', () => {
    const enter = (value: string) => {
      page.all('.processes-value')[0].click();
      const input = page.all('.processes-input')[0];
      expect([input.getAttribute('max') ?? (input as any).max, input.title]).toEqual(['10', expect.stringMatching(/parallel search processes/)]);
      input.value = value;
      input.fire('keydown', { key: 'Enter' });
    };
    expect(page.all('.processes-value')[0].title).toMatch(/parallel search processes on this server/);
    enter('11');
    enter('10');
    expect(sent('setServerMaxProcesses').map((m) => m.value)).toEqual([10]);
  });

  describe('+ Add folder and Workers', () => {
    const open = (opener: string, input: string, value: string) => {
      page.all(opener)[0].click();
      const field = page.all(input)[0];
      field.value = value;
      return field;
    };
    const posted = () => page.sent.filter((m) => ['addServerPath', 'setServerMaxProcesses'].includes(m.type)).map((m) => m.path ?? m.value);

    it.each([['.add-path-link', '.path-input', '/srv'], ['.processes-value', '.processes-input', '7']])(
      '%s: Escape discards, Enter and leaving the field commit once', (opener, input, value) => {
        open(opener, input, value).fire('keydown', { key: 'Escape' });
        expect(posted()).toEqual([]);
        expect(page.all(input)).toHaveLength(0);
        open(opener, input, value).fire('keydown', { key: 'Enter' });
        expect(posted()).toHaveLength(1);
        open(opener, input, value);
        page.$('searchInput').focus();
        expect(posted()).toHaveLength(2);
        expect(page.all(input)).toHaveLength(0);
      });

    it('posts nothing when Workers is opened and left as it was', () => {
      page.all('.processes-value')[0].click();
      page.$('searchInput').focus();
      page.all('.processes-value')[0].click();
      page.all('.processes-input')[0].fire('keydown', { key: 'Enter' });
      expect(posted()).toEqual([]);
      expect(page.all('.processes-value').map((n) => n.textContent)).toEqual(['2']);
    });

    it('keeps a half typed value when a state message arrives, and shows the new state afterwards', () => {
      const field = open('.add-path-link', '.path-input', '/var/lo');
      page.receive(state({ serverList: [server({ name: 'renamed' })] }));
      expect(posted()).toEqual([]);
      expect(page.focused()).toBe(field);
      expect(page.all('.path-input')).toEqual([field]);
      field.fire('keydown', { key: 'Escape' });
      expect(page.all('.server-name')[0].textContent).toBe('renamed (u)');
      expect(posted()).toEqual([]);
    });
  });

  it('two servers with the same address behind other jump hosts can be told apart', () => {
    page.receive(state({ serverList: [server({ route: 'via bastion-a' }), server({ id: 'other', route: 'via <b>' })] }));
    const [first, second] = page.all('.server-name');
    expect(first.textContent).toMatch(/ via bastion-a$/);
    expect(second.textContent).toMatch(/ via <b>$/);
  });

  describe('server list', () => {
    const list = (order: string, ticked = '') => page.receive(state({
      serverList: [...order].map((id) => server({ id, name: id, checked: ticked.includes(id) })),
    }));
    const line = (id: string) => page.all('.server-row').find((n) => n.dataset.serverId === id)!;
    const box = (id: string) => page.all('.server-checkbox').find((n) => n.dataset.serverId === id)!;
    const toggled = () => sent('toggleServers').pop();

    it('Shift takes the rows between the two servers as they are on screen now', () => {
      list('abcdef');
      line('e').click();
      list('eabcdf', 'e'); // ticked servers go first
      line('b').click({ shiftKey: true });
      expect(toggled()).toEqual({ type: 'toggleServers', serverIds: ['e', 'a', 'b'], checked: true });
    });

    it('Shift works on the checkbox as well', () => {
      list('abcdef');
      line('b').click();
      let prevented = false;
      box('d').click({ shiftKey: true, preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(true); // else its own change comes as well
      expect(toggled().serverIds).toEqual(['b', 'c', 'd']);
    });
    it('Shift also starts at a server ticked with its checkbox or with Space', () => {
      list('abcdef');
      line('a').click();
      box('d').checked = true;
      box('d').fire('change');
      line('e').click({ shiftKey: true });
      expect(toggled().serverIds).toEqual(['d', 'e']);
      line('b').fire('keydown', { key: ' ' });
      line('c').click({ shiftKey: true });
      expect(toggled().serverIds).toEqual(['b', 'c']);
    });

    it('All and None send one message', () => {
      list('abc', 'b');
      page.$('selectAllBtn').click();
      page.$('selectNoneBtn').click();
      expect(page.sent.filter((m) => m.type !== 'ready')).toEqual([
        { type: 'toggleServers', serverIds: ['a', 'b', 'c'], checked: true },
        { type: 'toggleServers', serverIds: ['b'], checked: false },
      ]);
    });

    it('keeps the keyboard focus on the server that was toggled', () => {
      list('abc');
      line('c').focus();
      line('c').fire('keydown', { key: ' ' });
      list('cab', 'c');
      expect(page.focused()).toBe(line('c'));
    });

    it.each(['.add-path-link', '.processes-value', '.pattern-toggle'])('%s works with the keyboard', (opener) => {
      const target = page.all(opener)[0];
      expect(target.tabIndex).toBe(0);
      const prevented = jest.fn();
      target.fire('keydown', { key: opener === '.pattern-toggle' ? ' ' : 'Enter', preventDefault: prevented });
      expect(prevented).toHaveBeenCalled();
      expect(page.all('.path-input').length + page.all('.processes-input').length + page.all('.expanded').length).toBe(1);
    });
  });

  describe('starting a search', () => {
    it('sends the query as typed, and nothing for blanks only', () => {
      page.$('searchInput').value = ' root ';
      page.$('searchBtn').click();
      page.$('searchInput').value = '   ';
      page.$('searchBtn').click();
      expect(sent('search').map((m) => m.query)).toEqual([' root ']);
    });

    it('asks for a server when none is ticked, also when a folder is in scope', () => {
      page.receive(state({ scopes: [{ id: 'x' }], serverList: [server({ checked: false })] }));
      page.$('searchInput').value = 'a';
      page.$('searchBtn').click();
      expect(sent('search')).toEqual([]);
      expect(text('resultsContainer')).toBe('Select a server to search');
    });

    it('without a ticked server leaves the running search and its rows alone', () => {
      search('x', 1);
      page.receive(batch(1, [row('/a')]));
      page.receive(state({ isSearching: true, serverList: [server({ checked: false })] }));
      page.$('searchInput').fire('keydown', { key: 'Enter' });
      expect(text('searchNotices')).toContain('Select a server to search');
      expect(page.$('cancelBtn').style.display).toBe('inline-block');
      page.receive(batch(1, [row('/b')], true));
      expect(paths('.file-header')).toEqual(['/a', '/b']);
    });

    it('the options do not clear the rows when the search box is empty', () => {
      search('x', 1);
      page.receive(batch(1, [row('/a')], true));
      page.$('searchInput').value = '';
      for (const id of ['caseSensitiveBtn', 'wholeWordBtn', 'regexBtn', 'findFilesBtn']) page.$(id).click();
      expect(paths('.file-header')).toEqual(['/a']);
      expect(sent('search')).toHaveLength(1);
    });

    it('finding files by name restarts the search and does not use Whole Word and Regular Expression', () => {
      page.$('wholeWordBtn').click();
      page.$('regexBtn').click();
      page.$('searchInput').value = 'a';
      page.$('findFilesBtn').click();
      expect(sent('search')).toEqual([expect.objectContaining({ query: 'a', findFiles: true, wholeWord: false, regex: false })]);
      expect(page.$('searchInput').placeholder).toBe('File name (* and ? are wildcards)');
      expect(['wholeWordBtn', 'regexBtn'].map((id) => [page.$(id).disabled, isActive(id), /not used when finding files by name/i.test(page.$(id).title)]))
        .toEqual([[true, false, true], [true, false, true]]);
      page.$('findFilesBtn').click();
      expect(['wholeWordBtn', 'regexBtn'].map((id) => [page.$(id).disabled, isActive(id), page.$(id).title]))
        .toEqual([[false, true, 'Match Whole Word'], [false, true, 'Use Regular Expression']]);
    });

    it('says what the sort button and the index button do', () => {
      expect(page.$('sortToggleBtn').title).toMatch(/ticked servers first/i);
      expect(page.$('useIndexBtn').title).toMatch(/Index Folder.*plocate.*missing/);
    });
  });

  describe('results', () => {
    const two = [{ id: 's1', name: 'web' }, { id: 's2', name: 'db' }];
    const on = (connectionId: string, path: string, line = 1) => ({ ...row(path, 'x', line), connectionId });
    const start = (searchId: number, scopeServers = two) => {
      page.$('searchInput').value = 'x';
      page.$('searchBtn').click();
      page.receive({ type: 'searching', query: 'x', scopeServers, searchId });
    };
    const groups = () => page.all('.server-files').map((n) => n.textContent.replace(/\s+/g, ' ').trim());

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('shows rows while batches keep arriving, and the last ones at once', () => {
      search('x', 1);
      for (let i = 0; i < 10; i++) {
        page.receive(batch(1, [row('/f' + i)]));
        jest.advanceTimersByTime(60);
      }
      const during = paths('.file-header').length;
      expect(during).toBeGreaterThan(4);
      page.receive(batch(1, [row('/last')], true));
      expect(paths('.file-header')).toHaveLength(11);
    });

    it('builds the rows of a file when it is opened, all of them', () => {
      search('x', 1);
      page.receive(batch(1, Array.from({ length: 3000 }, (_, i) => row('/a', 'x', i + 1)), true));
      expect(page.all('.match-item')).toHaveLength(0);
      page.all('.file-header')[0].click();
      expect(page.all('.match-item')).toHaveLength(3000);
      page.$('treeViewBtn').click();
      expect(page.all('.tree-match-item')).toHaveLength(3000);
      page.all('.tree-file')[0].click();
      page.$('listViewBtn').click();
      expect(page.all('.match-item')).toHaveLength(0);
      expect(text('resultsHeader')).toContain('3000 results in 1 file');
    });

    it('the tree has the same folder of two servers twice, each with its own files', () => {
      start(1);
      page.receive(batch(1, [on('s1', '/etc/a'), on('s2', '/etc/a'), on('s2', '/etc/b')], true));
      page.$('treeViewBtn').click();
      expect(page.all('.tree-file').map((n) => [n.dataset.connection, n.dataset.path])).toEqual([['s1', '/etc/a'], ['s2', '/etc/a'], ['s2', '/etc/b']]);
      expect(page.all('.tree-folder-children').map((n) => n.classList.contains('expanded'))).toEqual([true, true]);
      page.all('.tree-folder-header')[1].click();
      expect(page.all('.tree-folder-children').map((n) => n.classList.contains('expanded'))).toEqual([true, false]);
      pressExpand('Expand All');
      expect(page.all('.tree-match-item')).toHaveLength(3);
    });

    it('a name that is a file and a folder shows as both in the tree', () => {
      search('x', 1);
      page.receive(batch(1, [row('/a'), row('/a/b')], true));
      page.$('treeViewBtn').click();
      expect(paths('.tree-file')).toEqual(['/a/b', '/a']);
    });

    it.each(['listViewBtn', 'treeViewBtn'])('%s: later files follow Expand All and Collapse All', (view) => {
      start(1);
      page.receive(batch(1, [on('s1', '/d1/a'), on('s2', '/d1/a')]));
      jest.advanceTimersByTime(200);
      page.$(view).click();
      pressExpand('Expand All');
      page.receive(batch(1, [on('s1', '/d2/b')]));
      jest.advanceTimersByTime(200);
      expect(page.all('.match-item, .tree-match-item')).toHaveLength(3);
      expect(page.$('expandToggleBtn').title).toBe('Collapse to File Level');
      pressExpand('Collapse All');
      page.receive(batch(1, [on('s2', '/d3/c')], true));
      expect(page.all('.file-header, .tree-file')).toHaveLength(0);
      expect(page.$('expandToggleBtn').title).toBe('Expand All');
    });

    it('a new search in the tree view shows its files', () => {
      search('x', 1);
      page.receive(batch(1, [row('/d/a')], true));
      page.$('treeViewBtn').click();
      search('y', 2);
      page.receive(batch(2, [row('/e/b')], true));
      expect(page.all('.tree-folder-children.expanded')).toHaveLength(1);
      expect(paths('.tree-file')).toEqual(['/e/b']);
    });

    it('with one server the list button offers only what it can do', () => {
      search('x', 1);
      page.receive(batch(1, [row('/a')], true));
      expect(page.$('expandToggleBtn').title).toBe('Expand All');
      page.$('expandToggleBtn').click();
      expect(page.all('.match-item')).toHaveLength(1);
      expect(page.$('expandToggleBtn').title).toBe('Collapse All');
      page.$('expandToggleBtn').click();
      expect(page.all('.match-list.expanded')).toHaveLength(0);
    });

    it.each(['listViewBtn', 'treeViewBtn'])('%s: Reveal in File Tree posts once and does not open the file', (view) => {
      search('x', 1);
      page.receive(batch(1, [row('/a')], true));
      page.$(view).click();
      page.all('.reveal-btn')[0].click();
      expect(sent('revealInTree')).toEqual([{ type: 'revealInTree', result: { path: '/a', connectionId: 's1' } }]);
      expect(page.all('.match-item, .tree-match-item')).toHaveLength(0);
    });

    it.each([['listViewBtn', '.file-header'], ['treeViewBtn', '.tree-file']])('%s: a file found by name opens with a click or Enter', (view, header) => {
      page.$('findFilesBtn').click();
      search('a', 1);
      page.receive(batch(1, [{ path: '/a', connectionId: 's1', connectionName: 'web' }], true));
      page.$(view).click();
      const file = page.all(header)[0];
      expect(file.querySelector('.chevron')).toBeNull();
      expect(file.querySelector('.reveal-btn')).not.toBeNull();
      expect(page.all('.match-list, .tree-matches')).toHaveLength(0);
      file.click();
      file.fire('keydown', { key: 'Enter' });
      const message = { type: 'openResult', result: { path: '/a', connectionId: 's1' }, query: 'a', caseSensitive: false, regex: false, wholeWord: false, findFiles: true };
      expect(sent('openResult')).toEqual([message, message]);
    });

    it('opens a row with the options of its search, not of the buttons', () => {
      page.$('regexBtn').click();
      search('x+', 1);
      page.receive(batch(1, [row('/a', 'xx', 4)], true));
      page.all('.file-header')[0].click();
      page.$('searchInput').value = '';
      page.$('regexBtn').click();
      page.$('caseSensitiveBtn').click();
      page.all('.match-item')[0].click();
      expect(sent('openResult')).toEqual([{
        type: 'openResult', result: { path: '/a', connectionId: 's1' }, line: 4, query: 'x+', caseSensitive: false, regex: true, wholeWord: false, findFiles: false,
      }]);
    });

    it.each([
      [{ filesRead: 1200, totalCount: 1 }, '1200 files read...'],
      [{ filesRead: 1200, totalCount: 3 }, '1200 files read, 1/3 done...'],
      [{ totalCount: 1 }, '1/1 done...'],
    ])('shows the progress %j as "%s"', (progress, expected) => {
      search('x', 1);
      page.receive({ ...batch(1, []), completedCount: 1, ...progress });
      jest.advanceTimersByTime(200);
      expect(text('resultsHeader')).toBe(`Searching... (${expected.replace('...', '')})`);
      page.receive({ ...batch(1, [row('/a')]), completedCount: 1, ...progress });
      jest.advanceTimersByTime(200);
      expect(text('resultsHeader')).toContain(`1 result in 1 file (${expected})`);
      // Only the number changes
      page.receive({ ...batch(1, []), completedCount: 1, ...progress, filesRead: 1300 });
      jest.advanceTimersByTime(200);
      expect(text('resultsHeader')).toContain('1300 files read');
      page.receive({ ...batch(1, [], true), ...progress });
      expect(text('resultsHeader')).not.toMatch(/read|done/);
    });

    it('says which server is still searching', () => {
      start(1);
      page.receive(batch(1, [on('s1', '/a')]));
      jest.advanceTimersByTime(200);
      expect(groups()[1]).toBe('Searching...');
      page.receive(batch(1, [], true));
      expect(groups()[1]).toBe('No results');
    });

    describe.each([['before', true], ['after', false]])('searchCancelled %s the state message', (_, cancelFirst) => {
      const cancel = () => {
        const messages = [{ type: 'searchCancelled', searchId: 1 }, state()];
        for (const m of cancelFirst ? messages : messages.reverse()) page.receive(m);
        jest.advanceTimersByTime(1000);
      };

      it('is shown next to the rows found until then', () => {
        start(1);
        page.receive(batch(1, [on('s1', '/a')]));
        cancel();
        expect(text('resultsHeader')).toMatch(/^1 result in 1 file .*cancelled/);
        expect(text('searchNotices')).toMatch(/^Search cancelled/);
        expect(groups()[1]).toBe('Cancelled');
        expect(page.$('searchBtn').style.display).toBe('inline-block');
      });

      it('is shown when nothing was found yet', () => {
        start(1);
        page.receive(batch(1, []));
        cancel();
        expect(text('resultsContainer')).toBe('Search cancelled');
        expect(page.$('resultsHeader').style.display).toBe('none');
      });
    });

    describe('servers that were not searched', () => {
      const notice = (...ids: string[]) => ({
        type: 'searchNotice', searchId: 1, notices: ['db: refused'], notSearched: ids.map((connectionId) => ({ connectionId, name: 'db', reason: 'refused <b>' })),
      });

      it.each([[true], [false]])('the only server (notice before the end: %s)', (first) => {
        search('x', 1);
        const messages = [notice('s1'), batch(1, [], true)];
        for (const m of first ? messages : messages.reverse()) page.receive(m);
        expect(text('resultsContainer')).toBe('Not searched: refused <b>');
      });

      it('one of two, with and without rows of the other', () => {
        start(1);
        page.receive(batch(1, [], true));
        page.receive(notice('s2'));
        expect(groups()).toEqual(['No results', 'Not searched: refused <b>']);
        start(1);
        page.receive(batch(1, [on('s1', '/a')], true));
        page.receive(notice('s2'));
        expect(groups()[1]).toBe('Not searched: refused <b>');
        expect(paths('.file-header')).toEqual(['/a']);
      });

      it('partly searched: its rows and the reason', () => {
        search('x', 1);
        page.receive(batch(1, [row('/a')], true));
        page.receive(notice('s1'));
        expect(paths('.file-header')).toEqual(['/a']);
        expect(text('resultsContainer')).toContain('refused <b>');
        expect(text('resultsContainer')).not.toContain('Not searched:');
      });

      it('files can be opened right after the notice came during the search', () => {
        search('x', 1);
        page.receive(batch(1, [row('/a')]));
        jest.advanceTimersByTime(200);
        page.receive(notice('s1'));
        page.all('.file-header')[0].click();
        expect(page.all('.match-item')).toHaveLength(1);
        jest.advanceTimersByTime(1000);
        expect(page.all('.match-item')).toHaveLength(1);
        expect(text('resultsContainer')).toContain('refused <b>');
      });

      it('is forgotten with the next search', () => {
        search('x', 1);
        page.receive(batch(1, [], true));
        page.receive(notice('s1'));
        search('y', 2);
        page.receive(batch(2, [], true));
        expect(text('resultsContainer')).toBe('No results found');
      });
    });

    it('keeps rows and message when the server disconnects', () => {
      const gone = state({ serverList: [server({ connected: false, disabled: true })] });
      search('x', 1);
      page.receive(gone);
      page.receive(batch(1, [], true));
      expect(text('resultsContainer')).toBe('No results found');
      search('x', 2);
      page.receive(batch(2, [row('/a')], true));
      page.receive(gone);
      page.$('caseSensitiveBtn').click();
      expect(paths('.file-header')).toEqual(['/a']);
    });

    it('the tab stops spinning after a search without results', () => {
      search('x', 1);
      page.receive(batch(1, [row('/a')], true));
      page.$('keepResultsBtn').click();
      search('y', 2);
      expect(text('resultTabBar')).toContain('\u27F3');
      page.receive(batch(2, [], true));
      expect(text('resultTabBar')).not.toContain('\u27F3');
    });
  });

  describe('a list too long to be in the page at once', () => {
    const ROW = 20;
    const VIEW = 600;
    /** Every row is 20 high, one below the other */
    const withLayout = () => {
      const list = page.$('resultsContainer');
      const scroller = list.parentElement!;
      const rows = new Set(['file-header', 'match-item', 'tree-file', 'tree-folder-header', 'server-header', 'tree-match-item']);
      let known = new Map<FakeNode, number>();
      let knownAt = -1;
      const heightOf = (n: FakeNode): number => {
        if (knownAt !== FakeNode.changes) { known = new Map(); knownAt = FakeNode.changes; }
        if (!known.has(n)) known.set(n, measure(n));
        return known.get(n)!;
      };
      const measure = (n: FakeNode): number => {
        if (n.tag === '#text') return 0;
        const type = n.className.split(' ')[0];
        if (rows.has(type)) return ROW;
        const own = type === 'part' && (n.style.height ?? /height: ([\d.]+)px/.exec(n.attrs.style)?.[1]);
        return own ? parseFloat(own) : n.childNodes.reduce((sum, c) => sum + heightOf(c), 0);
      };
      const topOf = (n: FakeNode): number => {
        if (n === list) return -scroller.scrollTop;
        const siblings = n.parentElement!.childNodes;
        return siblings.slice(0, siblings.indexOf(n)).reduce((sum, c) => sum + heightOf(c), topOf(n.parentElement!));
      };
      FakeNode.rectOf = (n) => {
        const inList = list.contains(n);
        const top = inList ? topOf(n) : 0;
        const height = n === scroller ? VIEW : inList ? heightOf(n) : 0;
        return { top, height, bottom: top + height };
      };
      return { scroller, height: () => heightOf(list), scrollTo: (top: number) => { scroller.scrollTop = top; scroller.fire('scroll'); } };
    };
    /** The paths or lines in the visible area, from top to bottom */
    const visible = (selector = '.file-header, .match-item, .tree-file, .tree-folder-header') => page.all(selector)
      .filter((n) => { const r = n.getBoundingClientRect(); return r.bottom > 0 && r.top < VIEW; })
      .map((n) => n.dataset.line || n.dataset.path || n.textContent);
    const name = (i: number) => '/d/f' + String(i).padStart(5, '0');
    const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ ...row(name(from + i)), line: undefined, match: undefined }));
    const findNames = () => { page.$('findFilesBtn').click(); search('f', 1); };

    it('has only the rows near the visible ones in the page, and every row where it belongs', () => {
      const { height, scrollTo } = withLayout();
      findNames();
      page.receive(batch(1, names(0, 5000), true));
      expect(page.all('.results-count')[0].textContent).toContain('5000 results');
      expect(height()).toBe(5000 * ROW);
      expect(page.all('.file-header').length).toBeLessThan(500);
      for (const first of [0, 2500, 4970, 1234, 7]) {
        scrollTo(first * ROW);
        expect(visible()).toEqual(names(first, first + 30).map((r) => r.path));
        expect(height()).toBe(5000 * ROW);
      }
    });

    it('draws no rows while the list has no room on screen', () => {
      const { scroller } = withLayout();
      Object.assign(scroller, { clientHeight: 0 });
      findNames();
      page.receive(batch(1, names(0, 5000), true));
      expect(page.all('.file-header').length).toBe(0);
      Object.assign(scroller, { clientHeight: VIEW });
      page.resize();
      expect(visible()).toEqual(names(0, 30).map((r) => r.path));
    });

    it('takes rows out of the page again after a long way', () => {
      const { height, scrollTo } = withLayout();
      findNames();
      page.receive(batch(1, names(0, 5000), true));
      for (let top = 0; top < 5000 * ROW; top += 1900) scrollTo(top);
      expect(page.all('.file-header').length).toBeLessThan(4200);
      expect(height()).toBe(5000 * ROW);
      scrollTo(0);
      expect(visible()).toEqual(names(0, 30).map((r) => r.path));
    });

    it('shows the same rows at the same place when others come above them', () => {
      const { scrollTo } = withLayout();
      findNames();
      jest.useFakeTimers();
      page.receive(batch(1, names(3000, 6000)));
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      page.$('treeViewBtn').click();
      scrollTo(1000 * ROW);
      const before = visible();
      expect(before.length).toBeGreaterThan(25);
      page.receive(batch(1, names(0, 3000), true));
      expect(visible()).toEqual(before);
    });

    it('stays scrolled when more rows arrive while a button in the list has the keyboard focus', () => {
      const { scroller, scrollTo } = withLayout();
      search('x', 1);
      page.receive(batch(1, names(0, 200).map((r) => row(r.path)), true));
      scrollTo(500);
      const button = page.all('.reveal-btn')[30];
      button.focus();
      // Giving the focus back has the browser do the layout of a list without rows
      const focus = jest.spyOn(Object.getPrototypeOf(button), 'focus').mockImplementation(() => { scroller.scrollTop = 0; });
      page.receive(batch(1, [row('/b')], true));
      expect(focus).toHaveBeenCalled();
      focus.mockRestore();
      expect(page.all('.results-count')[0].textContent).toContain('201 results');
      expect(scroller.scrollTop).toBe(500);
    });

    it('does the same in the tree of the second server', () => {
      const { scrollTo } = withLayout();
      page.$('findFilesBtn').click();
      search('f', 1);
      const scopeServers = [{ id: 's1', name: 'web' }, { id: 's2', name: 'db' }];
      page.receive({ type: 'searching', query: 'f', scopeServers, searchId: 2 });
      const second = names(0, 2000).map((r) => ({ ...r, path: r.path.replace('/f', '/g'), connectionId: 's2', connectionName: 'db' }));
      jest.useFakeTimers();
      page.receive(batch(2, [...names(0, 100), ...second]));
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      page.$('treeViewBtn').click();
      scrollTo(1000 * ROW);
      const before = visible();
      page.receive(batch(2, names(100, 3000), true));
      expect(visible()).toEqual(before);
    });

    it('opens and closes a file with thousands of rows between others', () => {
      const { height, scrollTo } = withLayout();
      search('x', 1);
      const many = Array.from({ length: 3000 }, (_, i) => ({ ...row(name(500)), line: i + 1 }));
      page.receive(batch(1, [...names(0, 500).map((r) => row(r.path)), ...many, ...names(501, 1000).map((r) => row(r.path))], true));
      const header = () => page.all('.file-header').find((n) => n.dataset.path === name(500))!;
      scrollTo(500 * ROW);
      header().click();
      expect(height()).toBe((1000 + 3000) * ROW);
      expect(page.all('.match-item').length).toBeLessThan(500);
      scrollTo((501 + 2990) * ROW);
      expect(visible()).toEqual([...Array.from({ length: 10 }, (_, i) => String(2991 + i)), ...names(501, 521).map((r) => r.path)]);
      scrollTo(500 * ROW);
      header().click();
      expect(height()).toBe(1000 * ROW);
      expect(visible()).toEqual(names(500, 530).map((r) => r.path));
    });

    it('stays cut into parts when one is scrolled to before a new folder was drawn', () => {
      const { scrollTo } = withLayout();
      findNames();
      jest.useFakeTimers();
      page.receive(batch(1, ['/a', '/b', '/c'].flatMap((folder) => names(0, 3000).map((r) => ({ ...r, path: folder + r.path })))));
      jest.runOnlyPendingTimers();
      page.$('treeViewBtn').click();
      page.receive(batch(1, [{ ...row('/c/d/new/x'), line: undefined, match: undefined }]));
      scrollTo(6500 * ROW);
      expect(page.all('.tree-file').length).toBeLessThan(700);
      jest.useRealTimers();
    });

    it('can be left at its end in the smallest steps', () => {
      const { scroller, height, scrollTo } = withLayout();
      Object.defineProperties(scroller, { clientHeight: { value: VIEW }, scrollHeight: { get: height } });
      findNames();
      page.receive(batch(1, names(0, 5000), true));
      const end = 5000 * ROW - VIEW;
      scrollTo(end);
      scrollTo(end - 1);
      expect(scroller.scrollTop).toBe(end - 1);
    });

    it('stays where it is when results are kept, and every tab has its own place', () => {
      const { scroller, scrollTo } = withLayout();
      // The tabs are above the rows in the same scrolled area
      const intoView = jest.spyOn(FakeNode.prototype, 'scrollIntoView').mockImplementation(() => { scroller.scrollTop = 0; });
      findNames();
      page.receive(batch(1, names(0, 5000), true));
      scrollTo(1000 * ROW);
      page.$('keepResultsBtn').click();
      expect(scroller.scrollTop).toBe(1000 * ROW);
      search('g', 2);
      page.receive(batch(2, names(0, 4000), true));
      scrollTo(2000 * ROW);
      page.all('.result-tab')[0].click();
      expect(visible()).toEqual(names(1000, 1030).map((r) => r.path));
      page.all('.result-tab')[1].click();
      expect(visible()).toEqual(names(2000, 2030).map((r) => r.path));
      intoView.mockRestore();
    });

    it('keeps its place when rows arrive while it is not on screen', () => {
      const { scroller, height, scrollTo } = withLayout();
      // A list without rows is at its top
      let top = 0;
      Object.defineProperty(scroller, 'scrollTop', { get: () => (top = Math.min(top, Math.max(0, height() - VIEW))), set: (to) => { top = to; } });
      findNames();
      jest.useFakeTimers();
      page.receive(batch(1, names(100, 5000)));
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      scrollTo(1000 * ROW);
      const before = visible();
      Object.assign(scroller, { clientHeight: 0 });
      page.receive(batch(1, names(0, 100), true));
      Object.assign(scroller, { clientHeight: VIEW });
      page.resize();
      expect(page.all('.results-count')[0].textContent).toContain('5000 results');
      expect(visible()).toEqual(before);
    });

    it('Collapse All goes to the folder that was on screen', () => {
      const { scrollTo } = withLayout();
      findNames();
      const folder = (d: number) => '/d' + String(d).padStart(3, '0');
      const rows = Array.from({ length: 200 * 50 }, (_, i) => ({ ...row(`${folder(Math.floor(i / 50))}/f${i % 50}`), line: undefined, match: undefined }));
      page.receive(batch(1, rows, true));
      page.$('treeViewBtn').click();
      scrollTo((120 * 51 + 40) * ROW);
      expect(visible('.tree-folder-header')[0]).toContain(folder(121).slice(1));
      page.$('expandToggleBtn').click();
      expect(page.all('.tree-file')).toHaveLength(0);
      expect(visible('.tree-folder-header')[0]).toContain(folder(120).slice(1));
    });

    it('copies every selected row, also those not in the page', () => {
      withLayout();
      findNames();
      page.receive(batch(1, names(0, 3000), true));
      const list = page.$('resultsContainer');
      page.select({ isCollapsed: false, containsNode: () => true, getRangeAt: () => ({ intersectsNode: () => true, cloneContents: () => list }) });
      let text = '';
      list.fire('copy', { clipboardData: { setData: (_type: string, value: string) => { text = value; } } });
      expect(text.split('\n')).toEqual(names(0, 3000).map((r) => r.path));
    });
  });

  describe('the keyboard focus stays on the same row when more results arrive', () => {
    const arrive = (id: string, results: unknown[]) => {
      jest.useFakeTimers();
      page.receive(batch(1, results));
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      return id;
    };
    it('on a folder', () => {
      search('x', 1);
      arrive('1', [row('/a/1'), row('/d/1')]);
      page.$('treeViewBtn').click();
      const folder = (name: string) => page.all('.tree-folder-header').find((n) => n.textContent.includes(name))!;
      folder('d').focus();
      arrive('2', [row('/b/1')]);
      expect(page.focused()).toBe(folder('d'));
    });
    it('on a line', () => {
      search('x', 1);
      arrive('1', [row('/a', 'x', 1), row('/a', 'x', 8)]);
      pressExpand('Expand All');
      page.all('.match-item')[1].focus();
      arrive('2', [row('/b')]);
      expect([page.focused()!.dataset.path, page.focused()!.dataset.line]).toEqual(['/a', '8']);
    });
  });

  it('selecting text with the mouse does not open the file, a click does', () => {
    search('x', 1);
    page.receive(batch(1, [row('/a')], true));
    pressExpand('Expand All');
    const item = () => page.all('.match-item')[0];
    const press = (clientX: number) => item().fire('mousedown', { button: 0, clientX, clientY: 5 });
    page.select({ isCollapsed: false });
    press(10);
    item().click({ detail: 1, clientX: 90, clientY: 5 });
    expect(sent('openResult')).toEqual([]);
    // Enter on a row is a click without a mouse
    item().click({ detail: 0, clientX: 0, clientY: 0 });
    press(10);
    item().click({ detail: 1, clientX: 11, clientY: 5 });
    expect(sent('openResult').length).toBe(2);
  });

  it('a path with a carriage return is sent as it is', () => {
    search('x', 1);
    page.receive(batch(1, [row('/a\rb')], true));
    pressExpand('Expand All');
    page.all('.match-item')[0].click();
    expect(sent('openResult')[0].result.path).toBe('/a\rb');
  });

  it('shows why a connection failed as plain text', () => {
    page.receive(state({ serverList: [server({ status: 'failed', connected: false, error: `can't <open>` })] }));
    expect(page.all('.server-status')[0].title).toBe(`Connection failed: can't <open>`);
  });

  it('the tabs of kept results work with the keyboard', () => {
    search('first', 1);
    page.receive(batch(1, [row('/a')], true));
    page.$('keepResultsBtn').click();
    const tab = () => page.all('.result-tab');
    expect(tab().map((t) => t.tabIndex)).toEqual([0, 0]);
    tab()[1].focus();
    tab()[1].fire('keydown', { key: 'Enter' });
    expect(tab()[1].classList.contains('active')).toBe(true);
    expect(page.focused()).toBe(tab()[1]);
  });

  it('Enter that ends typing a word in Japanese or Chinese does not search', () => {
    page.receive(state());
    page.$('searchInput').value = 'x';
    page.$('searchInput').fire('keydown', { key: 'Enter', isComposing: true });
    expect(page.sent.filter((m) => m.type === 'search')).toEqual([]);
  });

  it.each(['Enter', 'Escape'])('%s while typing a word in Japanese or Chinese leaves the folder field open', (key) => {
    page.receive(state());
    page.all('.add-path-link')[0].click();
    const field = page.all('.path-input')[0];
    field.value = '/srv/x';
    field.fire('keydown', { key, isComposing: true });
    expect(page.all('.path-input')).toEqual([field]);
    expect(page.sent.filter((m) => m.type === 'addServerPath')).toEqual([]);
  });

  describe('highlighting', () => {
    const marks = (query: string, line: string, ...toggles: string[]) => {
      toggles.forEach((id) => page.$(id).click());
      search(query, 1);
      page.receive(batch(1, [row('/a', line)], true));
      page.all('.file-header')[0].click();
      return highlighted();
    };

    it.each([
      ['(\\w+\\s?)+;', []],
      ['(\\w+(\\s)?)+;', []],
      ['(\\w|[a-z]| )+;', []],
      ['^((\\w+) ?)*;', ['ab;']],
      ['(\\w{1,} ){2,};', []],
      ['(\\d{1,3}\\.){3}\\d+', ['10.0.0.1']],
      ['\\w+(;)+', ['ab;']],
    ])('an expression that could stop the page is not used to mark: %s', (query, expected) => {
      expect(marks(query, 'ab; 10.0.0.1 ' + 'word '.repeat(40), 'regexBtn')).toEqual(expected);
      expect(page.all('.match-text')[0].textContent).toContain('ab; 10.0.0.1 word');
    });
    it('knows \\< and \\>', () => {
      expect(marks('\\<foo|bar\\>', 'foo xfoo bar barx', 'regexBtn')).toEqual(['foo', 'bar']);
    });
    it('knows letters that are not English', () => {
      expect(marks('caf', 'caf\u00e9 caf_ caf caf1', 'wholeWordBtn')).toEqual(['caf']);
      expect(page.all('.match-highlight')[0].parentElement!.childNodes[0].textContent).toBe('caf\u00e9 caf_ ');
    });
    it('still takes an expression that is only valid without Unicode rules', () => {
      expect(marks('a\\-b{', 'a-b{ ab', 'regexBtn')).toEqual(['a-b{']);
    });
    it.each([
      // Only an end of the match that is a word character needs a word boundary, as in VS Code
      ['foo(', 'int foo(int a) xfoo(', ['foo('], 'wholeWordBtn'],
      ['->', 'a->b', ['->'], 'wholeWordBtn'],
      ['.name', 'x.name x.names', ['.name'], 'wholeWordBtn'],
      ['\\w+', 'Vi\u1ec7t Nam', ['Vi\u1ec7t', 'Nam'], 'regexBtn'],
      ['[[:digit:]]+', 'ab 12 c3', ['12', '3'], 'regexBtn'],
      ['[^[:alnum:]_]', 'a_\u1ec7-1', ['-'], 'regexBtn'],
      ['^\\t', '\tint a;', ['\t'], 'regexBtn'],
      ['\\s$', 'end ', [' '], 'regexBtn'],
    ])('marks %j in %j as the search on the server sees it', (query, line, expected, toggle) => {
      expect(marks(query, line, toggle)).toEqual(expected);
      // The editor opens at the first one
      const options = { regex: toggle === 'regexBtn', wholeWord: toggle === 'wholeWordBtn' };
      const first = findSearchMatch(line, query, options)!;
      expect(line.slice(first.start, first.end)).toBe(expected[0]);
    });
    it('shows where the extension cut a very long line', () => {
      search('needle', 1);
      page.receive(batch(1, [{ ...row('/a', 'a needle b'), cutStart: true, cutEnd: true }], true));
      page.all('.file-header')[0].click();
      expect(page.all('.match-text')[0].textContent).toBe('\u2026a needle b\u2026');
      expect(highlighted()).toEqual(['needle']);
    });
    it('shows all rows when their lines are very long, each with a part of its line', () => {
      const line = 'a'.repeat(300000) + 'needle' + 'needle '.repeat(100000);
      search('needle', 1);
      page.receive(batch(1, Array.from({ length: 5 }, (_, i) => row('/a', line, i + 1)), true));
      page.all('.file-header')[0].click();
      const shown = page.all('.match-text');
      expect(shown).toHaveLength(5);
      for (const text of shown) {
        expect(text.textContent.length + text.title.length).toBeLessThan(20000);
        expect(text.textContent).toMatch(/^\u2026a{30}needleneedle .*\u2026$/);
      }
    });
    it('clips the text before a hit far to the right; the title has it all', () => {
      const line = 'y'.repeat(5000) + ' needle ' + 'z'.repeat(50);
      expect(marks('needle', line)).toEqual(['needle']);
      const shown = page.all('.match-text')[0];
      expect(shown.textContent.indexOf('needle')).toBeLessThan(40);
      expect(shown.textContent.endsWith('z'.repeat(50))).toBe(true);
      expect(shown.title).toBe(line);
    });
  });

  describe('Pin and tabs', () => {
    const tabs = () => page.all('.tab-label').map((n) => n.textContent);
    const find = (query: string, searchId: number, ...rows: string[]) => {
      search(query, searchId);
      page.receive(batch(searchId, rows.map((p) => row(p)), true));
    };

    it('stays on the pinned rows; the Current tab keeps what was set', () => {
      page.$('caseSensitiveBtn').click();
      page.$('includeInput').value = '*.txt';
      find('needle', 1, '/a');
      page.$('treeViewBtn').click();
      page.$('searchInput').value = 'not searched yet';
      page.$('keepResultsBtn').click();
      expect(tabs()).toEqual(['"needle" (1)', 'Current']);
      expect(paths('.tree-file')).toEqual(['/a']);
      expect(page.all('#keepResultsBtn')).toHaveLength(0);
      page.all('.result-tab')[1].click();
      expect([page.$('searchInput').value, page.$('includeInput').value, isActive('caseSensitiveBtn')]).toEqual(['not searched yet', '*.txt', true]);
      expect(text('resultsContainer')).toBe('');
      find('second', 2, '/b');
      expect(paths('.tree-file')).toEqual(['/b']);
    });

    it('rows opened in a kept tab stay open when a new search starts from it', () => {
      find('one', 1, '/a');
      page.$('keepResultsBtn').click();
      page.all('.file-header')[0].click();
      find('two', 2, '/b');
      page.all('.result-tab')[0].click();
      expect(page.all('.match-item')).toHaveLength(1);
    });

    it('closing a kept tab does not lose rows of the other one', () => {
      jest.useFakeTimers();
      try {
        search('a', 1);
        page.receive(batch(1, [row('/a1'), row('/a2')], true));
        page.$('keepResultsBtn').click();
        search('b', 2);
        page.receive(batch(2, [row('/b1')]));
        jest.advanceTimersByTime(200);
        page.all('.result-tab')[0].click();
        page.all('.tab-close')[0].click();
        expect(paths('.file-header')).toEqual(['/b1']);
        page.receive(batch(2, [row('/b2')], true));
        expect(paths('.file-header')).toEqual(['/b1', '/b2']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('the oldest tab is cancelled when it has to go while it still searches', () => {
      search('oldest', 1);
      page.receive(batch(1, [row('/a')]));
      return new Promise((r) => setTimeout(r, 200)).then(() => {
        page.$('keepResultsBtn').click();
        for (let i = 2; i <= 11; i++) {
          find('q' + i, i, '/q');
          expect(sent('cancelSearch')).toEqual([]);
          page.$('keepResultsBtn').click();
        }
        expect(sent('cancelSearch')).toEqual([{ type: 'cancelSearch', searchId: 1 }]);
        expect(tabs()).toHaveLength(11);
      });
    });
  });
});
