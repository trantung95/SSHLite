import * as vm from 'vm';

/** What a search was asked for, as far as it decides which text of a line is the match. */
export interface SearchMatchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  wholeWord?: boolean;
  findFiles?: boolean;
}

// A word as the search on the server sees it: letters of any language, digits and _
const WORD = '\\p{L}\\p{N}_';
const NOT_AFTER_WORD = `(?<![${WORD}])`;
const NOT_BEFORE_WORD = `(?![${WORD}])`;

// Whole word, as in VS Code: only an end of the match that is itself a word character needs a
// boundary, so "foo(" is found in "foo(int a)" and "->" in "x->y"
const NOT_INSIDE_WORD = `(?:${NOT_AFTER_WORD}|${NOT_BEFORE_WORD})`;

const ESCAPES: Record<string, string> = {
  '\\w': `[${WORD}]`,
  '\\W': `[^${WORD}]`,
  '\\<': `${NOT_AFTER_WORD}(?=[${WORD}])`,
  '\\>': `(?<=[${WORD}])${NOT_BEFORE_WORD}`,
  '\\b': `(?:${NOT_AFTER_WORD}(?=[${WORD}])|(?<=[${WORD}])${NOT_BEFORE_WORD})`,
};

const CLASSES: Record<string, string> = {
  alpha: '\\p{L}',
  alnum: '\\p{L}\\p{N}',
  digit: '0-9',
  xdigit: '0-9A-Fa-f',
  upper: '\\p{Lu}',
  lower: '\\p{Ll}',
  space: '\\s',
  blank: ' \\t',
  punct: '\\p{P}\\p{S}',
};

/** \- and the like are plain characters for grep and an error in a JavaScript "u" expression. */
const plainEscape = (text: string): string => (/^\\[^\w^$\\.*+?()[\]{}|/-]$/.test(text) ? text[1] : text);

/** Rewrite what grep and ripgrep accept but JavaScript does not. */
function toJavaScript(pattern: string): string {
  const token = /\\[^]|\[(\^?)(\]?(?:\[:[a-z]+:\]|\\[^]|[^\]\\])*)\]|\{\d+,?\d*\}|[{}\]]/g;
  return pattern.replace(token, (text: string, negated: string | undefined, body: string | undefined) => {
    if (body !== undefined) {
      const inner = body
        .replace(/^\]/, '\\]')
        .replace(/\[:([a-z]+):\]|\\[^]/g, (part, name) => (name ? CLASSES[name] ?? part : part === '\\w' ? WORD : plainEscape(part)));
      return `[${negated}${inner}]`;
    }
    if (text[0] === '\\') {
      return ESCAPES[text] ?? (text === '\\-' ? '-' : plainEscape(text));
    }
    return text.length > 1 ? text : `\\${text}`;
  });
}

let limited: { context: vm.Context; script: vm.Script } | undefined;

/**
 * Do some matching with a time limit in milliseconds; undefined when that is over. grep needs no
 * longer for an expression like (\w+\s?)+; than for any other, but JavaScript tries every way to
 * split the line, which never ends. Only the vm module can stop it.
 */
export function withinTime<T>(timeLimit: number, work: () => T): T | undefined {
  limited ??= { context: vm.createContext({}), script: new vm.Script('work()') };
  const { context, script } = limited;
  context.work = work;
  try {
    return script.runInContext(context, { timeout: Math.max(1, Math.ceil(timeLimit)) });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return undefined;
    throw err;
  } finally {
    context.work = undefined;
  }
}

/**
 * The part of a line that the search matched. The original text is searched, never a
 * lower-case copy: that one can be longer ("İ") and every position after it would be off.
 * Undefined when nothing matches or the expression is one that only the server understands.
 * An expression of the user can need for ever: call this inside withinTime().
 */
export function findSearchMatch(
  line: string,
  query: string,
  options: SearchMatchOptions = {}
): { start: number; end: number } | undefined {
  if (!query) {
    return undefined;
  }
  const source = options.regex ? toJavaScript(query) : query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  try {
    const expression = new RegExp(
      options.wholeWord ? `${NOT_INSIDE_WORD}(?:${source})${NOT_INSIDE_WORD}` : source,
      options.caseSensitive ? 'u' : 'iu'
    );
    const match = expression.exec(line);
    return match ? { start: match.index, end: match.index + match[0].length } : undefined;
  } catch {
    return undefined;
  }
}
