// webview-src/search/index.ts
//
// Search webview bootstrap and runtime. Phase 1 of the search render overhaul:
// this is a byte-equivalent lift of the script body that previously lived
// inside SearchPanel.getWebviewContent()'s template literal. Logic is
// unchanged — only string escaping is normalised (\` → `, \${ → ${).
//
// Phase 2 will dismantle this monolith into ResultStore + ListRenderer +
// TreeRenderer modules. Until then, treat this file as the existing webview
// JS, just hoisted into a real source file.
//
// TODO(Phase 2): Remove @ts-nocheck and add proper types throughout.
// The original code is plain JS with no type annotations; adding ~65 type
// assertions across scattered DOM event handlers would constitute a redesign
// rather than a lift-and-shift. Phase 2 will dismantle this monolith anyway.
// @ts-nocheck

import { info, diag, getVsCodeApi } from './log';

// Use the singleton in log.ts. Calling acquireVsCodeApi() a second time would
// throw "An instance of the VS Code API has already been acquired".
const vscode = getVsCodeApi();
info('search-webview', 'ready', { domReadyMs: Math.round(performance.now()) });

    // State
    let scopes = [];
    let serverList = [];       // New cross-server search model
    let globalMaxSearchProcesses = 2; // Updated from state messages
    // --- Tab state management ---
    // Each tab (kept or Current) owns its own isolated state.
    let tabCount = 0;

    /** What a search found: its rows by server and file. Every server of the search is there, also without rows. */
    function noResults(scopeServers) {
      const found = { servers: new Map(), count: 0, fileCount: 0 };
      for (const s of scopeServers) serverOf(found, s.id, s.name);
      return found;
    }

    function serverOf(tab, connectionId, name) {
      let server = tab.servers.get(connectionId);
      if (!server) {
        server = { kind: 'server', connectionId, name, files: [], byPath: new Map(), tree: null, count: 0 };
        tab.servers.set(connectionId, server);
      }
      return server;
    }

    function addResults(tab, results) {
      for (const result of results) {
        const server = serverOf(tab, result.connectionId, result.connectionName);
        let file = server.byPath.get(result.path);
        if (!file) {
          file = { kind: 'file', connectionId: result.connectionId, path: result.path, count: 0, matches: [], server, folder: null };
          server.byPath.set(result.path, file);
          server.files.push(file);
          tab.fileCount++;
          if (server.tree) addToTree(server.tree, file);
        }
        // Not the whole result: each has its own copy of the path
        const { line, match, cutStart, cutEnd } = result;
        if (match !== undefined || line !== undefined) file.matches.push({ line, match, cutStart, cutEnd });
        file.count++;
        for (let folder = file.folder; folder; folder = folder.parent) folder.count++;
        server.count++;
        tab.count++;
      }
    }

    /** The folders and files of one server. It is only built for the tree view, and grows with the search from then on. */
    function treeOf(server) {
      if (!server.tree) {
        server.tree = Object.assign(newFolder('', null), { server });
        for (const file of server.files) addToTree(server.tree, file);
      }
      return server.tree;
    }

    function newFolder(name, parent) {
      return { kind: 'folder', name, parent, indent: parent ? parent.indent + 1 : -1, count: 0, folders: new Map(), files: [], sorted: null };
    }

    function addToTree(root, file) {
      const parts = file.path.split('/').filter(Boolean);
      file.name = parts.pop() || file.path;
      let folder = root;
      for (const part of parts) {
        let next = folder.folders.get(part);
        if (!next) {
          next = newFolder(part, folder);
          folder.folders.set(part, next);
          folder.sorted = null;
        }
        folder = next;
      }
      file.folder = folder;
      file.indent = folder.indent + 1;
      folder.files.push(file);
      folder.sorted = null;
      for (let above = folder; above; above = above.parent) above.count += file.count;
    }

    function createTabState(overrides) {
      return Object.assign({
        id: String(++tabCount),
        query: '',
        include: '',
        exclude: '',
        caseSensitive: false,
        useRegex: false,
        wholeWord: false,
        findFilesMode: false,
        useIndex: false,
        ...noResults([]),
        hitLimit: false,
        limit: 2000,
        searchId: null,
        searching: false,
        outcome: null,        // How the search ended: 'done', 'cancelled' or 'error'
        error: '',
        completedCount: 0,
        totalCount: 0,
        filesRead: undefined, // Only some servers tell
        notices: [],          // What the search did not cover
        notSearched: [],      // Servers that were not, or not completely, searched
        searched: null,       // Query and options the shown rows were found with
        searchExpandState: 2, // 0 = all closed, 1 = all open, 2 = servers and folders open, files closed
        toggled: new Set(),   // The servers, folders and files that are not as searchExpandState says
        viewMode: 'list',
        scrollTop: 0,         // Where the list was when another tab was opened
      }, overrides || {});
    }

    let resultTabs = [];              // Array of kept tab state objects
    let activeTabId = null;           // null = Current tab
    let currentTab = createTabState(); // The "Current" tab's state (always exists)

    // Search options on screen (updated by save/restore on tab switch)
    let caseSensitive = false;
    let useRegex = false;
    let wholeWord = false;
    let findFilesMode = false;
    let useIndex = false;

    // Global state (shared across all tabs)
    let sortOrder = 'checked';
    let lastToggledServerId = null; // Where a Shift range starts
    let stateReceived = false;
    let hint = '';                  // Why the last click on Search started nothing
    let heldUntil = 0;              // The mouse button is down; not trusted for longer than this
    let pressedAt = { x: 0, y: 0 };

    /** Run now, or when the mouse button is up again: a click is lost when its target is replaced */
    function whenReleased(run) {
      if (performance.now() < heldUntil) setTimeout(() => whenReleased(run), 50);
      else run();
    }

    /** Replace the content of a part of the page. The same control there keeps the keyboard focus. */
    function replaceContent(part, html, afterwards = () => undefined, isSame = (el) => true) {
      const old = document.activeElement;
      // Only when the page has the focus, or it would be taken away from the editor
      const hadFocus = old && part.contains(old) && document.hasFocus();
      part.innerHTML = html;
      afterwards();
      if (!hadFocus) return;
      const name = (el) => el.className.split(' ')[0];
      const same = ['id', 'data-server-id', 'data-path-idx', 'data-path', 'data-connection', 'data-line', 'data-tab-id'];
      const again = [...part.querySelectorAll('[tabindex], button, input')]
        .find((el) => name(el) === name(old) && same.every((a) => el.getAttribute(a) === old.getAttribute(a)) && isSame(el))
        || [...part.querySelectorAll('.server-row')].find((el) => el.dataset.serverId === old.dataset.serverId);
      if (!again) return;
      const { scrollTop } = resultsScroller;
      again.focus({ preventScroll: true });
      resultsScroller.scrollTop = scrollTop;
    }

    function getActiveTabState() {
      if (activeTabId) return resultTabs.find(function(t) { return t.id === activeTabId; });
      return currentTab;
    }

    function findTabBySearchId(searchId) {
      return resultTabs.concat(currentTab).find(function(t) { return t.searchId === searchId; });
    }

    /** The tab a search message belongs to, undefined when that tab is closed or searches something else now */
    function tabOf(message) {
      return message.searchId ? findTabBySearchId(message.searchId) : currentTab;
    }

    function canSearch() {
      return serverList.length > 0 ? serverList.some(s => s.checked && !s.disabled) : scopes.length > 0;
    }

    // Search or Cancel button, whichever fits the tab on screen
    function updateSearchButtons() {
      const searching = getActiveTabState().searching;
      searchBtn.style.display = searching ? 'none' : 'inline-block';
      cancelBtn.style.display = searching ? 'inline-block' : 'none';
    }

    function renderNotices() {
      const tab = getActiveTabState();
      const notices = [...tab.notices];
      if (tab.count > 0 && tab.outcome === 'cancelled') notices.unshift('Search cancelled. These are the results found until then.');
      if (tab.count > 0 && tab.outcome === 'error') notices.unshift('Error: ' + tab.error);
      if (hint && tab.searched) notices.unshift(hint);
      searchNotices.textContent = '';
      for (const notice of notices) {
        const line = document.createElement('div');
        line.textContent = notice;
        searchNotices.appendChild(line);
      }
      searchNotices.style.display = notices.length > 0 ? 'block' : 'none';
    }

    /** What is typed and set on screen */
    function inputState() {
      return {
        query: searchInput.value, include: includeInput.value, exclude: excludeInput.value,
        caseSensitive, useRegex, wholeWord, findFilesMode, useIndex,
      };
    }

    /** The options as a search uses them: Whole Word and Regular Expression do not apply to file names */
    function searchOptions() {
      return { caseSensitive, regex: useRegex && !findFilesMode, wholeWord: wholeWord && !findFilesMode, findFiles: findFilesMode };
    }

    function saveCurrentInputState() {
      Object.assign(getActiveTabState(), inputState(), { scrollTop: resultsScroller.scrollTop });
    }

    function restoreTabState(tab) {
      searchInput.value = tab.query || '';
      includeInput.value = tab.include || '';
      excludeInput.value = tab.exclude || '';
      caseSensitive = tab.caseSensitive || false;
      useRegex = tab.useRegex || false;
      wholeWord = tab.wholeWord || false;
      findFilesMode = tab.findFilesMode || false;
      useIndex = tab.useIndex || false;
      hint = '';
      updateToggles();
      updateSearchButtons();
      renderNotices();
    }

    function updateToggles() {
      caseSensitiveBtn.classList.toggle('active', caseSensitive);
      for (const [button, on, title] of [[wholeWordBtn, wholeWord, 'Match Whole Word'], [regexBtn, useRegex, 'Use Regular Expression']]) {
        button.classList.toggle('active', on && !findFilesMode);
        button.disabled = findFilesMode;
        button.title = title + (findFilesMode ? ' (not used when finding files by name)' : '');
      }
      findFilesBtn.classList.toggle('active', findFilesMode);
      findFilesBtn.title = findFilesMode
        ? 'Search File Content \u2014 search for text inside files'
        : 'Find Files by Name \u2014 search for filenames instead of file content';
      searchInput.placeholder = findFilesMode ? 'File name (* and ? are wildcards)' : 'Search';
      // Indexed search is only meaningful for filename search, so its button is shown only then
      useIndexBtn.style.display = findFilesMode ? 'inline-block' : 'none';
      useIndexBtn.classList.toggle('active', useIndex);
    }

    /** A kept tab goes away: stop its search on the server */
    function dropTab(tab) {
      resultTabs = resultTabs.filter(function(t) { return t !== tab; });
      if (tab.searching && tab.searchId) vscode.postMessage({ type: 'cancelSearch', searchId: tab.searchId });
    }

    // Elements
    const searchInput = document.getElementById('searchInput');
    const includeInput = document.getElementById('includeInput');
    const excludeInput = document.getElementById('excludeInput');
    const caseSensitiveBtn = document.getElementById('caseSensitiveBtn');
    const wholeWordBtn = document.getElementById('wholeWordBtn');
    const regexBtn = document.getElementById('regexBtn');
    const findFilesBtn = document.getElementById('findFilesBtn');
    const useIndexBtn = document.getElementById('useIndexBtn');
    const searchBtn = document.getElementById('searchBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const sortToggleBtn = document.getElementById('sortToggleBtn');
    const selectAllBtn = document.getElementById('selectAllBtn');
    const selectNoneBtn = document.getElementById('selectNoneBtn');
    const serverListEl = document.getElementById('serverList');
    const resultTabBar = document.getElementById('resultTabBar');
    const searchNotices = document.getElementById('searchNotices');
    const resultsHeader = document.getElementById('resultsHeader');
    const resultsContainer = document.getElementById('resultsContainer');
    const resultsScroller = resultsContainer.parentElement; // .results-section
    const patternToggle = document.getElementById('patternToggle');
    const patternChevron = document.getElementById('patternChevron');
    const patternFields = document.getElementById('patternFields');
    const resizer = document.getElementById('resizer');
    const controlsSection = document.querySelector('.controls-section');

    // Initialize
    function init() {
      // Search only on Enter key press, not on the one that ends typing a word in Japanese or Chinese
      for (const input of [searchInput, includeInput, excludeInput]) {
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) performSearch();
        });
      }

      // Search button click
      searchBtn.addEventListener('click', () => {
        performSearch();
      });

      // Cancel button click
      cancelBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'cancelSearch', searchId: getActiveTabState().searchId || undefined });
      });

      // Pattern toggle (collapsible)
      patternToggle.addEventListener('click', () => {
        const isExpanded = patternFields.classList.contains('expanded');
        patternFields.classList.toggle('expanded', !isExpanded);
        patternChevron.classList.toggle('collapsed', isExpanded);
      });

      // What is not a real button but acts like one
      document.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"], [data-node], .match-item, .tree-match-item')) {
          e.preventDefault();
          e.target.click();
        }
      });

      // Toggle buttons
      caseSensitiveBtn.addEventListener('click', () => {
        caseSensitive = !caseSensitive;
        updateToggles();
        performSearch();
      });

      wholeWordBtn.addEventListener('click', () => {
        wholeWord = !wholeWord;
        updateToggles();
        performSearch();
      });

      regexBtn.addEventListener('click', () => {
        useRegex = !useRegex;
        updateToggles();
        performSearch();
      });

      // Find files mode toggle
      findFilesBtn.addEventListener('click', () => {
        findFilesMode = !findFilesMode;
        updateToggles();
        performSearch();
      });

      // Indexed (plocate) filename search toggle \u2014 only meaningful in find-files
      // mode. Default OFF, per tab (never a persisted setting): staleness must
      // never become a silent default.
      useIndexBtn.addEventListener('click', () => {
        useIndex = !useIndex;
        updateToggles();
      });

      // Server list actions
      sortToggleBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'toggleSort' });
      });

      selectAllBtn.addEventListener('click', () => {
        toggleServers(serverList.filter(s => !s.disabled), true);
      });

      selectNoneBtn.addEventListener('click', () => {
        toggleServers(serverList.filter(s => s.checked), false);
      });

      serverListEl.addEventListener('change', (e) => {
        if (e.target.classList.contains('server-checkbox')) toggleServer(e.target.dataset.serverId, e.target.checked);
      });

      serverListEl.addEventListener('keydown', (e) => {
        const row = e.target.closest('.server-row');
        if (!row || (e.key !== ' ' && e.key !== 'Enter')) return;
        e.preventDefault();
        clickServer(row.dataset.serverId, false);
      });

      serverListEl.addEventListener('click', (e) => {
        const has = (name) => e.target.classList.contains(name);
        const serverId = e.target.dataset.serverId;
        const row = e.target.closest('.server-row');
        if (row) {
          // The checkbox reports its own change
          if (has('server-checkbox') && !e.shiftKey) return;
          e.preventDefault();
          clickServer(row.dataset.serverId, e.shiftKey);
        } else if (has('path-remove')) {
          vscode.postMessage({ type: 'removeServerPath', serverId, pathIndex: parseInt(e.target.dataset.pathIdx) });
        } else if (has('add-path-link')) {
          openPathField(e.target);
        } else if (has('processes-value')) {
          openWorkersField(e.target);
        } else if (has('processes-reset')) {
          vscode.postMessage({ type: 'setServerMaxProcesses', serverId, value: null });
        }
      });

      resultTabBar.addEventListener('click', onTabClick);
      resultsHeader.addEventListener('click', onHeaderClick);
      resultsContainer.addEventListener('click', onResultClick);
      let lastTop = 0;
      resultsScroller.addEventListener('scroll', () => {
        const atEnd = resultsScroller.scrollTop > lastTop && resultsScroller.scrollTop + resultsScroller.clientHeight >= resultsScroller.scrollHeight - 2;
        drawVisibleParts();
        if (atEnd) resultsScroller.scrollTop = resultsScroller.scrollHeight; // The rows can be higher than expected
        lastTop = resultsScroller.scrollTop;
      });
      new ResizeObserver(() => (rendered.postponed && resultsScroller.clientHeight > 0 ? renderResults() : drawVisibleParts())).observe(resultsScroller);
      document.addEventListener('copy', onCopy);

      // The names of the servers stay visible right below the header, which can have several lines
      new ResizeObserver(() => {
        resultsScroller.style.setProperty('--results-header-height', Math.floor(resultsHeader.getBoundingClientRect().height) + 'px');
      }).observe(resultsHeader);

      document.addEventListener('mousedown', (e) => {
        if (e.button === 0) heldUntil = performance.now() + 1000;
        pressedAt = { x: e.clientX, y: e.clientY };
      });

      // Resizer drag functionality (horizontal - width resize)
      let isResizing = false;
      let startX = 0;
      let startWidth = 0;

      resizer.addEventListener('mousedown', (e) => {
        isResizing = true;
        startX = e.clientX;
        startWidth = controlsSection.offsetWidth;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'ew-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
      });

      document.addEventListener('mousemove', (e) => {
        if (!isResizing) return;
        const deltaX = e.clientX - startX;
        const newWidth = Math.max(200, Math.min(window.innerWidth * 0.5, startWidth + deltaX));
        controlsSection.style.width = newWidth + 'px';
      });

      document.addEventListener('mouseup', () => {
        heldUntil = 0;
        if (isResizing) {
          isResizing = false;
          resizer.classList.remove('dragging');
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
        }
      });

      // Notify extension we're ready
      vscode.postMessage({ type: 'ready' });
    }

    // Perform search
    function performSearch() {
      const query = searchInput.value;
      if (!canSearch()) {
        hint = 'Select a server to search';
        renderNotices();
        if (!getActiveTabState().searched) renderResults();
        return;
      }
      if (!query.trim()) return;

      vscode.postMessage({
        type: 'search',
        query,
        include: includeInput.value.trim(),
        exclude: excludeInput.value.trim(),
        ...searchOptions(),
        // Indexed search only applies to filename mode; never leak it to content search.
        useIndex: findFilesMode && useIndex
      });
    }

    function toggleServer(serverId, checked) {
      lastToggledServerId = serverId;
      vscode.postMessage({ type: 'toggleServer', serverId, checked });
    }

    function toggleServers(servers, checked) {
      if (servers.length > 0) vscode.postMessage({ type: 'toggleServers', serverIds: servers.map(s => s.id), checked });
    }

    function clickServer(serverId, shiftKey) {
      const to = serverList.findIndex(s => s.id === serverId);
      const server = serverList[to];
      if (!server || server.disabled) return;
      // The list is sorted again after each tick, so look up where the first server is now
      const from = shiftKey ? serverList.findIndex(s => s.id === lastToggledServerId) : -1;
      if (from < 0) {
        toggleServer(serverId, !server.checked);
        return;
      }
      toggleServers(serverList.slice(Math.min(from, to), Math.max(from, to) + 1).filter(s => !s.disabled), !server.checked);
      lastToggledServerId = serverId;
    }

    // '+ Add folder' and Workers: the list is not drawn again while such a field is open
    let fieldOpen = false;
    let serversChanged = false;

    /** Enter and leaving the field save, Escape does not */
    function openField(input, opener, remove, save) {
      let open = true;
      const close = (commit, byKey) => {
        if (!open) return; // Removing the field takes its focus, which calls this again
        open = false;
        fieldOpen = false;
        if (commit) save();
        remove();
        if (byKey) opener.focus();
        if (serversChanged) whenReleased(renderServers);
      };
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
        e.preventDefault();
        close(e.key === 'Enter', true);
      });
      input.addEventListener('blur', () => close(true, false));
      input.focus();
      fieldOpen = true;
    }

    function openPathField(link) {
      const inputRow = document.createElement('div');
      inputRow.className = 'path-input-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'path-input';
      input.placeholder = '/path/to/search';
      inputRow.appendChild(input);
      link.parentElement.insertBefore(inputRow, link);
      openField(input, link, () => inputRow.remove(), () => {
        const path = input.value.trim();
        if (path) vscode.postMessage({ type: 'addServerPath', serverId: link.dataset.serverId, path });
      });
    }

    const WORKERS_TITLE = 'Number of parallel search processes on this server (1 to 10)';

    function openWorkersField(valueEl) {
      const serverId = valueEl.dataset.serverId;
      const server = serverList.find(s => s.id === serverId);
      if (!server) return;
      const currentVal = server.maxSearchProcesses || globalMaxSearchProcesses;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.max = '10';
      input.title = WORKERS_TITLE;
      input.value = String(currentVal);
      input.className = 'processes-input';
      valueEl.replaceWith(input);
      openField(input, valueEl, () => input.replaceWith(valueEl), () => {
        const val = parseInt(input.value, 10);
        if (val !== currentVal && val >= 1 && val <= 10) vscode.postMessage({ type: 'setServerMaxProcesses', serverId, value: val });
      });
      input.select();
    }

    // Render server list (replaces old renderScopes)
    function renderServers() {
      serversChanged = fieldOpen;
      if (fieldOpen) return;
      if (serverList.length === 0) {
        serverListEl.innerHTML = '<div class="no-servers">No servers configured.</div>';
        return;
      }

      let html = '';
      serverList.forEach((server) => {
        const statusIcon = server.status === 'connecting' ? '\u{1F504}'
          : server.status === 'failed' ? '\u{274C}'
          : server.connected ? '\u{1F7E2}'
          : server.hasCredential ? '\u{26A1}'
          : '\u{26AA}';

        const statusTitle = server.status === 'connecting' ? 'Connecting to server...'
          : server.status === 'failed' ? ('Connection failed: ' + (server.error || 'Unknown error'))
          : server.connected ? 'Include this server in search'
          : server.hasCredential ? 'Include this server \u2014 will auto-connect using saved credentials'
          : 'Save credentials first to search this server';

        const disabledAttr = server.disabled ? ' disabled' : '';
        const disabledClass = server.disabled ? ' disabled' : '';
        const checkedAttr = server.checked ? ' checked' : '';
        // Two servers with the same address behind other jump hosts differ in the route only
        const route = server.route ? ' ' + escapeHtml(server.route) : '';
        const displayName = escapeHtml(server.name) + ' (' + escapeHtml(server.username) + ')' + route;
        const fullTitle = escapeHtml(server.name) + ' (' + escapeHtml(server.username) + ') \u2014 ' + escapeHtml(server.host) + ':' + server.port + route;

        html += '<div class="server-group">';
        html += '<div class="server-row' + disabledClass + '" tabindex="0" data-server-id="' + escapeHtml(server.id) + '" title="' + fullTitle + '">';
        html += '<input type="checkbox" class="server-checkbox" data-server-id="' + escapeHtml(server.id) + '"' + checkedAttr + disabledAttr + ' title="' + escapeHtml(statusTitle) + '">';
        html += '<span class="server-name">' + displayName + '</span>';
        html += '<span class="server-status" title="' + escapeHtml(statusTitle) + '">' + statusIcon + '</span>';
        html += '</div>';

        // Search paths
        html += '<div class="server-paths' + (server.searchPaths.length === 0 ? ' empty' : '') + '">';
        if (server.searchPaths.length > 0) {
          server.searchPaths.forEach((sp, pathIdx) => {
            const pathIcon = sp.isFile ? '\u{1F4C4}' : '\u{1F4C1}';
            let pathClass = 'path-item';
            let pathTitle = escapeHtml(sp.path);
            let warnIcon = '';

            if (sp.redundantOf) {
              pathClass += ' redundant';
              pathTitle = 'Already included by ' + escapeHtml(sp.redundantOf) + ' \u2014 this path will be skipped';
            } else if (sp.overlapWarning) {
              pathClass += ' overlap';
              pathTitle = escapeHtml(sp.overlapWarning) + ' \u2014 results may be duplicated (different permissions)';
              warnIcon = ' \u{26A0}\u{FE0F}';
            }

            html += '<div class="' + pathClass + '">';
            html += '<span class="path-icon">' + pathIcon + '</span>';
            html += '<span class="path-text" title="' + pathTitle + '">' + escapeHtml(sp.path) + warnIcon + '</span>';
            html += '<button class="path-remove" data-server-id="' + escapeHtml(server.id) + '" data-path-idx="' + pathIdx + '" title="Remove this search path">\u00D7</button>';
            html += '</div>';
          });

          // Add folder link (only if server is not disabled)
          if (!server.disabled) {
            html += '<a class="add-path-link" data-server-id="' + escapeHtml(server.id) + '" role="button" tabindex="0" title="Add another folder to search on this server">+ Add folder</a>';
          }
        } else if (!server.disabled) {
          html += '<span class="no-paths" title="Server will search from / (root). Click + Add folder to narrow scope.">/ (all files)</span>';
          html += '<a class="add-path-link" data-server-id="' + escapeHtml(server.id) + '" role="button" tabindex="0" title="Add another folder to search on this server" style="display:inline-block">+ Add folder</a>';
        } else {
          html += '<span class="no-paths">(no credentials)</span>';
        }

        // Per-server worker count control
        if (!server.disabled) {
          const hasOverride = server.maxSearchProcesses != null;
          const displayValue = hasOverride ? server.maxSearchProcesses : (globalMaxSearchProcesses || 2);
          const valueClass = hasOverride ? 'processes-value override' : 'processes-value';
          html += '<div class="server-processes">';
          html += '<span class="processes-label">Workers: </span>';
          html += '<span class="' + valueClass + '" role="button" tabindex="0" data-server-id="' + escapeHtml(server.id) + '" title="' + WORKERS_TITLE + '">' + displayValue + '</span>';
          if (hasOverride) {
            html += '<span class="processes-default"> (custom)</span>';
            html += '<button class="processes-reset" data-server-id="' + escapeHtml(server.id) + '" title="Reset to default (' + (globalMaxSearchProcesses || 2) + ')">\u00D7</button>';
          } else {
            html += '<span class="processes-default"> (default)</span>';
          }
          html += '</div>';
        }

        html += '</div>';
        html += '</div>';
      });

      replaceContent(serverListEl, html);
    }

    // Rendering while a search runs.
    //
    // Batches arrive much faster than a big list can be drawn. Rows are drawn at most
    // every 100 ms, and less often when drawing takes long, so that the page stays usable.
    // Many batches bring no rows (after the limit there can be thousands of them): then
    // only the text in the header changes.
    let progressTimer = null;
    let lastRenderMs = 0;
    let rendered = {};  // What the results area shows now
    let nodes = [];     // The servers, folders and files on screen; data-node is the position in here

    function renderProgress(now) {
      if (now) {
        clearTimeout(progressTimer);
        progressTimer = null;
        whenReleased(renderChanges);
      } else if (!progressTimer) {
        progressTimer = setTimeout(() => whenReleased(renderChanges), Math.max(100, 3 * lastRenderMs));
      }
    }

    function renderChanges() {
      progressTimer = null;
      const tab = getActiveTabState();
      const sameRows = rendered.tab === tab && rendered.servers === tab.servers && rendered.count === tab.count
        && rendered.hitLimit === tab.hitLimit;
      // "Searching..." turns into "No results" where a server has no rows
      const sameTexts = !rendered.hasEmpty || (rendered.searching === tab.searching && rendered.outcome === tab.outcome);
      if (sameRows && sameTexts) {
        diag('search-webview', 'render-skip', {
          results: tab.count, completedCount: tab.completedCount, totalCount: tab.totalCount,
        });
        renderTabBar();
        renderCount(tab);
        return;
      }
      renderResults();
    }

    // Render results
    function renderResults() {
      const started = performance.now();
      clearTimeout(progressTimer);
      progressTimer = null;
      renderTabBar();

      const tab = getActiveTabState();
      for (const s of tab.notSearched) serverOf(tab, s.connectionId, s.name);
      const servers = [...tab.servers.values()];
      for (const server of servers) server.reasons = tab.notSearched.filter((s) => s.connectionId === server.connectionId).map((s) => s.reason);
      const multiServer = servers.length > 1;
      const matchCount = tab.count;
      const { fileCount } = tab;
      // Without any rows one text is enough, unless it differs per server
      const showsList = matchCount > 0 || (multiServer && !tab.searching && tab.notSearched.length > 0);

      const sameList = rendered.tab === tab && rendered.servers === tab.servers && rendered.viewMode === tab.viewMode;
      if (sameList && rendered.showsList && resultsScroller.clientHeight === 0) {
        rendered.postponed = true; // Not on screen: the list stays as it is, so that it also keeps its place
        return;
      }
      const anchor = sameList ? topRow() : null;
      const focused = nodes[document.activeElement?.dataset?.node];
      const restore = rendered.tab === tab && rendered.viewMode === tab.viewMode ? selectionAndScroll() : () => undefined;
      nodes = [];
      parts = [];
      drawnParts = [];
      rendered = {
        tab, servers: tab.servers, viewMode: tab.viewMode, count: matchCount, hitLimit: tab.hitLimit, searching: tab.searching, outcome: tab.outcome,
        hasEmpty: servers.some((s) => s.count === 0) || !showsList,
        // Servers and folders can be closed, not only files
        hasGroups: multiServer || tab.viewMode === 'tree',
        showsList,
        summary: matchCount + ' result' + (matchCount !== 1 ? 's' : '') + ' in ' + fileCount + ' file' + (fileCount !== 1 ? 's' : '')
          + (multiServer ? ' (' + servers.map((s) => escapeHtml(s.name) + ': ' + s.count).join(', ') + ')' : ''),
        highlight: highlightRegex(tab.searched), regex: !!(tab.searched && tab.searched.regex),
      };
      info('search-webview', 'render-full', {
        results: matchCount, completedCount: tab.completedCount, totalCount: tab.totalCount, hitLimit: tab.hitLimit, viewMode: tab.viewMode,
      });

      renderHeader(tab);
      const { scrollTop } = resultsScroller;
      if (!showsList) {
        const reasons = servers.flatMap((s) => s.reasons);
        replaceContent(resultsContainer, tab.searching
          ? '<div class="searching">Searching...</div>'
          : '<div class="no-results">' + escapeHtml(emptyText(tab, reasons) || hint) + '</div>');
      } else if (resultsScroller.clientHeight === 0) {
        rendered.postponed = true; // Not on screen, so nothing can be measured
        replaceContent(resultsContainer, '');
      } else {
        measureRows();
        partScale = 1;
        const height = servers.reduce((sum, s) => sum + measure(tab, s), 0);
        partScale = Math.min(1, maxListHeight() / height);
        replaceContent(resultsContainer, multiServer ? servers.map((s) => nodeHtml(tab, s)).join('') : bodyHtml(tab, servers[0]), () => {
          resultsScroller.scrollTop = anchor && scrollTop > 0 ? offsetOf(tab, anchor.node) : scrollTop;
          drawVisibleParts();
          if (anchor && scrollTop > 0) scrollBackTo(tab, anchor);
          restore();
        }, (el) => nodes[el.dataset.node] === focused);
      }
      resultsContainer.offsetHeight; // Have the layout done here, it is part of the cost
      lastRenderMs = performance.now() - started;
    }

    /** Why there are no rows. For one server of several the texts are shorter. */
    function emptyText(tab, reasons, oneOfSeveral) {
      if (reasons.length > 0) return 'Not searched: ' + reasons.join('; ');
      if (tab.searching) return 'Searching...';
      if (tab.outcome === 'cancelled') return oneOfSeveral ? 'Cancelled' : 'Search cancelled';
      if (tab.outcome === 'error') return 'Error: ' + tab.error;
      if (tab.outcome === 'done') return oneOfSeveral ? 'No results' : 'No results found';
      return '';
    }

    function renderHeader(tab) {
      resultsHeader.style.display = rendered.showsList || progressText(tab) ? 'flex' : 'none';
      if (!rendered.showsList) {
        replaceContent(resultsHeader, '<span class="results-count"></span>');
        renderCount(tab);
        return;
      }
      const limitWarning = tab.hitLimit
        ? `<span class="limit-warning" title="Click to increase limit">⚠️ Limit ${tab.limit} reached - <a href="#" id="increaseLimitLink">increase limit</a></span>` : '';
      const showPinBtn = !activeTabId && tab.count > 0;
      const expandTitle = getExpandToggleTitle(tab);
      const viewMode = tab.viewMode;
      replaceContent(resultsHeader, `
        <span class="results-count"></span>
        ${limitWarning}
        ${showPinBtn ? '<button id="keepResultsBtn" class="view-toggle-btn" title="Keep Results (Pin)"><svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style="vertical-align:middle"><path d="M10.97 2.29a.75.75 0 0 1 .073.976l-.073.084L9.06 5.26l1.57 1.57 1.73-1.72a.75.75 0 0 1 1.133.976l-.073.084-1.73 1.72.97.97a.75.75 0 0 1-.976 1.133l-.084-.073L9.87 8.19 7.81 10.25l.97.97a.75.75 0 0 1-.976 1.133l-.084-.073-4.5-4.5a.75.75 0 0 1 .976-1.133l.084.073.97.97 2.06-2.06-1.73-1.72a.75.75 0 0 1 .976-1.133l.084.073 1.73 1.72L9.91 2.29a.75.75 0 0 1 1.06 0z"/></svg></button>' : ''}
        ${expandTitle ? `<button id="expandToggleBtn" class="view-toggle-btn" title="${expandTitle}">${EXPAND_ICONS[expandTitle]}</button>` : ''}
        <button id="listViewBtn" class="view-toggle-btn ${viewMode === 'list' ? 'active' : ''}" title="List View">☰</button>
        <button id="treeViewBtn" class="view-toggle-btn ${viewMode === 'tree' ? 'active' : ''}" title="Tree View"><svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" style="vertical-align: middle;"><path d="M1 2h6v1.5H1zm4 4h6v1.5H5zm0 4h6v1.5H5zM3 3.5h1.5v3H3zm0 4h1.5v3H3z"/></svg></button>
      `);
      renderCount(tab);
    }

    /** How far a running search is, empty when that is not known */
    function progressText(tab) {
      if (!tab.searching) return '';
      const parts = [];
      if (tab.filesRead !== undefined) parts.push(tab.filesRead + ' file' + (tab.filesRead !== 1 ? 's' : '') + ' read');
      if (tab.totalCount > (parts.length > 0 ? 1 : 0)) parts.push(tab.completedCount + '/' + tab.totalCount + ' done');
      return parts.join(', ');
    }

    /** The text at the left of the header */
    function renderCount(tab) {
      const countEl = resultsHeader.querySelector('.results-count');
      if (!countEl) return;
      const progress = progressText(tab);
      if (!rendered.showsList) {
        resultsHeader.style.display = progress ? 'flex' : 'none';
        countEl.textContent = 'Searching... (' + progress + ')';
        return;
      }
      countEl.innerHTML = rendered.summary
        + (progress ? '<span style="opacity: 0.7"> (' + progress + '...)</span>' : '')
        + (tab.outcome === 'cancelled' ? ' \u2014 search cancelled' : '');
    }

    function onHeaderClick(e) {
      const button = e.target.closest('#keepResultsBtn, #expandToggleBtn, #listViewBtn, #treeViewBtn, #increaseLimitLink');
      if (!button) return;
      const tab = getActiveTabState();
      info('search-webview', 'click-header', { button: button.id, viewMode: tab.viewMode, searchExpandState: tab.searchExpandState });
      if (button.id === 'increaseLimitLink') {
        e.preventDefault();
        vscode.postMessage({ type: 'increaseLimit' });
      } else if (button.id === 'keepResultsBtn') {
        keepResults();
      } else {
        if (button.id === 'expandToggleBtn') {
          tab.searchExpandState = nextExpandState(tab);
          tab.toggled.clear();
        } else {
          tab.viewMode = button.id === 'treeViewBtn' ? 'tree' : 'list';
        }
        renderResults();
      }
    }

    /** Pin: the Current tab becomes a kept tab and stays on screen. A new Current tab takes over what is set. */
    function keepResults() {
      const kept = currentTab;
      resultTabs.push(kept);
      if (resultTabs.length > 10) dropTab(resultTabs[0]);
      // Notify extension to preserve this search (don't abort on new search)
      if (kept.searching && kept.searchId) vscode.postMessage({ type: 'keepSearch', searchId: kept.searchId });
      currentTab = createTabState({ ...inputState(), viewMode: kept.viewMode });
      activeTabId = kept.id;
      renderTabBar();
      renderHeader(kept);
    }

    /** What the button that opens and closes everything does next. It skips steps that change nothing. */
    function nextExpandState(tab) {
      if (rendered.hasGroups && opensFiles(tab)) return tab.searchExpandState === 0 ? 2 : 0;
      if (rendered.hasGroups) return (tab.searchExpandState + 1) % 3;
      return tab.searchExpandState === 1 ? 2 : 1;
    }

    const EXPAND_ICONS = { 'Expand All': '⊞', 'Collapse to File Level': '≡', 'Collapse All': '⊟' };

    function getExpandToggleTitle(tab) {
      if (!rendered.hasGroups && opensFiles(tab)) return ''; // Nothing to open
      const next = nextExpandState(tab);
      if (next === 1 || (next === 2 && opensFiles(tab))) return 'Expand All';
      return next === 2 && rendered.hasGroups ? 'Collapse to File Level' : 'Collapse All';
    }

    /** Files found by name have no rows; a click opens the file */
    function opensFiles(tab) {
      return !!tab.searched && tab.searched.findFiles;
    }

    function isOpen(tab, node) {
      const byDefault = node.kind === 'file' ? tab.searchExpandState === 1 : tab.searchExpandState !== 0;
      return byDefault !== tab.toggled.has(node);
    }

    // Only the rows near the visible ones are in the page.
    //
    // A list longer than one part (PART_HEIGHT) is cut into parts. Each is an element as high as its rows
    // will be, and gets them when it comes near the visible area. A file or folder in a part can
    // be longer than that itself: then what is in it is cut into parts again.
    const PART_HEIGHT = 2000;
    const DRAW_AHEAD = 1000;
    const KEEP_WITHIN = 20000;
    // Browsers end an element at 33 million pixels of the screen. The parts of a longer list are less high until drawn.
    const maxListHeight = () => 30e6 / (window.devicePixelRatio || 1);
    let parts = [];       // { draw, items } of every part; data-part is the position in here
    let drawnParts = [];  // The elements that have their rows now
    let partScale = 1;
    let rowHeights = {};

    function partsHtml(items, height, draw) {
      const from = [0];
      const heights = [0];
      for (let i = 0; i < items.length; i++) {
        if (heights[heights.length - 1] >= PART_HEIGHT) {
          from.push(i);
          heights.push(0);
        }
        heights[heights.length - 1] += height(items[i]);
      }
      if (from.length === 1) return draw(items);
      return from.map((start, i) => `<div class="part waiting" data-part="${parts.push({ items, start, end: from[i + 1], draw }) - 1}" `
        + `style="height: ${heights[i] * partScale}px;"></div>`).join('');
    }

    /** Give the parts near the visible area their rows, and take them from parts far away */
    function drawVisibleParts() {
      if (resultsScroller.clientHeight === 0) return; // Not on screen: every part would look near
      for (;;) {
        // In the order on screen, and never one inside another, so the visible ones can be searched for
        const waiting = resultsContainer.querySelectorAll('.part.waiting');
        const view = resultsScroller.getBoundingClientRect();
        let low = 0;
        for (let high = waiting.length; low < high;) {
          const middle = (low + high) >> 1;
          if (waiting[middle].getBoundingClientRect().bottom < view.top - DRAW_AHEAD) low = middle + 1;
          else high = middle;
        }
        const near = [];
        for (; low < waiting.length && waiting[low].getBoundingClientRect().top <= view.bottom + DRAW_AHEAD; low++) near.push(waiting[low]);
        if (near.length === 0) break;
        for (const el of near) {
          const { items, start, end, draw } = parts[el.dataset.part];
          el.innerHTML = draw(items.slice(start, end));
          el.style.height = '';
          el.classList.remove('waiting');
          drawnParts.push(el);
        }
      }
      if (drawnParts.length > 40) dropFarParts();
    }

    function dropFarParts() {
      const view = resultsScroller.getBoundingClientRect();
      const selection = document.getSelection();
      drawnParts = drawnParts.filter((el) => {
        if (!resultsContainer.contains(el)) return false;
        const { top, bottom, height } = el.getBoundingClientRect();
        if (bottom > view.top - KEEP_WITHIN && top < view.bottom + KEEP_WITHIN) return true;
        if (el.contains(document.activeElement) || (!selection.isCollapsed && selection.containsNode(el, true))) return true;
        el.style.height = height * partScale + 'px';
        el.innerHTML = '';
        el.classList.add('waiting');
        return false;
      });
    }

    /** Rows that are selected but not in the page now are copied too */
    function onCopy(e) {
      const selection = document.getSelection();
      if (e.target.matches?.('input') || selection.isCollapsed || getActiveTabState().viewMode === 'tree') return;
      const range = selection.getRangeAt(0);
      if (![...resultsContainer.querySelectorAll('.part.waiting')].some((el) => range.intersectsNode(el))) return;
      const lines = [];
      const addLines = (root) => {
        for (const el of root.querySelectorAll('.part.waiting, .server-header, .file-header, .match-item')) {
          if (el.classList.contains('waiting')) {
            const { items, start, end, draw } = parts[el.dataset.part];
            const drawn = document.createElement('div');
            drawn.innerHTML = draw(items.slice(start, end));
            addLines(drawn);
          } else if (el.classList.contains('match-item')) {
            lines.push(`  ${el.dataset.line}: ${el.querySelector('.match-text')?.textContent ?? ''}`);
          } else {
            lines.push(el.dataset.path || nodes[el.dataset.node].name);
          }
        }
      };
      addLines(range.cloneContents());
      e.clipboardData.setData('text/plain', lines.join('\n'));
      e.preventDefault();
    }

    /** How high the rows are with the fonts in use */
    function measureRows() {
      const file = { kind: 'file', path: '/x', name: 'x', connectionId: '', count: 1, matches: [], indent: 0 };
      const folder = { ...newFolder('x', null), indent: 0 };
      const tab = { ...getActiveTabState(), searchExpandState: 0, toggled: new Set() };
      const name = tab.viewMode === 'tree' ? 'tree-match-item' : 'match-item';
      const samples = document.createElement('div');
      samples.innerHTML = nodeHtml(tab, file) + nodeHtml(tab, folder) + nodeHtml(tab, { ...serverOf({ servers: new Map() }, '', 'x') })
        + `<div class="${name}"><span class="match-line">1</span><span class="match-text">x</span></div>`;
      resultsContainer.appendChild(samples);
      const [fileRow, folderRow, serverRow, matchRow] = [...samples.childNodes].map((el) => el.getBoundingClientRect().height);
      rowHeights = { file: fileRow, folder: folderRow, server: serverRow, match: matchRow };
      samples.remove();
    }

    /** About how high a server, folder or file is, with everything that is open in it */
    function measure(tab, node) {
      if (node.kind === 'file') return node.height = rowHeights.file + (isOpen(tab, node) ? node.matches.length * rowHeights.match : 0);
      let height = rowHeights[node.kind];
      if (isOpen(tab, node) || (node.kind === 'server' && tab.servers.size === 1)) {
        const { folders, files } = node.kind === 'server' && tab.viewMode === 'tree' ? treeOf(node) : node;
        for (const folder of folders ? folders.values() : []) height += measure(tab, folder);
        if (tab.searchExpandState !== 1 && tab.toggled.size === 0) height += files.length * rowHeights.file;
        else for (const file of files) height += measure(tab, file);
      }
      return node.height = height;
    }

    /** The same for what was measured before. A folder can be newer than the last drawing. */
    function heightOf(tab, node) {
      return node.kind === 'file' ? measure(tab, node) : node.height ?? measure(tab, node);
    }

    /** The files and folders in a server or folder, in the order on screen */
    function childrenOf(tab, node) {
      if (node.kind === 'server') return tab.viewMode === 'tree' ? childrenOf(tab, treeOf(node)) : node.files;
      return node.sorted ??= [...[...node.folders.values()].sort(compareNames), ...node.files.sort(compareNames)];
    }

    /** Before the rows are drawn again: what is selected, and how far open files are scrolled sideways. Returns what restores it. */
    function selectionAndScroll() {
      const before = nodes;
      const scrolled = [...resultsContainer.querySelectorAll('.match-list, .tree-matches')].filter((el) => el.scrollLeft > 0)
        .map((el) => ({ node: before[el.previousElementSibling.dataset.node], left: el.scrollLeft }));
      const selection = document.getSelection();
      const from = !selection.isCollapsed && placeOf(selection.anchorNode, selection.anchorOffset);
      const to = from && placeOf(selection.focusNode, selection.focusOffset);
      const rowOf = (node) => (nodes[node.index] === node ? resultsContainer.querySelector(`[data-node="${node.index}"]`) : null);
      return () => {
        for (const { node, left } of scrolled) {
          const row = rowOf(node);
          if (row) row.nextElementSibling.scrollLeft = left;
        }
        const start = to && findPlace(from);
        const end = to && findPlace(to);
        if (start && end) selection.setBaseAndExtent(...start, ...end);
      };
    }

    /** A place in a row, as the number of characters before it */
    function placeOf(node, offset) {
      const row = (node.closest ? node : node.parentElement).closest('.match-item, [data-node]');
      if (!row || !resultsContainer.contains(row)) return null;
      const range = document.createRange();
      range.setStart(row, 0);
      range.setEnd(node, offset);
      const { path, connection, line } = row.dataset;
      return { node: nodes[row.dataset.node], path, connection, line, length: range.toString().length };
    }

    function findPlace({ node, path, connection, line, length }) {
      const row = [...resultsContainer.querySelectorAll(node ? '[data-node]' : '.match-item')].find((el) => (node ? nodes[el.dataset.node] === node
        : el.dataset.path === path && el.dataset.connection === connection && el.dataset.line === line));
      if (!row) return null;
      const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) {
        if (length <= texts.currentNode.length) return [texts.currentNode, length];
        length -= texts.currentNode.length;
      }
      return null;
    }

    /** The file or folder at the top of the visible area, and where it is */
    function topRow() {
      const top = resultsHeader.getBoundingClientRect().bottom;
      const rows = [...resultsContainer.querySelectorAll('.file-header, .tree-file, .tree-folder-header')];
      const row = rows.filter((el) => el.getBoundingClientRect().top <= top).pop() || rows[0];
      return row && { node: nodes[row.dataset.node], top: row.getBoundingClientRect().top };
    }

    /** New rows came above the visible ones: show the same row at the same place again */
    function scrollBackTo(tab, { node, top }) {
      const rowOf = () => (nodes[node.index] === node ? resultsContainer.querySelector(`[data-node="${node.index}"]`) : null);
      if (!rowOf()) {
        resultsScroller.scrollTop = offsetOf(tab, node);
        drawVisibleParts();
      }
      const row = rowOf();
      if (!row) return;
      resultsScroller.scrollTop += row.getBoundingClientRect().top - top;
      drawVisibleParts();
    }

    /** About where a node is in the list */
    function offsetOf(tab, node) {
      const parentOf = (n) => {
        if (n.kind === 'server') return null;
        const parent = n.kind === 'folder' ? n.parent : tab.viewMode === 'tree' ? n.folder : n.server;
        return parent.server || parent; // The top folder of a server is not a row
      };
      let offset = 0;
      for (let n = node; n; n = parentOf(n)) {
        const parent = parentOf(n);
        const isRow = parent && !(parent.kind === 'server' && tab.servers.size === 1);
        if (isRow && !isOpen(tab, parent)) {
          offset = 0; // It is not on screen, but what it is in
          continue;
        }
        const siblings = parent ? childrenOf(tab, parent) : n.kind === 'server' ? [...tab.servers.values()] : [];
        for (const sibling of siblings.slice(0, siblings.indexOf(n))) offset += heightOf(tab, sibling) * partScale;
        if (isRow) offset += rowHeights[parent.kind];
      }
      return offset;
    }

    /** A server, folder or file, with what is in it when it is open */
    function nodeHtml(tab, node) {
      const open = isOpen(tab, node);
      if (nodes[node.index] !== node) node.index = nodes.push(node) - 1;
      const id = ` tabindex="0" data-node="${node.index}"`;
      const chevron = `<span class="chevron${open ? '' : ' collapsed'}">▼</span>`;
      const expanded = open ? ' expanded' : '';
      const body = open ? bodyHtml(tab, node) : '';

      if (node.kind === 'server') {
        return `<div class="server-group"><div class="server-header"${id}>${chevron}<span class="server-icon">🖥️</span>`
          + `<span class="server-name">${escapeHtml(node.name)}</span>`
          + `<span class="server-count">${node.count} result${node.count !== 1 ? 's' : ''} in ${node.files.length} file${node.files.length !== 1 ? 's' : ''}</span>`
          + `</div><div class="server-files${expanded}">${body}</div></div>`;
      }

      const indent = `style="--indent: ${node.indent};"`;
      if (node.kind === 'folder') {
        return `<div class="tree-node tree-folder"><div class="tree-folder-header" ${indent}${id}>${chevron}`
          + `<span class="tree-folder-icon">${open ? '📂' : '📁'}</span><span class="tree-folder-name">${escapeHtml(node.name)}</span>`
          + `<span class="tree-folder-count">(${node.count})</span></div><div class="tree-folder-children${expanded}">${body}</div></div>`;
      }

      const byName = opensFiles(tab);
      const opens = byName ? ' opens-file' : '';
      const target = `data-path="${escapeHtml(node.path)}" data-connection="${escapeHtml(node.connectionId)}"`;
      const attributes = target + id;
      const arrow = byName ? '' : chevron;
      const reveal = `<button class="reveal-btn" title="Reveal in File Tree" ${target}>📍</button>`;
      if (tab.viewMode === 'tree') {
        return `<div class="tree-node"><div class="tree-file${opens}" ${indent} ${attributes}>${arrow}<span class="tree-file-icon">📄</span>`
          + `<span class="tree-file-name">${escapeHtml(node.name)}</span><span class="tree-file-count">${node.count}</span>${reveal}</div>`
          + (byName ? '' : `<div class="tree-matches${expanded}" ${indent}>${body}</div>`) + '</div>';
      }
      const fileName = node.path.split('/').pop();
      const dirPath = node.path.substring(0, node.path.length - fileName.length - 1) || '/';
      return `<div class="file-group"><div class="file-header${opens}" ${attributes}>${arrow}<span class="file-icon">📄</span>`
        + `<span class="file-name">${escapeHtml(fileName)}</span><span class="file-path">${escapeHtml(dirPath)}</span>`
        + `<span class="file-count">${node.count}</span>${reveal}</div>`
        + (byName ? '' : `<div class="match-list${expanded}">${body}</div>`) + '</div>';
    }

    function matchRowsHtml(tab, file) {
      const name = tab.viewMode === 'tree' ? 'tree-match-item' : 'match-item';
      const target = `tabindex="0" data-path="${escapeHtml(file.path)}" data-connection="${escapeHtml(file.connectionId)}"`;
      return partsHtml(file.matches, () => rowHeights.match, (matches) => matches.map((match) => `<div class="${name}" ${target} data-line="${match.line || ''}">`
        + `<span class="match-line">${match.line || ''}</span>${matchText(match, rendered.highlight)}</div>`).join(''));
    }

    /** What is in a server, folder or file */
    function bodyHtml(tab, node) {
      if (node.kind === 'file') return matchRowsHtml(tab, node);
      const children = () => partsHtml(childrenOf(tab, node), (child) => heightOf(tab, child), (nodes) => nodes.map((child) => nodeHtml(tab, child)).join(''));
      if (node.kind === 'folder') return children();

      const note = (text) => '<div class="no-results" style="padding: 8px 16px;">' + escapeHtml(text) + '</div>';
      if (node.count === 0) return note(emptyText(tab, node.reasons, true));
      return (node.reasons.length > 0 ? note('Not completely searched: ' + node.reasons.join('; ')) : '') + children();
    }

    const compareNames = (a, b) => nameCollator.compare(a.name, b.name);
    const nameCollator = new Intl.Collator();

    function onResultClick(e) {
      const item = e.target.closest('.reveal-btn, .match-item, .tree-match-item, [data-node]');
      if (!item) return;
      // The end of selecting text with the mouse is a click as well
      const moved = e.detail > 0 && Math.abs(e.clientX - pressedAt.x) + Math.abs(e.clientY - pressedAt.y) > 3;
      if (moved && !document.getSelection().isCollapsed) return;
      if (item.dataset.node && !item.classList.contains('opens-file')) {
        toggleNode(item);
        return;
      }
      const result = { path: item.dataset.path, connectionId: item.dataset.connection };
      if (item.classList.contains('reveal-btn')) {
        info('search-webview', 'click-reveal', result);
        vscode.postMessage({ type: 'revealInTree', result });
        return;
      }
      const line = item.dataset.line ? parseInt(item.dataset.line) : undefined;
      info('search-webview', 'click-match', { ...result, line });
      vscode.postMessage({ type: 'openResult', result, line, ...getActiveTabState().searched });
    }

    /** Open or close a server, folder or file */
    function toggleNode(header) {
      const node = nodes[header.dataset.node];
      const tab = getActiveTabState();
      if (!tab.toggled.delete(node)) tab.toggled.add(node);
      const open = isOpen(tab, node);
      measure(tab, node);
      if (open && resultsContainer.offsetHeight + node.height > maxListHeight()) {
        renderResults();
        return;
      }
      const body = header.nextElementSibling;
      body.classList.toggle('expanded', open);
      body.innerHTML = open ? bodyHtml(tab, node) : '';
      drawVisibleParts();
      header.querySelector('.chevron').classList.toggle('collapsed', !open);
      if (node.kind === 'folder') header.querySelector('.tree-folder-icon').textContent = open ? '📂' : '📁';
    }

    // Tab bar for kept/pinned results
    function renderTabBar() {
      if (resultTabs.length === 0) {
        resultTabBar.style.display = 'none';
        return;
      }
      resultTabBar.style.display = 'flex';
      let html = '';
      // Kept tabs
      for (const tab of resultTabs) {
        const isActive = activeTabId === tab.id;
        const indicator = tab.searching ? ' \u27F3' : '';
        const query = tab.searched ? tab.searched.query : tab.query;
        const label = '"' + escapeHtml(query.substring(0, 20)) + (query.length > 20 ? '...' : '') + '" (' + tab.count + ')' + indicator;
        html += '<div role="button" tabindex="0" class="result-tab' + (isActive ? ' active' : '') + (tab.searching ? ' searching' : '') + '" data-tab-id="' + escapeHtml(tab.id) + '" title="Search: ' + escapeHtml(query) + '">';
        html += '<span class="tab-label">' + label + '</span>';
        html += '<button class="tab-close" data-tab-id="' + escapeHtml(tab.id) + '" title="Close">\u00D7</button>';
        html += '</div>';
      }
      // Current/live tab (always last)
      const isCurrentActive = !activeTabId;
      const currentIndicator = currentTab.searching ? ' \u27F3' : '';
      html += '<div role="button" tabindex="0" class="result-tab' + (isCurrentActive ? ' active' : '') + (currentTab.searching ? ' searching' : '') + '" data-tab-id="current">';
      html += '<span class="tab-label">Current' + currentIndicator + '</span>';
      html += '</div>';
      replaceContent(resultTabBar, html);
      if (shownTabId !== activeTabId) {
        // Not scrollIntoView: that also scrolls the results, which are in the same scrolled area
        const bar = resultTabBar.getBoundingClientRect();
        const active = resultTabBar.querySelector('.active').getBoundingClientRect();
        if (active.left < bar.left) resultTabBar.scrollLeft += active.left - bar.left;
        else if (active.right > bar.right) resultTabBar.scrollLeft += active.right - bar.right;
      }
      shownTabId = activeTabId;
    }
    let shownTabId = null;

    function onTabClick(e) {
      const tabEl = e.target.closest('.result-tab');
      if (!tabEl) return;
      const tabId = tabEl.dataset.tabId;
      if (e.target.classList.contains('tab-close')) {
        const closedTab = resultTabs.find(function(t) { return t.id === tabId; });
        if (closedTab) dropTab(closedTab);
        if (activeTabId !== tabId) {
          renderTabBar();
          return;
        }
        activeTabId = null;
      } else {
        // Tab selection — save outgoing, restore incoming
        saveCurrentInputState();
        activeTabId = tabId === 'current' ? null : tabId;
      }
      restoreTabState(getActiveTabState());
      renderResults();
      resultsScroller.scrollTop = getActiveTabState().scrollTop;
      drawVisibleParts();
    }

    // Escape text for use in HTML, also inside a quoted attribute
    function escapeHtml(text) {
      return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\r/g, '&#13;');
    }

    // What a word is made of for the search on the server: letters of every language, digits and _
    const WORD = '\\p{L}\\p{N}_';
    const WORD_START = `(?<![${WORD}])(?=[${WORD}])`;
    const WORD_END = `(?<=[${WORD}])(?![${WORD}])`;
    const ESCAPES = {
      '\\w': `[${WORD}]`, '\\W': `[^${WORD}]`, '\\<': WORD_START, '\\>': WORD_END, '\\b': `(?:${WORD_START}|${WORD_END})`, '\\-': '-',
    };
    const CLASSES = {
      alpha: '\\p{L}', alnum: '\\p{L}\\p{N}', digit: '0-9', xdigit: '0-9A-Fa-f', upper: '\\p{Lu}', lower: '\\p{Ll}',
      space: '\\s', blank: ' \\t', punct: '\\p{P}\\p{S}',
    };

    /**
     * Regular expression that finds what a search matched, null when nothing can be marked.
     * Has to agree with src/utils/searchMatch.ts, which finds the place where the editor opens.
     */
    function highlightRegex(searched) {
      if (!searched || !searched.query) return null;
      // Some characters need no backslash but may have one; JavaScript refuses that
      const plainEscape = (text) => (/^\\[^\w^$\\.*+?()[\]{}|/-]$/.test(text) ? text[1] : text);
      const token = /\\[^]|\[(\^?)(\]?(?:\[:[a-z]+:\]|\\[^]|[^\]\\])*)\]|\{\d+,?\d*\}|[{}\]]/g;
      let source = !searched.regex
        ? searched.query.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
        : searched.query.replace(token, (text, negated, inner) => {
          if (inner !== undefined) {
            return '[' + negated + inner.replace(/^\]/, '\\]').replace(/\[:([a-z]+):\]|\\[^]/g,
              (part, name) => (name ? CLASSES[name] || part : part === '\\w' ? WORD : plainEscape(part))) + ']';
          }
          if (text[0] === '\\') return ESCAPES[text] || plainEscape(text);
          return text.length > 1 ? text : '\\' + text;
        });
      // Whole word: only an end that is a word character itself needs a boundary, "foo(" is found in "foo(a)"
      const edge = `(?:(?<![${WORD}])|(?![${WORD}]))`;
      if (searched.wholeWord) source = `${edge}(?:${source})${edge}`;
      try {
        return new RegExp(source, searched.caseSensitive ? 'gu' : 'giu');
      } catch {
        return null;
      }
    }

    /**
     * Whether an expression is done with a line in time. (\w+ ?)*; can need for ever where it does not match,
     * and nothing can stop it in a page. So it first gets the start of the line, then more and more of it:
     * the time it needs grows fast, but is still short when it is too long for the whole line.
     */
    function isFast(regex, text) {
      for (let length = 8; length < text.length; length = Math.max(length + 2, Math.floor(length * 1.2))) {
        const isSlow = () => {
          const started = performance.now();
          text.slice(0, length).replace(regex, '');
          return performance.now() - started > 8;
        };
        if (isSlow() && isSlow()) return false; // Once can also be a busy computer
      }
      return true;
    }

    /**
     * The line of a row with what the search matched marked. A hit far to the right is brought
     * into view, and of a very long line only a part is shown: many of them would stop the page.
     */
    function matchText(match, regex) {
      const text = match.match || '';
      const longest = 2000;
      if (regex && rendered.regex && !isFast(regex, text)) regex = rendered.highlight = null;
      let start = 0;
      let end = Math.min(text.length, longest);
      let html = '';
      let done = 0;
      for (const m of regex ? text.matchAll(regex) : []) {
        if (!m[0]) continue;
        if (!html && text.slice(0, m.index).trimStart().length > 40) {
          start = done = notInsideCharacter(text, m.index - 30);
          end = Math.min(text.length, start + longest);
        }
        if (m.index >= end) break;
        const hitEnd = Math.min(end, m.index + m[0].length);
        html += escapeHtml(text.slice(done, m.index)) + '<span class="match-highlight">' + escapeHtml(text.slice(m.index, hitEnd)) + '</span>';
        done = hitEnd;
      }
      html += escapeHtml(text.slice(done, notInsideCharacter(text, end)));
      const title = start > 0 || end < text.length ? ` title="${escapeHtml(text.slice(0, 10000))}"` : '';
      return `<span class="match-text"${title}>${start > 0 || match.cutStart ? '\u2026' : ''}${html}${end < text.length || match.cutEnd ? '\u2026' : ''}</span>`;
    }

    /** Characters like emoji have two halves; a line is not cut between them */
    function notInsideCharacter(text, index) {
      return /[\udc00-\udfff]/.test(text.charAt(index)) ? index + 1 : index;
    }

    // Handle messages from extension
    window.addEventListener('message', (event) => {
      const message = event.data;

      switch (message.type) {
        case 'state':
          scopes = message.scopes || [];
          serverList = message.serverList || [];
          if (message.globalMaxSearchProcesses !== undefined) {
            globalMaxSearchProcesses = message.globalMaxSearchProcesses;
          }
          // The toggles belong to the page; only a page that just opened takes them over
          if (!stateReceived && message.findFilesMode !== undefined) {
            findFilesMode = message.findFilesMode;
            currentTab.findFilesMode = findFilesMode;
          }
          if (!stateReceived && message.wholeWord !== undefined) {
            wholeWord = message.wholeWord;
            currentTab.wholeWord = wholeWord;
          }
          updateToggles();
          stateReceived = true;
          if (message.sortOrder) {
            sortOrder = message.sortOrder;
            sortToggleBtn.innerHTML = sortOrder === 'checked' ? '\u2191checked' : '\u2191name';
            sortToggleBtn.title = sortOrder === 'checked'
              ? 'Sort: ticked servers first, then by name'
              : 'Sort: alphabetical by name';
          }
          whenReleased(renderServers);
          if (!message.isSearching && currentTab.searching) {
            currentTab.searching = false;
            renderProgress(false);
          }
          updateSearchButtons();
          if (hint && canSearch()) {
            hint = '';
            renderNotices();
            if (!getActiveTabState().searched) renderResults();
          }
          break;

        case 'searching':
          getActiveTabState().scrollTop = resultsScroller.scrollTop;
          // What was typed and set belongs to the new search, also when a kept tab is on screen
          Object.assign(currentTab, inputState(), {
            query: message.query || '',
            searchId: message.searchId || null,
            searching: true,
            outcome: null,
            ...noResults(message.scopeServers || []),
            hitLimit: false,
            completedCount: 0,
            totalCount: 0,
            filesRead: undefined,
            notices: [],
            notSearched: [],
            searched: { query: message.query || '', ...searchOptions() },
            searchExpandState: 2,
            toggled: new Set(),
            viewMode: getActiveTabState().viewMode,
          });
          activeTabId = null;
          hint = '';
          lastRenderMs = 0;
          renderNotices();
          renderResults();
          updateSearchButtons();
          break;

        case 'searchNotice': {
          const noticeTab = findTabBySearchId(message.searchId);
          if (noticeTab) {
            noticeTab.notices = message.notices || [];
            if (message.notSearched) {
              noticeTab.notSearched = message.notSearched;
              rendered.count = -1; // Not up to date any more
              renderProgress(!noticeTab.searching);
            }
          }
          renderNotices();
          break;
        }

        case 'searchBatch': {
          const tab = tabOf(message);
          if (!tab) break;
          addResults(tab, message.results || []);
          tab.hitLimit = message.hitLimit || tab.hitLimit;
          // Track the live limit so the "Limit N reached" warning shows the
          // actual configured cap, not the createTabState() default of 2000.
          if (typeof message.limit === 'number' && message.limit > 0) tab.limit = message.limit;
          tab.completedCount = message.completedCount;
          tab.totalCount = message.totalCount;
          if (message.filesRead !== undefined) tab.filesRead = message.filesRead;
          if (message.done) {
            tab.searching = false;
            tab.outcome = tab.outcome || 'done';
          }
          renderProgress(message.done);
          updateSearchButtons();
          break;
        }

        case 'results': {
          // The answer when there was nothing to search: no search was started
          if (!message.searchId && !message.query) {
            hint = 'Select a server to search';
            renderNotices();
            if (!getActiveTabState().searched) renderResults();
            break;
          }
          const tab = tabOf(message);
          if (!tab) break;
          Object.assign(tab, noResults(message.scopeServers || []), {
            hitLimit: message.hitLimit || false,
            limit: message.limit || 2000,
            searching: false,
            outcome: 'done',
          });
          addResults(tab, message.results || []);
          renderProgress(true);
          updateSearchButtons();
          break;
        }

        case 'searchCancelled':
          // Without a searchId all searches were cancelled
          for (const tab of resultTabs.concat(currentTab)) {
            if (!tab.searchId || tab.outcome || (message.searchId !== undefined && tab.searchId !== message.searchId)) continue;
            tab.searching = false;
            tab.outcome = 'cancelled';
          }
          renderNotices();
          updateSearchButtons();
          renderProgress(true);
          break;

        case 'error': {
          const errorTab = message.searchId ? findTabBySearchId(message.searchId) : getActiveTabState();
          if (!errorTab) break;
          Object.assign(errorTab, { searching: false, outcome: 'error', error: message.message });
          renderNotices();
          updateSearchButtons();
          renderProgress(true);
          break;
        }

        case 'focusInput':
          searchInput.focus();
          searchInput.select();
          break;
      }
    });

    // Initialize
    init();
