import { activeForwardId, directionOf, forwardLabel, ForwardRule, listenPort, ruleKey } from './portForwardRules';

const local: ForwardRule = { localPort: 3000, remoteHost: 'localhost', remotePort: 80 };
const remote = { direction: 'remote' as const, localPort: 3000, remoteHost: 'localhost', remotePort: 80 };
const socks = { direction: 'dynamic' as const, localPort: 3000, remoteHost: '', remotePort: 0 };

describe('port forward rules', () => {
  it('reads a rule without a direction as local', () => {
    expect(directionOf(local)).toBe('local');
    expect(ruleKey(local)).toBe(ruleKey({ ...local, direction: 'local' }));
  });

  it('tells the three kinds apart even with the same ports', () => {
    expect(new Set([local, remote, socks].map(ruleKey)).size).toBe(3);
    expect(new Set([local, remote, socks].map((r) => activeForwardId('h:22:u', r))).size).toBe(3);
  });

  it('keeps the id of a local forward as it was', () => {
    expect(activeForwardId('h:22:u', local)).toBe('3000:h:22:u');
  });

  it('knows which port is listened on', () => {
    expect([local, remote, socks].map(listenPort)).toEqual([3000, 80, 3000]);
  });

  it('writes each kind from the listening end to the target', () => {
    expect(forwardLabel(local, 'web')).toBe('localhost:3000 → web:80');
    expect(forwardLabel(remote, 'web')).toBe('web:80 → localhost:3000');
    expect(forwardLabel({ ...remote, remoteHost: '::1' }, 'web')).toBe('web:80 → [::1]:3000');
    expect(forwardLabel(socks, 'web')).toBe('localhost:3000 → SOCKS proxy through web');
  });
});
