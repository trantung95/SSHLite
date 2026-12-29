import { parseList } from 'basic-ftp/dist/parseList';
import { getFtpMode, listFtpModes, setFtpMode } from './ftpModes';

let listing: string;
let client: any;
beforeEach(() => {
  client = { parseList, list: async () => client.parseList(listing), send: jest.fn(async () => ({ code: 200 })) };
});

it('reads set user, set group and sticky, which the FTP library leaves out', async () => {
  listing = [
    'total 5', 'drwxrwxrwt 2 0 0 4096 Dec 29 06:04 d', '-rwsr-Sr-- 1 0 0 0 Dec 29 06:04 a b',
    'lrwxrwxrwx 1 0 0 3 Dec 29 06:04 l -> a b',
  ].join('\r\n');
  expect(await listFtpModes(client, '/')).toEqual([
    { name: 'd', kind: 'folder', mode: 0o1777 }, { name: 'a b', kind: 'file', mode: 0o6744 }, { name: 'l', kind: 'link', mode: 0o777 },
  ]);
  expect(client.parseList).toBe(parseList);
  await expect(getFtpMode(client, '/l')).rejects.toThrow('It is a link');
  await expect(getFtpMode(client, '/gone')).rejects.toThrow('No such file or folder');
});

it('MLSD and Windows listings', async () => {
  listing = 'type=file;size=1;modify=20250101000000;UNIX.mode=02750; a\r\n';
  expect(await listFtpModes(client, '/')).toEqual([{ name: 'a', kind: 'file', mode: 0o2750 }]);
  listing = '12-29-26  06:04AM  12 a.txt\r\n';
  await expect(getFtpMode(client, '/a.txt')).rejects.toThrow('This FTP server does not show permissions');
});

it('says when the server has no SITE CHMOD, and keeps other errors', async () => {
  await setFtpMode(client, '/a b', 0o4755);
  expect(client.send).toHaveBeenCalledWith('SITE CHMOD 4755 /a b');
  client.send.mockRejectedValueOnce(Object.assign(new Error('500 Unknown'), { code: 500 }));
  await expect(setFtpMode(client, '/a', 0o755)).rejects.toThrow('This FTP server cannot change permissions');
  client.send.mockRejectedValueOnce(Object.assign(new Error('550 SITE CHMOD command failed.'), { code: 550 }));
  await expect(setFtpMode(client, '/a', 0o755)).rejects.toThrow('550 SITE CHMOD command failed.');
});
