/**
 * The search page itself (webview-src/search), run in a small fake document.
 */
import { loadSearchWebview } from '../__mocks__/webviewDom';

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
  const isActive = (id: string) => page.$(id).classList.contains('active');

  it('opens exactly the file that was clicked, whatever its name', () => {
    const paths = ['/a/say "hi".txt', "/a/it's.txt", '/a/x:12:y.txt', '/a/<b>&amp;.txt'];
    search('x', 1);
    page.receive(batch(1, paths.map((p) => row(p)), true));
    for (const item of page.all('.match-item')) item.click();
    expect(sent('openResult').map((m) => m.result.path)).toEqual(paths);
  });

  describe('highlight', () => {
    const show = (query: string, text: string, ...toggles: string[]) => {
      toggles.forEach((id) => page.$(id).click());
      search(query, 1);
      page.receive(batch(1, [row('/a', text)], true));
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
      expect(show('[[:alpha:]', 'abc', 'regexBtn')).toEqual([]);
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
    page.$('findFilesBtn').click();
    page.$('wholeWordBtn').click();
    page.receive(state());
    expect([isActive('findFilesBtn'), isActive('wholeWordBtn')]).toEqual([true, true]);
    page.$('searchInput').value = 'a';
    page.$('searchBtn').click();
    expect(sent('search').pop()).toMatchObject({ findFiles: true, wholeWord: true });
  });

  it('takes the toggles over from the first state of a reopened panel', () => {
    page = loadSearchWebview();
    page.receive(state({ findFilesMode: true, wholeWord: true }));
    expect([isActive('findFilesBtn'), isActive('wholeWordBtn')]).toEqual([true, true]);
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
      expect(page.all('.match-item').map((n) => n.dataset.path)).toEqual(['/one', '/late', '/last']);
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
      expect(page.all('.match-item').map((n) => n.dataset.path)).toEqual(['/one', '/late']);
    });
  });

  it('keeps the rows found before a cancel', () => {
    search('x', 1);
    page.receive(batch(1, [row('/found')]));
    page.receive({ type: 'searchCancelled', searchId: 1 });
    expect(page.all('.match-item').map((n) => n.dataset.path)).toEqual(['/found']);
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
    expect(page.sent.filter((m) => m.type !== 'ready')).toEqual([{ type: 'toggleServer', serverId: 's1', checked: false }]);
  });

  it('accepts 1 worker', () => {
    page.all('.processes-value')[0].click();
    const input = page.all('.processes-input')[0];
    input.value = '1';
    input.fire('keydown', { key: 'Enter' });
    expect(sent('setServerMaxProcesses')).toEqual([{ type: 'setServerMaxProcesses', serverId: 's1', value: 1 }]);
  });
});
