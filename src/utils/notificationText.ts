/**
 * VS Code turns "[text](command:...)" in a notification into a link that runs the command. Names
 * from imported files, settings and servers go through this: a space breaks the link, and names
 * with ordinary brackets stay as they are.
 */
export const unlinked = (text: string): string => text.replace(/\]\(/g, '] (');
