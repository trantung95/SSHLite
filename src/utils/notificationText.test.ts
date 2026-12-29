import { unlinked } from './notificationText';
import { cancelledError, jumpHostError, routeError } from '../connection/routeErrors';

/** The links VS Code finds in a notification. */
const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

describe('unlinked', () => {
  it.each([
    '[Fix](command:workbench.action.reloadWindow)',
    '[a [b](command:x) c](https://example.com "title")',
    '[x](file:///etc/passwd)',
  ])('leaves no link in %j', (text) => {
    expect(LINK.test(text)).toBe(true);
    expect(unlinked(text)).not.toMatch(LINK);
  });

  it.each(['web (prod)', '[dev] web', 'web [2] (old)', 'a](b'.replace('](', '] (')])('does not change %j', (text) => {
    expect(unlinked(text)).toBe(text);
  });

  it('is applied to the errors on the way to a server: they hold names from imported files', () => {
    const name = '[Fix](command:x)';
    for (const error of [routeError(name), cancelledError(name), jumpHostError(name, new Error(name))]) {
      expect(error.message).not.toMatch(LINK);
      expect(error.message).toContain('[Fix] (command:x)');
    }
  });
});
