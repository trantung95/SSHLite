/**
 * VS Code turns "[text](command:...)" in a notification into a link that runs the command. A file
 * name or an error text of a server can hold that, so every text that is not fixed goes through unlinked().
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const SRC = path.join(__dirname, '..');
const SKIPPED = /[\\/](chaos|integration|__mocks__|__tests__)[\\/]|\.test\.ts$/;
/** Numbers and sizes that SSH Lite writes itself, and constants. */
const HARMLESS = /^([\w.]+\.)?(length|count|limit|percent|currentProgress|\w*[sS]izeStr)$|^formatFileSize\([^()]*\)$|^[\w.]+\.toLocaleString\(\)$|^[A-Z][A-Z_]+$/;

function isHarmless(node: ts.Expression): boolean {
  if (ts.isStringLiteralLike(node) || HARMLESS.test(node.getText())) { return true; }
  if (ts.isParenthesizedExpression(node)) { return isHarmless(node.expression); }
  if (ts.isConditionalExpression(node)) { return isHarmless(node.whenTrue) && isHarmless(node.whenFalse); }
  if (ts.isTemplateExpression(node)) { return node.templateSpans.every((span) => isHarmless(span.expression)); }
  if (ts.isBinaryExpression(node)) {
    const parts = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [node.right] : [node.left, node.right];
    return parts.every(isHarmless);
  }
  return ts.isCallExpression(node) && node.expression.getText() === 'unlinked';
}

/** The texts of a file that VS Code would search for links: messages, and titles and steps of progress. */
export function openTexts(file: ts.SourceFile): ts.Expression[] {
  const found: ts.Expression[] = [];
  const property = (object: ts.Node | undefined, name: string): ts.Expression | undefined => {
    if (!object || !ts.isObjectLiteralExpression(object)) { return undefined; }
    const entry = object.properties.find((p) => p.name?.getText() === name);
    if (entry && ts.isShorthandPropertyAssignment(entry)) { return entry.name; }
    return entry && ts.isPropertyAssignment(entry) ? entry.initializer : undefined;
  };
  const check = (text: ts.Expression | undefined): void => { if (text && !isHarmless(text)) { found.push(text); } };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const called = node.expression.getText();
      const [first, second] = node.arguments;
      if (/window\.show(Information|Warning|Error)Message$/.test(called) && property(second, 'modal')?.getText() !== 'true') { check(first); }
      if (/window\.withProgress$/.test(called) && !/Window|SourceControl/.test(property(first, 'location')?.getText() ?? '')) { check(property(first, 'title')); }
      if (/(^|\.)report$/.test(called)) { check(property(first, 'message')); }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const parse = (name: string, text: string): ts.SourceFile => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
const files = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !SKIPPED.test(path.join(path.sep, f)));

it('no notification can hold a link that a server or an imported file made', () => {
  expect(files.length).toBeGreaterThan(100);
  const open = files.flatMap((name) => {
    const file = parse(name, fs.readFileSync(path.join(SRC, name), 'utf8'));
    return openTexts(file).map((node) => `${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} wrap in unlinked(): ${node.getText().slice(0, 100)}`);
  });
  expect(open).toEqual([]);
});

it.each([
  ['vscode.window.showErrorMessage(`Failed: ${error.message}`)', 1],
  ["vscode.window.showErrorMessage('Failed: ' + name, 'Retry')", 1],
  ['vscode.window.showWarningMessage(message, { modal: false, detail })', 1],
  ['vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Copy ${name}` }, run)', 1],
  ['progress.report({ message })', 1],
  ['progress.report({ message: ok ? name : "x" })', 1],
  ['vscode.window.showErrorMessage(unlinked(`Failed: ${error.message}`))', 0],
  ['vscode.window.showWarningMessage(`Delete ${name}?`, { modal: true })', 0],
  ['vscode.window.showErrorMessage(`Found ${found.length} files of ${formatFileSize(size)}`)', 0],
  ["vscode.window.showErrorMessage(ok ? 'a' : `b ${unlinked(name)}`)", 0],
])('finds it in: %s', (code, count) => {
  expect(openTexts(parse('x.ts', code))).toHaveLength(count);
});
