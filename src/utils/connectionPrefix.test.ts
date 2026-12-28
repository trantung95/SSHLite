import * as path from 'path';
import { buildAuxTempFileName, buildLocalTempPath, getConnectionPrefix, registerTabLabel, setTabPrefixMode } from './connectionPrefix';

describe('buildLocalTempPath', () => {
  const tempDir = path.join('/tmp', 'ssh-lite');

  // The default mode is 'userAndHost'. Other tests switch it, so always restore
  // the default afterwards to keep this module-level state from leaking.
  afterEach(() => {
    setTabPrefixMode('userAndHost');
  });

  it('gives different paths to same-named files in different folders (issue #6)', () => {
    // Regression for the temp-file collision: two index.php files on the same
    // server but in different folders must not share one local temp file.
    const a = buildLocalTempPath(tempDir, 'conn-1', '/var/www/domainA/index.php');
    const b = buildLocalTempPath(tempDir, 'conn-1', '/var/www/domainB/index.php');

    expect(a.filePath).not.toBe(b.filePath);
    expect(a.dir).not.toBe(b.dir);
  });

  it('is deterministic for the same input', () => {
    const a = buildLocalTempPath(tempDir, 'conn-1', '/var/www/a/index.php');
    const b = buildLocalTempPath(tempDir, 'conn-1', '/var/www/a/index.php');

    expect(a.filePath).toBe(b.filePath);
  });

  it('separates different connections', () => {
    const a = buildLocalTempPath(tempDir, 'conn-1', '/x/index.php');
    const b = buildLocalTempPath(tempDir, 'conn-2', '/x/index.php');

    expect(a.filePath).not.toBe(b.filePath);
  });

  it('keeps the original basename, prefixed, as the filename', () => {
    const { filePath } = buildLocalTempPath(tempDir, '10.0.0.1:22:admin', '/var/www/site/index.php');

    expect(path.basename(filePath)).toBe('[admin@10.0.0.1] index.php');
  });

  it('honors a registered tab label in the filename prefix', () => {
    registerTabLabel('myhost:22:deploy', 'PRD');
    const { filePath } = buildLocalTempPath(tempDir, 'myhost:22:deploy', '/app/index.php');

    expect(path.basename(filePath)).toBe('[PRD] index.php');
    expect(getConnectionPrefix('myhost:22:deploy')).toBe('PRD');
  });

  it('embeds the remote folder name plus a hash in the subdirectory for readable tabs', () => {
    const { dir } = buildLocalTempPath(tempDir, 'conn-1', '/var/www/domainA/index.php');

    expect(path.basename(dir)).toMatch(/^domainA_[0-9a-f]{8}$/);
  });

  it('handles files at the filesystem root', () => {
    const { dir, filePath } = buildLocalTempPath(tempDir, 'conn-1', '/index.php');

    expect(path.basename(dir)).toMatch(/^root_[0-9a-f]{8}$/);
    expect(path.basename(filePath)).toContain('index.php');
  });

  it('sanitizes spaces and unsafe characters in folder names', () => {
    const { dir } = buildLocalTempPath(tempDir, 'conn-1', '/weird name/file.txt');

    expect(path.basename(dir)).toMatch(/^weird_name_[0-9a-f]{8}$/);
  });
});

describe('labels that a file system cannot store (R7)', () => {
  it.each([
    ['PRD/web', 'PRD_web'],
    ['a\\b', 'a_b'],
    ['C:x*?"<>|', 'C_x______'],
    ['tab\there', 'tab_here'],
    ['..', '..'],
    ['end. ', 'end. '],
  ])('keeps the file of label %j in its own folder', (label, stored) => {
    registerTabLabel('r7:22:u', label);
    const { dir, filePath } = buildLocalTempPath('/tmp', 'r7:22:u', '/etc/hosts');
    expect(path.dirname(filePath)).toBe(dir);
    expect(path.basename(filePath)).toBe(`[${stored}] hosts`);
    expect(getConnectionPrefix('r7:22:u')).toBe(label);
  });

  it('handles an IPv6 host (C3)', () => {
    expect(getConnectionPrefix('::1:2201:joe')).toBe('joe@::1');
    expect(path.basename(buildLocalTempPath('/tmp', '::1:2201:joe', '/etc/hosts').filePath)).toBe('[joe@__1] hosts');
  });

  it('forgets a label that is cleared (C19)', () => {
    registerTabLabel('c19:22:u', 'PRD');
    registerTabLabel('c19:22:u', undefined);
    expect(getConnectionPrefix('c19:22:u')).toBe('u@c19');
  });
});

describe('editor tab prefix modes (issue #8)', () => {
  const tempDir = path.join('/tmp', 'ssh-lite');

  afterEach(() => {
    setTabPrefixMode('userAndHost');
  });

  it("'userAndHost' (default) keeps the [user@host] prefix", () => {
    setTabPrefixMode('userAndHost');
    const { filePath } = buildLocalTempPath(tempDir, '10.0.0.1:22:admin', '/var/www/index.php');

    expect(path.basename(filePath)).toBe('[admin@10.0.0.1] index.php');
  });

  it("'none' drops the prefix entirely, leaving only the filename", () => {
    setTabPrefixMode('none');
    const { filePath } = buildLocalTempPath(tempDir, '10.0.0.1:22:admin', '/var/www/index.php');

    expect(path.basename(filePath)).toBe('index.php');
  });

  it("'none' drops the prefix even when a tab label is registered", () => {
    registerTabLabel('label-none-host:22:deploy', 'PRD');
    setTabPrefixMode('none');
    const { filePath } = buildLocalTempPath(tempDir, 'label-none-host:22:deploy', '/app/index.php');

    expect(path.basename(filePath)).toBe('index.php');
  });

  it("'label' shows only a registered tab label", () => {
    registerTabLabel('label-host:22:deploy', 'STG');
    setTabPrefixMode('label');
    const { filePath } = buildLocalTempPath(tempDir, 'label-host:22:deploy', '/app/index.php');

    expect(path.basename(filePath)).toBe('[STG] index.php');
  });

  it("'label' drops the verbose user@host when no label is set", () => {
    setTabPrefixMode('label');
    const { filePath } = buildLocalTempPath(tempDir, '10.0.0.2:22:admin', '/var/www/index.php');

    expect(path.basename(filePath)).toBe('index.php');
  });

  it('keeps temp paths collision-free across folders regardless of prefix mode (issue #6 invariant)', () => {
    setTabPrefixMode('none');
    const a = buildLocalTempPath(tempDir, 'conn-1', '/var/www/domainA/index.php');
    const b = buildLocalTempPath(tempDir, 'conn-1', '/var/www/domainB/index.php');

    expect(a.filePath).not.toBe(b.filePath);
    expect(a.dir).not.toBe(b.dir);
  });
});

describe('buildAuxTempFileName (view / diff / preview / backup-compare)', () => {
  it('gives different names to same-basename files in different folders (issue #6)', () => {
    const a = buildAuxTempFileName('view', 'conn-1', '/var/www/domainA/index.php');
    const b = buildAuxTempFileName('view', 'conn-1', '/var/www/domainB/index.php');

    expect(a).not.toBe(b);
  });

  it('gives different names to the same path on different servers', () => {
    const a = buildAuxTempFileName('view', 'serverA:22:u', '/var/www/index.php');
    const b = buildAuxTempFileName('view', 'serverB:22:u', '/var/www/index.php');

    expect(a).not.toBe(b);
  });

  it('separates different kinds (e.g. diff-old vs diff-new) for the same file', () => {
    const oldF = buildAuxTempFileName('diff-old', 'conn-1', '/a/x.php');
    const newF = buildAuxTempFileName('diff-new', 'conn-1', '/a/x.php');

    expect(oldF).not.toBe(newF);
  });

  it('is deterministic and keeps a readable basename suffix', () => {
    const a = buildAuxTempFileName('view', 'conn-1', '/a/index.php');
    const b = buildAuxTempFileName('view', 'conn-1', '/a/index.php');

    expect(a).toBe(b);
    expect(a).toMatch(/^view-[0-9a-f]{8}-index\.php$/);
  });
});
