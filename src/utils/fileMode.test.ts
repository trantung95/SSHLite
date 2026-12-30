import { chmodInside, modeFromText, modeInside, modeText, octalText } from './fileMode';

it.each([
  [0o644, 'rw-r--r--', '644'], [0o4755, 'rwsr-xr-x', '4755'], [0o1777, 'rwxrwxrwt', '1777'],
  [0o2070, '---rws---', '2070'], [0o6644, 'rwSr-Sr--', '6644'], [0o1000, '--------T', '1000'], [0, '---------', '000'],
])('%s is %s', (mode, text, octal) => {
  expect(modeText(mode)).toBe(text);
  expect(modeFromText(text)).toBe(mode);
  expect(octalText(mode)).toBe(octal);
});

it('does not guess at other text', () => {
  expect(modeFromText('')).toBeUndefined();
  expect(modeFromText('rwxrwxrw')).toBeUndefined();
  expect(modeFromText('tw-r--r--')).toBeUndefined();
});

describe('everything in a folder', () => {
  const to755 = { from: 0o700, to: 0o755 };

  it('files do not become executable', () => {
    expect(modeInside(0o600, to755, false)).toBe(0o644);
    expect(modeInside(0o700, to755, false)).toBe(0o755);
    expect(modeInside(0o700, to755, true)).toBe(0o755);
  });

  it('set user, set group and sticky of files stay; those of folders change only where the user changed them', () => {
    expect(modeInside(0o4711, to755, false)).toBe(0o4755);
    expect(modeInside(0o3700, to755, true)).toBe(0o3755);
    expect(modeInside(0o700, { from: 0o755, to: 0o2755 }, true)).toBe(0o2755);
    expect(modeInside(0o600, { from: 0o755, to: 0o2755 }, false)).toBe(0o644);
    expect(modeInside(0o3700, { from: 0o2755, to: 0o755 }, true)).toBe(0o1755);
  });

  it('chmod gets the same as text', () => {
    expect(chmodInside(to755, false)).toBe('u+rwX,g+rX,o+rX,g-w,o-w');
    expect(chmodInside(to755, true)).toBe('u+rwx,g+rx,o+rx,g-w,o-w');
    expect(chmodInside({ from: 0o755, to: 0o3750 }, true)).toBe('u+rwx,g+rx,g-w,o-rwx,g+s,a+t');
    expect(chmodInside({ from: 0o4755, to: 0 }, true)).toBe('u-rwx,g-rwx,o-rwx,u-s');
  });
});
