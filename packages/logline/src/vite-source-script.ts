import { parse, type ParserPlugin } from '@babel/parser';
import type { default as BabelTraverse, Binding, NodePath } from '@babel/traverse';
import * as traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import { LOG_LEVELS, LOGLINE_MODULE_ID, type LogLevelName } from './core/constants';

const BASE_PARSER_PLUGINS: readonly ParserPlugin[] = [
  'classProperties',
  'classPrivateProperties',
  'classPrivateMethods',
  'decorators-legacy',
  'dynamicImport',
  'importMeta',
  'topLevelAwait',
];

const TS_PARSER_PLUGINS: readonly ParserPlugin[] = ['typescript', ...BASE_PARSER_PLUGINS];
const TSX_PARSER_PLUGINS: readonly ParserPlugin[] = ['typescript', 'jsx', ...BASE_PARSER_PLUGINS];
const JSX_PARSER_PLUGINS: readonly ParserPlugin[] = ['jsx', ...BASE_PARSER_PLUGINS];

/**
 * Select Babel parser plugins for an SFC `<script lang="...">` value without fallback retries.
 * Distinguishes non-JSX TypeScript (`ts`/`mts`/`cts`) from JSX/TSX so `<T>expr` assertions parse cleanly.
 * Returns undefined for non-JS/TS languages (e.g. `coffee`).
 */
const resolveParserPluginsForLang = (lang?: string): readonly ParserPlugin[] | undefined => {
  if (!lang) return BASE_PARSER_PLUGINS;
  const normalized = lang.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'js' ||
    normalized === 'mjs' ||
    normalized === 'cjs' ||
    normalized === 'javascript'
  ) {
    return BASE_PARSER_PLUGINS;
  }
  if (normalized === 'ts' || normalized === 'mts' || normalized === 'cts' || normalized === 'typescript') {
    return TS_PARSER_PLUGINS;
  }
  if (normalized === 'tsx') return TSX_PARSER_PLUGINS;
  if (normalized === 'jsx') return JSX_PARSER_PLUGINS;
  return undefined;
};

/**
 * Select Babel parser plugins for a module ID or file path without fallback retries.
 * Honors explicit `?lang.*` / `?lang=` queries and distinguishes `.ts`/`.mts`/`.cts` from `.tsx`/`.jsx`.
 */
export const resolveParserPluginsForId = (id: string): readonly ParserPlugin[] => {
  const withoutHash = id.split('#', 1)[0] ?? id;
  const queryIndex = withoutHash.indexOf('?');
  const base = (queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)).toLowerCase();
  const query = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1).toLowerCase();

  if (query) {
    for (const param of query.split('&')) {
      let lang: string | undefined;
      if (param.startsWith('lang.')) {
        lang = param.slice('lang.'.length);
      } else if (param.startsWith('lang=')) {
        lang = param.slice('lang='.length);
      }
      if (lang !== undefined) {
        const resolved = resolveParserPluginsForLang(lang);
        if (resolved) return resolved;
      }
    }
  }

  if (base.endsWith('.tsx')) return TSX_PARSER_PLUGINS;
  if (base.endsWith('.jsx')) return JSX_PARSER_PLUGINS;
  if (base.endsWith('.ts') || base.endsWith('.mts') || base.endsWith('.cts') || base.endsWith('.vue')) {
    return TS_PARSER_PLUGINS;
  }
  return JSX_PARSER_PLUGINS;
};

export type LoggingCall = t.CallExpression | t.OptionalCallExpression;

export interface NormalizedSourceText {
  readonly text: string;
  readonly hasBom: boolean;
}

interface LineColumnPosition {
  readonly line: number;
  readonly column: number;
}

interface VueSfcScriptBlock {
  readonly content: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly isSetup: boolean;
  readonly src?: string;
  readonly lang?: string;
}

interface ParsedVueSfc {
  readonly isValidSfc: boolean;
  readonly scripts: readonly VueSfcScriptBlock[];
}

interface ExternalLoglineBindings {
  readonly importedLevels: ReadonlyMap<string, LogLevelName>;
  readonly namespaceNames: ReadonlySet<string>;
  readonly shadowedNames: ReadonlySet<string>;
}

export interface OriginalCallInfo {
  readonly level: LogLevelName;
  readonly functionName?: string;
  readonly isSetupScript: boolean;
}

export interface AnalyzedSourceDocument {
  readonly isValidStructure: boolean;
  readonly explicitScriptSrcs: readonly string[];
  findCallAt(line: number, column: number): OriginalCallInfo | undefined;
}

const HTML_TAG_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9:_-]*$/;

/** Check whether an external module value supports safe property access. */
const isPropertyRecord = (value: unknown): value is Record<PropertyKey, unknown> => {
  return typeof value === 'object' && value !== null;
};

/** Check whether an external export is the Babel traverse function. */
const isBabelTraverse = (value: unknown): value is typeof BabelTraverse => typeof value === 'function';

/**
 * Resolve Babel traverse across ESM, CommonJS, and nested default exports.
 * @returns Callable traverse function, or undefined when unavailable.
 */
export const resolveBabelTraverse = (): typeof BabelTraverse | undefined => {
  const moduleValue: unknown = traverseModule;
  if (isBabelTraverse(moduleValue)) return moduleValue;
  if (!isPropertyRecord(moduleValue)) return undefined;

  const defaultValue = moduleValue.default;
  if (isBabelTraverse(defaultValue)) return defaultValue;
  if (isPropertyRecord(defaultValue) && isBabelTraverse(defaultValue.default)) return defaultValue.default;

  const namedValue = moduleValue.traverse;
  return isBabelTraverse(namedValue) ? namedValue : undefined;
};

/**
 * Strip at most one leading UTF-8 BOM and normalize line endings to LF.
 * @param raw Raw source text.
 */
export const normalizeSourceText = (raw: string): NormalizedSourceText => {
  const hasBom = raw.startsWith('\uFEFF');
  const withoutBom = hasBom ? raw.slice(1) : raw;
  return {
    hasBom,
    text: withoutBom.replace(/\r\n?/g, '\n'),
  };
};

/**
 * Split source text into raw lines without altering line offsets or BOM characters.
 * @param text Source text.
 */
export const splitRawLines = (text: string): readonly string[] => text.split(/\r\n|\r|\n/);

/**
 * Escape a newly injected prefix so it can be inserted safely into a template literal quasi.
 * Existing raw template text and interpolations are never modified.
 * @param prefix Formatted log prefix.
 */
export const escapeTemplateRawPrefix = (prefix: string): string => {
  return prefix
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
};

/** Precompute 0-based start offsets for each 1-based line in LF-normalized text. */
const computeLineStarts = (text: string): readonly number[] => {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
};

/** Convert a character offset in LF-normalized text into a 1-based line and 0-based column. */
const offsetToLineColumn = (lineStarts: readonly number[], offset: number): LineColumnPosition => {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIndex = Math.max(0, high);
  return {
    column: offset - lineStarts[lineIndex],
    line: lineIndex + 1,
  };
};

const isAsciiWhitespace = (code: number): boolean => {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
};

interface ScannedOpeningTag {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly selfClosing: boolean;
  readonly endOffset: number;
}

/**
 * Scan an HTML/SFC opening tag starting at `<`, honoring quoted attribute values that may contain `>`.
 */
const scanOpeningTag = (text: string, startOffset: number): ScannedOpeningTag | undefined => {
  const length = text.length;
  if (text.charCodeAt(startOffset) !== 60) return undefined;

  let pos = startOffset + 1;
  const nameStart = pos;
  while (pos < length) {
    const ch = text.charCodeAt(pos);
    if (isAsciiWhitespace(ch) || ch === 62 || ch === 47) break;
    pos++;
  }
  const name = text.slice(nameStart, pos);
  if (!HTML_TAG_NAME_PATTERN.test(name)) return undefined;

  const attributes = new Map<string, string>();
  while (pos < length) {
    while (pos < length && isAsciiWhitespace(text.charCodeAt(pos))) pos++;
    if (pos >= length) return undefined;

    const ch = text.charCodeAt(pos);
    if (ch === 62) {
      return { attributes, endOffset: pos + 1, name, selfClosing: false };
    }
    if (ch === 47 && text.charCodeAt(pos + 1) === 62) {
      return { attributes, endOffset: pos + 2, name, selfClosing: true };
    }

    const attrStart = pos;
    while (pos < length) {
      const code = text.charCodeAt(pos);
      if (isAsciiWhitespace(code) || code === 61 || code === 62 || code === 47 || code === 34 || code === 39) break;
      pos++;
    }
    if (pos === attrStart) return undefined;
    const attrName = text.slice(attrStart, pos).toLowerCase();

    while (pos < length && isAsciiWhitespace(text.charCodeAt(pos))) pos++;
    if (text.charCodeAt(pos) === 61) {
      pos++;
      while (pos < length && isAsciiWhitespace(text.charCodeAt(pos))) pos++;
      if (pos >= length) return undefined;

      const quote = text.charCodeAt(pos);
      if (quote === 34 || quote === 39) {
        pos++;
        const valueStart = pos;
        const closeQuote = text.indexOf(quote === 34 ? '"' : "'", pos);
        if (closeQuote === -1) return undefined;
        attributes.set(attrName, text.slice(valueStart, closeQuote));
        pos = closeQuote + 1;
      } else {
        const valueStart = pos;
        while (pos < length) {
          const code = text.charCodeAt(pos);
          if (isAsciiWhitespace(code) || code === 62) break;
          if (code === 47 && text.charCodeAt(pos + 1) === 62) break;
          pos++;
        }
        attributes.set(attrName, text.slice(valueStart, pos));
      }
    } else {
      attributes.set(attrName, '');
    }
  }
  return undefined;
};

/** Scan a closing tag `</name ...>` at `startOffset` and return its name and end offset. */
const scanClosingTag = (
  text: string,
  startOffset: number,
): { readonly name: string; readonly endOffset: number } | undefined => {
  if (text.charCodeAt(startOffset) !== 60 || text.charCodeAt(startOffset + 1) !== 47) return undefined;
  const length = text.length;
  let pos = startOffset + 2;
  const nameStart = pos;
  while (pos < length) {
    const ch = text.charCodeAt(pos);
    if (isAsciiWhitespace(ch) || ch === 62) break;
    pos++;
  }
  const name = text.slice(nameStart, pos);
  if (!HTML_TAG_NAME_PATTERN.test(name)) return undefined;
  while (pos < length && isAsciiWhitespace(text.charCodeAt(pos))) pos++;
  if (text.charCodeAt(pos) !== 62) return undefined;
  return { endOffset: pos + 1, name };
};

/**
 * Scan from the start of a top-level `<template>` body to its matching `</template>` close tag.
 * Handles nested `<template>` slots, HTML comments, quoted attributes, and fake `<script>` text inside templates.
 */
const scanBalancedTemplateClose = (text: string, contentStart: number): number | undefined => {
  const length = text.length;
  let pos = contentStart;
  let depth = 1;

  while (pos < length && depth > 0) {
    const ltIndex = text.indexOf('<', pos);
    if (ltIndex === -1) return undefined;
    pos = ltIndex;

    if (text.startsWith('<!--', pos)) {
      const commentEnd = text.indexOf('-->', pos + 4);
      if (commentEnd === -1) return undefined;
      pos = commentEnd + 3;
      continue;
    }

    if (text.charCodeAt(pos + 1) === 47) {
      const closing = scanClosingTag(text, pos);
      if (closing) {
        if (closing.name.toLowerCase() === 'template') {
          depth--;
          if (depth === 0) return closing.endOffset;
        }
        pos = closing.endOffset;
        continue;
      }
      pos += 2;
      continue;
    }

    const nextCode = text.charCodeAt(pos + 1);
    if ((nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122)) {
      const opening = scanOpeningTag(text, pos);
      if (opening) {
        if (opening.name.toLowerCase() === 'template' && !opening.selfClosing) {
          depth++;
        }
        pos = opening.endOffset;
        continue;
      }
    }

    pos++;
  }

  return undefined;
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Scan top-level blocks of an LF-normalized Vue SFC.
 * Supports leading comments, arbitrary custom blocks (e.g. `<i18n>`), `>` inside quoted attributes,
 * nested `<template>` blocks, single-line SFCs, and dual `<script>` + `<script setup>` blocks.
 */
const parseVueSfc = (normalizedText: string): ParsedVueSfc => {
  const lineStarts = computeLineStarts(normalizedText);
  const length = normalizedText.length;
  const scripts: VueSfcScriptBlock[] = [];
  let pos = 0;
  let blockCount = 0;

  while (pos < length) {
    while (pos < length && isAsciiWhitespace(normalizedText.charCodeAt(pos))) pos++;
    if (pos >= length) break;

    if (normalizedText.startsWith('<!--', pos)) {
      const commentEnd = normalizedText.indexOf('-->', pos + 4);
      if (commentEnd === -1) return { isValidSfc: false, scripts: [] };
      pos = commentEnd + 3;
      continue;
    }

    if (normalizedText.charCodeAt(pos) !== 60) {
      return { isValidSfc: false, scripts: [] };
    }

    const opening = scanOpeningTag(normalizedText, pos);
    if (!opening) return { isValidSfc: false, scripts: [] };
    blockCount++;

    const lowerTag = opening.name.toLowerCase();
    if (opening.selfClosing) {
      if (lowerTag === 'script') {
        const boundary = offsetToLineColumn(lineStarts, opening.endOffset);
        const srcAttr = opening.attributes.get('src')?.trim();
        const langAttr = opening.attributes.get('lang')?.trim();
        scripts.push({
          content: '',
          endColumn: boundary.column,
          endLine: boundary.line,
          isSetup: opening.attributes.has('setup'),
          lang: langAttr || undefined,
          src: srcAttr || undefined,
          startColumn: boundary.column,
          startLine: boundary.line,
        });
      }
      pos = opening.endOffset;
      continue;
    }

    if (lowerTag === 'template') {
      const templateEnd = scanBalancedTemplateClose(normalizedText, opening.endOffset);
      if (templateEnd === undefined) return { isValidSfc: false, scripts: [] };
      pos = templateEnd;
      continue;
    }

    const closePattern = new RegExp(`</${escapeRegExp(opening.name)}\\s*>`, 'gi');
    closePattern.lastIndex = opening.endOffset;
    const closeMatch = closePattern.exec(normalizedText);
    if (!closeMatch) return { isValidSfc: false, scripts: [] };

    if (lowerTag === 'script') {
      const contentEnd = closeMatch.index;
      const startPos = offsetToLineColumn(lineStarts, opening.endOffset);
      const endPos = offsetToLineColumn(lineStarts, contentEnd);
      const srcAttr = opening.attributes.get('src')?.trim();
      const langAttr = opening.attributes.get('lang')?.trim();
      scripts.push({
        content: normalizedText.slice(opening.endOffset, contentEnd),
        endColumn: endPos.column,
        endLine: endPos.line,
        isSetup: opening.attributes.has('setup'),
        lang: langAttr || undefined,
        src: srcAttr || undefined,
        startColumn: startPos.column,
        startLine: startPos.line,
      });
    }

    pos = closeMatch.index + closeMatch[0].length;
  }

  return {
    isValidSfc: blockCount > 0,
    scripts,
  };
};

const normalizeCalleeName = (name: string): string => name.replace(/^_+/, '');

const resolveCalleeName = (callee: t.CallExpression['callee']): string | undefined => {
  if (t.isIdentifier(callee)) return callee.name;
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const prop = callee.property;
    if (!callee.computed && t.isIdentifier(prop)) return prop.name;
    if (t.isStringLiteral(prop)) return prop.value;
    return undefined;
  }
  if (t.isSequenceExpression(callee)) {
    const last = callee.expressions.at(-1);
    return last ? resolveCalleeName(last) : undefined;
  }
  return undefined;
};

/**
 * Resolve the actual callee, including SequenceExpression wrappers.
 * @param callee Original callee.
 */
const resolveCallTarget = (callee: t.CallExpression['callee']): t.Expression | undefined => {
  if (t.isSequenceExpression(callee)) {
    const last = callee.expressions.at(-1);
    if (t.isExpression(last)) return last;
    return undefined;
  }
  if (t.isExpression(callee)) return callee;
  return undefined;
};

/**
 * Recognize Logline module IDs, including Rollup CommonJS virtual external modules.
 * @param moduleId Module ID used by import or require.
 */
const isLoglineModuleId = (moduleId: string): boolean => {
  const normalized = moduleId.replace(/^\0/, '').replace(/\?.*$/, '');
  return normalized === LOGLINE_MODULE_ID;
};

/**
 * Check whether an initializer comes from a Logline require or import helper.
 * @param node Variable initializer node.
 */
const isRequireFromLogline = (node: t.Node | null | undefined): boolean => {
  if (!node) return false;
  if (!t.isCallExpression(node)) return false;
  const callee = node.callee;
  const [firstArg] = node.arguments;
  if (t.isIdentifier(callee, { name: 'require' }) && t.isStringLiteral(firstArg)) {
    return isLoglineModuleId(firstArg.value);
  }
  if (
    t.isIdentifier(callee) &&
    (callee.name === '__importStar' || callee.name === '__importDefault') &&
    firstArg &&
    t.isExpression(firstArg)
  ) {
    return isRequireFromLogline(firstArg);
  }
  return false;
};

/**
 * Check whether a binding resolves to a Logline import or require result.
 * @param binding Scope binding.
 * @param visited Previously visited bindings, preventing alias cycles.
 */
const isLoglineBinding = (
  binding: Binding | null | undefined,
  visited: ReadonlySet<Binding> = new Set<Binding>(),
): boolean => {
  if (!binding || visited.has(binding)) return false;
  const nextVisited = new Set(visited).add(binding);
  if (binding.kind === 'module') {
    const parent = binding.path.parent;
    if (t.isImportDeclaration(parent)) {
      return isLoglineModuleId(parent.source.value);
    }
  }
  const declarator = binding.path.isVariableDeclarator()
    ? binding.path
    : binding.path.findParent((parent) => parent.isVariableDeclarator());
  if (declarator?.isVariableDeclarator()) {
    const initializer = declarator.node.init;
    if (isRequireFromLogline(initializer ?? undefined)) return true;
    if (t.isIdentifier(initializer)) {
      return isLoglineBinding(declarator.scope.getBinding(initializer.name), nextVisited);
    }
    if (
      (t.isMemberExpression(initializer) || t.isOptionalMemberExpression(initializer)) &&
      t.isIdentifier(initializer.object)
    ) {
      return isLoglineBinding(declarator.scope.getBinding(initializer.object.name), nextVisited);
    }
  }
  return false;
};

/**
 * Check whether a log call belongs to Logline.
 * @param path Log call path.
 * @param allowUnbound Whether unbound auto-import calls are allowed in application code.
 * @param extraBindings Optional sibling `<script>` top-level bindings inherited by `<script setup>`.
 */
export const isValidLoggingImport = (
  path: NodePath<LoggingCall>,
  allowUnbound: boolean,
  extraBindings?: ExternalLoglineBindings,
): boolean => {
  const targetCallee = resolveCallTarget(path.node.callee);
  if (!targetCallee) return false;

  if (t.isIdentifier(targetCallee)) {
    const binding = path.scope.getBinding(targetCallee.name);
    if (binding) return isLoglineBinding(binding);
    if (extraBindings) {
      if (extraBindings.importedLevels.has(targetCallee.name)) return true;
      if (extraBindings.shadowedNames.has(targetCallee.name)) return false;
    }
    return allowUnbound;
  }

  if (t.isMemberExpression(targetCallee) || t.isOptionalMemberExpression(targetCallee)) {
    const obj = targetCallee.object;
    if (t.isIdentifier(obj)) {
      const binding = path.scope.getBinding(obj.name);
      if (binding) return isLoglineBinding(binding);
      if (extraBindings?.namespaceNames.has(obj.name)) return true;
    }
  }

  return false;
};

/** Resolve a static Logline call's level, including aliased named imports. */
export const resolveCallLevel = (
  path: NodePath<LoggingCall>,
  extraBindings?: ExternalLoglineBindings,
): LogLevelName | undefined => {
  const callee = path.node.callee;
  const target = resolveCallTarget(callee);
  if (t.isIdentifier(target)) {
    const binding = path.scope.getBinding(target.name);
    if (binding?.path.isImportSpecifier()) {
      const { imported } = binding.path.node;
      const name = t.isIdentifier(imported) ? imported.name : imported.value;
      return LOG_LEVELS.find((level) => level === name);
    }
    if (!binding && extraBindings?.importedLevels.has(target.name)) {
      return extraBindings.importedLevels.get(target.name);
    }
  }
  const name = resolveCalleeName(callee);
  return name ? LOG_LEVELS.find((level) => level === normalizeCalleeName(name)) : undefined;
};

/**
 * Read a displayable function name from an object member or method key.
 * @param key Babel object member or method key.
 */
const resolveFunctionKeyName = (key: t.Node): string | undefined => {
  if (t.isIdentifier(key)) return key.name;
  if (t.isStringLiteral(key) || t.isNumericLiteral(key)) return String(key.value);
  if (t.isPrivateName(key)) return `#${key.id.name}`;
  return undefined;
};

/**
 * Find the nearest function name around a log call in an AST.
 * @param path AST path of the log call.
 * @returns Undefined for top-level calls or unnamed functions.
 */
export const getFunctionName = (path: NodePath): string | undefined => {
  const func = path.getFunctionParent();
  if (!func) return undefined;
  if (func.isFunctionDeclaration() && func.node.id) return func.node.id.name;
  if (func.isFunctionExpression() && func.node.id) return func.node.id.name;
  const parent = func.parentPath;
  if ((func.isFunctionExpression() || func.isArrowFunctionExpression()) && parent) {
    if (parent.isVariableDeclarator() && t.isIdentifier(parent.node.id)) return parent.node.id.name;
    if (parent.isAssignmentExpression() && t.isIdentifier(parent.node.left)) return parent.node.left.name;
    if (
      parent.isAssignmentExpression() &&
      (t.isMemberExpression(parent.node.left) || t.isOptionalMemberExpression(parent.node.left))
    ) {
      return resolveFunctionKeyName(parent.node.left.property);
    }
    if (parent.isObjectProperty() || parent.isObjectMethod()) {
      return resolveFunctionKeyName(parent.node.key);
    }
    if (parent.isClassMethod() || parent.isClassPrivateMethod()) {
      return resolveFunctionKeyName(parent.node.key);
    }
  }
  if (func.isObjectMethod() || func.isClassMethod() || func.isClassPrivateMethod()) {
    return resolveFunctionKeyName(func.node.key);
  }
  return undefined;
};

interface ParsedScriptIndex {
  readonly callsByPosition: ReadonlyMap<string, OriginalCallInfo>;
  readonly topLevelBindings: ExternalLoglineBindings;
}

/** Collect top-level Logline imports and shadowed names from a script AST for dual-block SFC inheritance. */
const collectTopLevelBindings = (ast: t.File): ExternalLoglineBindings => {
  const importedLevels = new Map<string, LogLevelName>();
  const namespaceNames = new Set<string>();
  const shadowedNames = new Set<string>();

  for (const statement of ast.program.body) {
    if (t.isImportDeclaration(statement)) {
      const fromLogline = isLoglineModuleId(statement.source.value);
      for (const specifier of statement.specifiers) {
        const localName = specifier.local.name;
        if (!fromLogline) {
          shadowedNames.add(localName);
          continue;
        }
        if (t.isImportNamespaceSpecifier(specifier)) {
          namespaceNames.add(localName);
        } else if (t.isImportSpecifier(specifier)) {
          const imported = specifier.imported;
          const importedName = t.isIdentifier(imported) ? imported.name : imported.value;
          const level = LOG_LEVELS.find((candidate) => candidate === importedName);
          if (level) importedLevels.set(localName, level);
        }
      }
      continue;
    }

    if (t.isFunctionDeclaration(statement) && statement.id) {
      shadowedNames.add(statement.id.name);
      continue;
    }

    if (t.isClassDeclaration(statement) && statement.id) {
      shadowedNames.add(statement.id.name);
      continue;
    }

    if (t.isVariableDeclaration(statement)) {
      for (const declarator of statement.declarations) {
        if (t.isIdentifier(declarator.id)) {
          if (isRequireFromLogline(declarator.init ?? undefined)) {
            namespaceNames.add(declarator.id.name);
          } else {
            shadowedNames.add(declarator.id.name);
          }
        }
      }
    }
  }

  return { importedLevels, namespaceNames, shadowedNames };
};

/** Parse a JS/TS script snippet once and index every valid Logline call by its document line:column. */
const indexScriptCalls = (
  content: string,
  startLine: number,
  startColumn: number,
  isSetupScript: boolean,
  plugins: readonly ParserPlugin[],
  extraBindings?: ExternalLoglineBindings,
): ParsedScriptIndex | undefined => {
  const traverseFn = resolveBabelTraverse();
  if (!traverseFn) return undefined;

  let ast: t.File;
  try {
    ast = parse(content, {
      plugins: [...plugins],
      sourceType: 'module',
    });
  } catch {
    return undefined;
  }

  const callsByPosition = new Map<string, OriginalCallInfo>();
  const topLevelBindings = collectTopLevelBindings(ast);

  const visitCall = (callPath: NodePath<LoggingCall>): void => {
    const level = resolveCallLevel(callPath, extraBindings);
    if (!level) return;
    if (!isValidLoggingImport(callPath, true, extraBindings)) return;
    const loc = callPath.node.loc?.start;
    if (!loc) return;
    const docLine = startLine + (loc.line - 1);
    const docColumn = loc.line === 1 ? startColumn + loc.column : loc.column;
    const key = `${docLine}:${docColumn}`;
    if (!callsByPosition.has(key)) {
      callsByPosition.set(key, {
        functionName: getFunctionName(callPath),
        isSetupScript,
        level,
      });
    }
  };

  traverseFn(ast, {
    CallExpression: visitCall,
    OptionalCallExpression: visitCall,
  });

  return { callsByPosition, topLevelBindings };
};

const isPositionInsideScriptBlock = (block: VueSfcScriptBlock, line: number, column: number): boolean => {
  if (line < block.startLine || line > block.endLine) return false;
  if (line === block.startLine && column < block.startColumn) return false;
  if (line === block.endLine && column >= block.endColumn) return false;
  return true;
};

/**
 * Create a lazy, per-transform AST analyzer for an already-normalized Vue SFC or JS/TS source text.
 * Each script block is parsed by Babel at most once when actually queried.
 * Non-JS/TS script blocks or blocks that fail Babel parsing conservatively yield undefined.
 */
export const createAnalyzedSourceDocument = (
  normalizedText: string,
  isVue: boolean,
  sourcePath: string,
): AnalyzedSourceDocument => {
  const lines = normalizedText.split('\n');

  if (!isVue) {
    const plugins = resolveParserPluginsForId(sourcePath);
    let cachedIndex: ParsedScriptIndex | null | undefined;
    return {
      explicitScriptSrcs: [],
      findCallAt(line: number, column: number): OriginalCallInfo | undefined {
        if (line < 1 || line > lines.length) return undefined;
        const lineText = lines[line - 1];
        if (column < 0 || column >= lineText.length) return undefined;
        if (cachedIndex === undefined) {
          cachedIndex = indexScriptCalls(normalizedText, 1, 0, false, plugins) ?? null;
        }
        return cachedIndex?.callsByPosition.get(`${line}:${column}`);
      },
      isValidStructure: true,
    };
  }

  const parsedSfc = parseVueSfc(normalizedText);
  const explicitScriptSrcs = parsedSfc.scripts
    .map((block) => block.src)
    .filter((src): src is string => Boolean(src && src.length > 0));
  const blockCache = new Map<VueSfcScriptBlock, ParsedScriptIndex | null>();

  const getSiblingNormalBindings = (): ExternalLoglineBindings | undefined => {
    const normalBlocks = parsedSfc.scripts.filter((block) => !block.isSetup && block.content.length > 0);
    if (normalBlocks.length === 0) return undefined;
    const importedLevels = new Map<string, LogLevelName>();
    const namespaceNames = new Set<string>();
    const shadowedNames = new Set<string>();
    for (const block of normalBlocks) {
      let indexed = blockCache.get(block);
      if (indexed === undefined) {
        const plugins = resolveParserPluginsForLang(block.lang);
        indexed = plugins
          ? (indexScriptCalls(block.content, block.startLine, block.startColumn, false, plugins) ?? null)
          : null;
        blockCache.set(block, indexed);
      }
      if (!indexed) continue;
      for (const [k, v] of indexed.topLevelBindings.importedLevels) importedLevels.set(k, v);
      for (const name of indexed.topLevelBindings.namespaceNames) namespaceNames.add(name);
      for (const name of indexed.topLevelBindings.shadowedNames) shadowedNames.add(name);
    }
    if (importedLevels.size === 0 && namespaceNames.size === 0 && shadowedNames.size === 0) return undefined;
    return { importedLevels, namespaceNames, shadowedNames };
  };

  return {
    explicitScriptSrcs,
    findCallAt(line: number, column: number): OriginalCallInfo | undefined {
      if (!parsedSfc.isValidSfc) return undefined;
      if (line < 1 || line > lines.length) return undefined;
      const lineText = lines[line - 1];
      if (column < 0 || column >= lineText.length) return undefined;

      const block = parsedSfc.scripts.find((candidate) => isPositionInsideScriptBlock(candidate, line, column));
      if (!block) return undefined;

      let indexed = blockCache.get(block);
      if (indexed === undefined) {
        const plugins = resolveParserPluginsForLang(block.lang);
        if (!plugins) {
          indexed = null;
        } else {
          const siblingBindings = block.isSetup ? getSiblingNormalBindings() : undefined;
          indexed =
            indexScriptCalls(
              block.content,
              block.startLine,
              block.startColumn,
              block.isSetup,
              plugins,
              siblingBindings,
            ) ?? null;
        }
        blockCache.set(block, indexed);
      }

      return indexed?.callsByPosition.get(`${line}:${column}`);
    },
    isValidStructure: parsedSfc.isValidSfc,
  };
};
