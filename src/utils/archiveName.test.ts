import { archiveOf } from './archiveName';

it.each([
  ['a.tar', 'tar', 'a'], ['site-1.2.tar.gz', 'tar.gz', 'site-1.2'], ['a.TGZ', 'tar.gz', 'a'], ['a.tar.bz2', 'tar.bz2', 'a'],
  ['a.tar.xz', 'tar.xz', 'a'], ['a b.zip', 'zip', 'a b'], ['log.1.gz', 'gz', 'log.1'],
  ['.tar.gz', 'tar.gz', 'archive'], ['..zip', 'zip', 'archive'], ['...gz', 'gz', 'archive'],
])('%s is %s, extracted to "%s"', (name, kind, base) => {
  expect(archiveOf(name)).toEqual({ kind, base });
});

it.each(['a.txt', 'a.bz2', 'zip', 'a.gz.bak', 'a.zip\n'])('%j is no archive', (name) => {
  expect(archiveOf(name)).toBeUndefined();
});
