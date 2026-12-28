import { outputAfterMarker, quoteForAnyShell, runWithPrivateFile, shCommandWithMarker } from './remoteShell';

function conn(over: Record<string, unknown> = {}) {
  return {
    host: { name: 'box', username: 'u' },
    exec: jest.fn().mockResolvedValue('welcome\nSSHLITE_TEMP:/tmp/sshlite-x-abc123\n'),
    execWithExitCode: jest.fn().mockResolvedValue({ stdout: 'out', stderr: '', code: 0 }),
    writeFile: jest.fn().mockResolvedValue(undefined),
    ...over,
  } as any;
}

describe('remoteShell', () => {
  it('quotes a quote and a backslash outside the quoted part (fish)', () => {
    expect(quoteForAnyShell("a'b\\c")).toBe("'a'\\''b'\\\\'c'");
  });

  it('cuts off what a noisy ~/.bashrc prints', () => {
    expect(shCommandWithMarker('env')).toBe("sh -c 'echo SSHLITE_OUTPUT_START; env'");
    expect(outputAfterMarker('Welcome!\nSSHLITE_OUTPUT_START\nA=1\n')).toBe('A=1\n');
    expect(outputAfterMarker('Welcome!\n')).toBeUndefined();
  });

  it('uploads to a private file, runs the script and removes the folder in the same command', async () => {
    const c = conn();
    const res = await runWithPrivateFile(c, 'sshlite-x-', 'f.txt', Buffer.from('data'), (f) => `cat ${f}`);
    expect(c.exec.mock.calls[0][0]).toContain('umask 077');
    expect(c.writeFile).toHaveBeenCalledWith('/tmp/sshlite-x-abc123/f.txt', Buffer.from('data'));
    expect(c.execWithExitCode).toHaveBeenCalledWith("sh -c '(cat /tmp/sshlite-x-abc123/f.txt); c=$?; rm -rf /tmp/sshlite-x-abc123; exit $c'");
    expect(res.stdout).toBe('out');
  });

  it('removes the folder when the upload fails', async () => {
    const c = conn({ writeFile: jest.fn().mockRejectedValue(new Error('disk full')) });
    await expect(runWithPrivateFile(c, 'sshlite-x-', 'f', Buffer.from(''), (f) => f)).rejects.toThrow('disk full');
    expect(c.exec).toHaveBeenLastCalledWith('rm -rf /tmp/sshlite-x-abc123');
  });

  it('explains a login script that breaks the file transfer', async () => {
    const c = conn({ writeFile: jest.fn().mockRejectedValue(new Error('Failed to create SFTP session: Packet length 1466264675 exceeds max length of 262144')) });
    await expect(runWithPrivateFile(c, 'sshlite-x-', 'f', Buffer.from(''), (f) => f)).rejects.toThrow(/login script of u@box prints text.*\.bashrc/);
    expect(c.execWithExitCode).not.toHaveBeenCalled();
    expect(c.exec).toHaveBeenLastCalledWith('rm -rf /tmp/sshlite-x-abc123');
  });

  it('stops when the server gives no temporary folder', async () => {
    const c = conn({ exec: jest.fn().mockResolvedValue('') });
    await expect(runWithPrivateFile(c, 'sshlite-x-', 'f', Buffer.from(''), (f) => f)).rejects.toThrow('/tmp on box');
    expect(c.writeFile).not.toHaveBeenCalled();
  });
});
