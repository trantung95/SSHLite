import { buildHostId, parseHostId, isEndpointHost, defaultPort, buildServerKey, describeIdRoute, describeHostId, describeRoute, routeFields } from './hostId';

describe('hostId', () => {
  describe('buildHostId', () => {
    it('builds an account id', () => {
      expect(buildHostId({ host: 'h.com', port: 22, username: 'alice' })).toBe('h.com:22:alice');
    });
    it('builds an endpoint id with empty username, never the literal "undefined"', () => {
      expect(buildHostId({ host: 'h.com', port: 22 })).toBe('h.com:22:');
      expect(buildHostId({ host: 'h.com', port: 22, username: undefined })).toBe('h.com:22:');
      expect(buildHostId({ host: 'h.com', port: 22 })).not.toContain('undefined');
    });
    it('defaults port by protocol when absent', () => {
      expect(buildHostId({ host: 'h', username: 'a' })).toBe('h:22:a');
      expect(buildHostId({ host: 'h', username: 'a', connectionType: 'ftp' })).toBe('h:21:a');
    });
  });

  describe('parseHostId (right-anchored, IPv6-safe)', () => {
    it('parses an account id', () => {
      expect(parseHostId('h.com:22:alice')).toEqual({ host: 'h.com', port: 22, username: 'alice' });
    });
    it('parses an endpoint id (empty username)', () => {
      expect(parseHostId('h.com:22:')).toEqual({ host: 'h.com', port: 22, username: '' });
    });
    it('parses IPv6 hosts that contain colons', () => {
      expect(parseHostId('::1:22:alice')).toEqual({ host: '::1', port: 22, username: 'alice' });
      expect(parseHostId('::1:22:')).toEqual({ host: '::1', port: 22, username: '' });
      expect(parseHostId('2001:db8::1:2222:bob')).toEqual({ host: '2001:db8::1', port: 2222, username: 'bob' });
    });
  });

  describe('round-trip', () => {
    it.each(['h:22:alice', 'h:22:', '::1:22:alice', '::1:22:', '2001:db8::1:2222:bob'])(
      'build(parse(%s)) === %s',
      (id) => {
        expect(buildHostId(parseHostId(id))).toBe(id);
      }
    );
  });

  describe('isEndpointHost', () => {
    it('is true only for the explicit flag', () => {
      expect(isEndpointHost({ isEndpoint: true })).toBe(true);
      expect(isEndpointHost({ username: 'alice' })).toBe(false);
      expect(isEndpointHost({ username: '' })).toBe(false); // malformed, not an endpoint
    });
  });

  describe('defaultPort', () => {
    it('22 for ssh/undefined, 21 for ftp', () => {
      expect(defaultPort()).toBe(22);
      expect(defaultPort('ssh')).toBe(22);
      expect(defaultPort('ftp')).toBe(21);
    });
  });
});

describe('hosts behind a jump host or a proxy', () => {
  const direct = { host: '10.0.0.5', port: 22, username: 'root' };

  it('the route can be read from the id', () => {
    for (const route of [{}, { proxyJump: 'me@b:23, c' }, { proxyUrl: 'http://p:1' }, { proxyCommand: 'nc %h %p' }]) {
      expect(describeIdRoute(buildHostId({ ...direct, host: '::1', ...route }))).toBe(describeRoute(route));
    }
  });

  it('keeps the id of a direct host exactly as it always was', () => {
    expect(buildHostId(direct)).toBe('10.0.0.5:22:root');
    expect(buildHostId({ ...direct, proxyJump: '', proxyUrl: undefined, proxyCommand: ' ' })).toBe('10.0.0.5:22:root');
    expect(buildHostId({ ...direct, proxyJump: 'none', proxyCommand: 'NONE' })).toBe('10.0.0.5:22:root');
    expect(buildServerKey(direct)).toBe('10.0.0.5:22');
  });

  it('gives the same private address behind different jump hosts different ids and server keys', () => {
    const routes = [
      direct,
      { ...direct, proxyJump: 'bastion-a' },
      { ...direct, proxyJump: 'bastion-b' },
      { ...direct, proxyJump: 'bastion-a,bastion-b' },
      { ...direct, proxyUrl: 'socks5://bastion-a:1080' },
      { ...direct, proxyCommand: 'nc bastion-a 22' },
      { ...direct, proxyCommand: 'nc bastion-b 22' },
    ];
    expect(new Set(routes.map(buildHostId)).size).toBe(routes.length);
    expect(new Set(routes.map(buildServerKey)).size).toBe(routes.length);
  });

  it('parses the address back, whatever the jump host contains', () => {
    for (const proxyJump of ['me@bastion:2222', '[::1]:22,second', 'a/b:c%2F', 'jürgen@host']) {
      const id = buildHostId({ host: 'fe80::1', port: 2200, username: 'al', proxyJump });
      expect(parseHostId(id)).toEqual({ host: 'fe80::1', port: 2200, username: 'al' });
    }
  });

  it('writes the same jump list the same way, so that spaces do not make a new server', () => {
    expect(buildHostId({ ...direct, proxyJump: ' a , b ' })).toBe(buildHostId({ ...direct, proxyJump: 'a,b' }));
  });

  it('does not put a proxy command into the id: it can hold a secret', () => {
    expect(buildHostId({ ...direct, proxyCommand: 'nc --proxy-auth me:hunter2 p 22' })).not.toContain('hunter2');
  });

  it('ignores a route on an FTP host', () => {
    expect(buildHostId({ ...direct, port: 21, connectionType: 'ftp', proxyJump: 'b' })).toBe('10.0.0.5:21:root');
  });

  it('keeps only the route fields that are set, one kind of route at a time', () => {
    expect(routeFields({ proxyJump: 'b', proxyUrl: 'socks5://p:1', proxyCommand: 'nc' })).toEqual({ proxyJump: 'b' });
    expect(routeFields({ proxyUrl: 'socks5://p:1' })).toEqual({ proxyUrl: 'socks5://p:1' });
    expect(routeFields({ proxyJump: 'none' })).toEqual({});
  });

  it('describes the route for the user', () => {
    expect(describeRoute({ proxyJump: 'a,b' })).toBe('via a, b');
    expect(describeRoute({ proxyUrl: 'socks5://me@p:1080' })).toBe('via socks5://me@p:1080');
    expect(describeRoute({ proxyCommand: 'nc x' })).toBe('via a proxy command');
    expect(describeRoute({})).toBe('');
  });

  it('describes an id for the user, without the encoding', () => {
    expect(describeHostId(buildHostId(direct))).toBe('root@10.0.0.5:22');
    expect(describeHostId(buildHostId({ ...direct, proxyJump: 'me@a:2200,b' }))).toBe('root@10.0.0.5:22 via me@a:2200, b');
    expect(describeHostId(buildHostId({ host: 'fe80::1', port: 22, username: 'al' }))).toBe('al@[fe80::1]:22');
    expect(describeHostId('10.0.0.5:22:')).toBe('10.0.0.5:22');
    expect(describeHostId('old')).toBe('old');
  });
});
