import type { SSHConnection } from '../connection/SSHConnection';
import { withDestinationNames } from './destinationNames';

const server = (isWindowsServer: boolean): SSHConnection => ({
  id: isWindowsServer ? 'w' : 'u', host: { name: 'x' }, isWindowsServer, listFiles: async () => [{ name: 'Report.txt' }],
}) as unknown as SSHConnection;

describe('withDestinationNames', () => {
  it.each([[true, true], [false, false]])('on a Windows server (%s), names that differ by case are the same: %s', async (windows, same) => {
    await withDestinationNames(server(windows), '/C:/x', async (names) => {
      expect(names.has('Report.txt')).toBe(true);
      expect(names.has('REPORT.TXT')).toBe(same);
      names.add('New');
      expect(names.has('new')).toBe(same);
    });
  });

  it.each([[true, true], [false, false]])('on a Windows server (%s), folders that differ by case share their names: %s', async (windows, shared) => {
    const connection = server(windows);
    await withDestinationNames(connection, '/C:/x', async (first) => {
      first.add('on its way');
      await withDestinationNames(connection, '/C:/X/', async (second) => {
        expect(second.has('on its way')).toBe(shared);
      });
    });
  });
});
