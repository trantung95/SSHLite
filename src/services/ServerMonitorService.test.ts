jest.mock('./TerminalService', () => ({ TerminalService: { getInstance: () => ({ createTerminal: async () => terminal }) } }));

import { execFileSync } from 'child_process';
import * as vscode from 'vscode';
import { createMockConnection } from '../__mocks__/testHelpers';
import { ServerMonitorService } from './ServerMonitorService';

var terminal = { sendText: jest.fn() };

const open = async (change = {}): Promise<string> => {
  jest.useFakeTimers();
  terminal.sendText.mockClear();
  await ServerMonitorService.getInstance().watchLiveTerminal({ ...createMockConnection(), ...change } as any);
  jest.runAllTimers();
  jest.useRealTimers();
  expect(terminal.sendText).toHaveBeenCalledTimes(1);
  return terminal.sendText.mock.calls[0][0];
};

describe('live monitor in a terminal', () => {
  it('types one line that sh runs in any login shell: htop, then top, then a script', async () => {
    const line = await open();
    expect(line).toMatch(/^sh -c '/);
    expect(line).not.toContain('\n');
    expect(line.indexOf('then htop')).toBeLessThan(line.indexOf('then top'));
    expect(line.indexOf('then top')).toBeLessThan(line.indexOf('while true'));
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('types a PowerShell command on a Windows server', async () => {
    const line = await open({ isWindowsServer: true });
    expect(line).toMatch(/^powershell/i);
    expect(line).not.toContain('\n');
  });

  const sh = (() => { try { execFileSync('sh', ['-c', 'true']); return it; } catch { return it.skip; } })();
  sh('is a script that sh can read', async () => {
    const line = await open();
    expect(() => execFileSync('sh', ['-n', '-c', line], { stdio: 'pipe' })).not.toThrow();
  });
});
