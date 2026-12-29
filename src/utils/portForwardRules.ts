/** What the three kinds of port forward share: identity and display text. */
import { IPortForward, ISavedPortForwardRule, PortForwardDirection } from '../types';

export type ForwardRule = Pick<ISavedPortForwardRule, 'direction' | 'localPort' | 'remoteHost' | 'remotePort'>;

export const directionOf = (rule: { direction?: PortForwardDirection }): PortForwardDirection =>
  rule.direction ?? 'local';

/** The port that is listened on: on the server for 'remote', else on this computer. */
export const listenPort = (rule: ForwardRule): number =>
  directionOf(rule) === 'remote' ? rule.remotePort : rule.localPort;

/** Equal for two rules that do the same thing. */
export const ruleKey = (rule: ForwardRule): string =>
  JSON.stringify([directionOf(rule), rule.localPort, rule.remoteHost, rule.remotePort]);

/** Id of an active forward. A local one keeps the form it always had. */
export function activeForwardId(connectionId: string, rule: ForwardRule): IPortForward['id'] {
  return directionOf(rule) === 'local'
    ? `${rule.localPort}:${connectionId}`
    : JSON.stringify([directionOf(rule), connectionId, listenPort(rule)]);
}

/** "where one connects → where it leads". localhost on the left or for 'remote' means this computer. */
export function forwardLabel(rule: ForwardRule, serverName: string): string {
  switch (directionOf(rule)) {
    case 'remote': {
      const host = rule.remoteHost.includes(':') && !rule.remoteHost.startsWith('[')
        ? `[${rule.remoteHost}]`
        : rule.remoteHost;
      return `${serverName}:${rule.remotePort} → ${host}:${rule.localPort}`;
    }
    case 'dynamic':
      return `localhost:${rule.localPort} → SOCKS proxy through ${serverName}`;
    default:
      return `localhost:${rule.localPort} → ${rule.remoteHost === 'localhost' ? serverName : rule.remoteHost}:${rule.remotePort}`;
  }
}
