/** FileZilla's sitemanager.xml, or a site list exported from it. */
import { Findings, titleOf } from './common';

interface Element {
  name: string;
  text: string;
  children: Element[];
  parent?: Element;
}

// A Map: an object would also answer to "constructor" and the like
const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);

/** Every level costs a copy of the names above it: a crafted file could freeze the extension. */
const MAX_FOLDERS = 50;

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] !== '#') {
      return ENTITIES.get(name) ?? match;
    }
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

const BROKEN = 'This FileZilla file is broken or cut off.';

/** A small reader for the XML FileZilla writes. It expands nothing but the built-in entities. */
function parseXml(xml: string): Element {
  if (/<!(DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error('This file declares a DOCTYPE or entities, which FileZilla never writes. It was not read.');
  }
  // Passwords are cut out before anything else looks at the text.
  // "|$" and the lookahead below keep a crafted file from being scanned again and again.
  const safe = xml.replace(/<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<Pass\b[^<>]*\/>|<Pass\b[^<>]*>[\s\S]*?(?:<\/Pass>|$)/g, '');
  const root: Element = { name: '', text: '', children: [] };
  let current = root;
  const token = /<(\/?)([A-Za-z_][\w.:-]*)(?![\w.:-])[^<>]*?(\/?)>|([^<]+)|</g;
  for (let match = token.exec(safe); match; match = token.exec(safe)) {
    const [, closing, name, selfClosing, text] = match;
    if (text !== undefined) {
      current.text += text;
    } else if (name === undefined) {
      throw new Error(BROKEN);
    } else if (closing) {
      if (current.name !== name || !current.parent) {
        throw new Error(BROKEN);
      }
      current = current.parent;
    } else {
      const element: Element = { name, text: '', children: [], parent: current };
      current.children.push(element);
      if (!selfClosing) {
        current = element;
      }
    }
  }
  if (current !== root) {
    throw new Error(BROKEN);
  }
  return root;
}

export function addFilezillaSites(xml: string, findings: Findings): void {
  const document = parseXml(xml).children.find((e) => e.name === 'FileZilla3');
  if (!document) {
    throw new Error('This file is not a FileZilla site file.');
  }
  // A list instead of recursion: folders may be nested very deep
  const open: Array<{ element: Element; folders: string[] }> = document.children
    .filter((e) => e.name === 'Servers')
    .map((element) => ({ element, folders: [] }));
  while (open.length > 0) {
    const { element, folders } = open.pop() as (typeof open)[number];
    if (element.name === 'Server') {
      addSite(element, folders, findings);
      continue;
    }
    const name = element.name === 'Folder' ? decodeEntities(element.text).trim() : '';
    let inside = folders;
    if (name && folders.length < MAX_FOLDERS) {
      inside = [...folders, name];
    } else if (name) {
      findings.warn(`Folders are nested more than ${MAX_FOLDERS} deep: the deeper folder names are not part of the group name.`);
    }
    for (let i = element.children.length - 1; i >= 0; i--) {
      const child = element.children[i];
      if (child.name === 'Server' || child.name === 'Folder') {
        open.push({ element: child, folders: inside });
      }
    }
  }
}

const NOT_IMPORTED: ReadonlyArray<[tag: string, what: string]> = [
  ['Account', 'the FTP account name'],
  ['RemoteDir', 'the start folder'],
  ['Bookmark', 'the bookmarks'],
  ['Comments', 'the comment'],
];

/** FileZilla's ServerProtocol: 0 FTP, 1 SFTP, 3 implicit FTPS, 4 explicit FTPS, 6 plain FTP. */
function addSite(server: Element, folders: string[], findings: Findings): void {
  const field = (tag: string): string => decodeEntities(server.children.find((e) => e.name === tag)?.text ?? '').trim();
  const host = field('Host');
  const name = field('Name') || decodeEntities(server.text).trim() || host || 'A site without a name';
  const group = folders.join('/') || undefined;
  const title = titleOf({ name, group });
  const protocol = Number(field('Protocol') || 0);
  if (protocol === 3) {
    return findings.leave(title, 'uses implicit FTPS, which SSH Lite does not support');
  }
  if (![0, 1, 4, 6].includes(protocol)) {
    return findings.leave(title, 'uses a protocol SSH Lite does not support');
  }
  const ftp = protocol !== 1;
  const anonymous = ftp && field('Logontype') === '0';
  if (protocol === 0) {
    findings.warn(
      `"${title}": FileZilla used TLS only if the server offered it; SSH Lite will require TLS. If the server has none, set it to plain FTP.`
    );
  }
  for (const [tag, what] of NOT_IMPORTED) {
    if (server.children.some((e) => e.name === tag && (e.text.trim() || e.children.length))) {
      findings.skip(title, what);
    }
  }
  const port = field('Port');
  findings.add({
    name,
    group,
    host,
    port: port === '' ? undefined : Number(port),
    username: anonymous ? 'anonymous' : field('User'),
    privateKeyPath: ftp ? undefined : field('Keyfile') || undefined,
    ...(ftp
      ? { connectionType: 'ftp' as const, ...(protocol === 6 ? {} : { secure: true }), ...(anonymous ? { anonymous } : {}) }
      : {}),
  });
}
