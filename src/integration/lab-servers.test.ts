import * as vscode from 'vscode';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

describe('the container lab', () => {
  beforeAll(() => {
    useMemoryState();
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  });

  it.each(DISTRIBUTIONS)('logs in to %s and reads a file', async (name) => {
    const connection = await connectLab(LAB[name]);
    try {
      expect((await connection.exec('cat whoami.txt')).trim()).toMatch(/^[a-z-]+$/);
    } finally {
      await connection.disconnect();
    }
  });
});
