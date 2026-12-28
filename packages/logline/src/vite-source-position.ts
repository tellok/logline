import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Position, SourceMapConsumer } from 'source-map-js';
import type { LogLevelName } from './core/constants';

export interface SourceCall {
  level: LogLevelName;
  message: readonly string[];
  functionName?: string;
}

interface LocatedPosition extends Position {
  file: string;
  functionName?: string;
}

/** source-map-js can first encounter malformed VLQ segments during lookup. */
export function mappedPosition(consumer: SourceMapConsumer | undefined, point: Position) {
  try {
    const mapped = consumer?.originalPositionFor(point);
    if (
      mapped?.source &&
      Number.isInteger(mapped.line) &&
      mapped.line > 0 &&
      Number.isInteger(mapped.column) &&
      mapped.column >= 0
    )
      return mapped;
  } catch {
    // Treat an unreadable segment like a missing mapping.
  }
  return undefined;
}

const linesOf = (text: string) => text.split(/\r\n|[\n\r\u2028\u2029]/);
const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');

/** Resolve filesystem source IDs without treating virtual IDs or arbitrary URLs as paths. */
function sourceFile(source: string, moduleFile: string, root: string): string | undefined {
  if (source.includes('\0')) return undefined;
  const [clean] = source.split(/[?#]/, 1);
  if (!clean) return undefined;
  if (clean.startsWith('file:')) {
    try {
      return fileURLToPath(clean);
    } catch {
      return undefined;
    }
  }
  if (clean.startsWith('/@fs/')) {
    const file = clean.slice('/@fs/'.length);
    return isAbsolute(file) ? file : resolve('/', file);
  }
  if (!isAbsolute(clean) && /^[a-z][\w+.-]*:/i.test(clean)) return undefined;
  const candidate = resolve(dirname(moduleFile), clean);
  // Vite and framework compilers can also name the current module relative to the project.
  if (relative(root, moduleFile).replaceAll('\\', '/') === clean.replace(/^\.?\//, '')) return moduleFile;
  return candidate;
}

/** Keep offsets in the original document, including inline and multiline script tags. */
function* scripts(file: string, text: string) {
  if (!/\.vue$/i.test(file)) {
    yield { code: text, offset: 0 };
    return;
  }
  // Skip comments and non-script blocks. A quoted attribute may contain a '>' (e.g. a TS generic).
  const blocks = /<!--[\s\S]*?-->|<([\w.-]+)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1\s*>/dgi;
  for (const block of text.matchAll(blocks)) {
    if (block[1]?.toLowerCase() === 'script' && block.indices) {
      yield { code: block[2], offset: block.indices[2][0] };
    }
  }
}

/** Verify mapped calls against their named source, reading and parsing each file once per transform. */
export function applicationPositions(
  id: string,
  code: string,
  root: string,
  consumer: SourceMapConsumer | undefined,
  collectCalls: (code: string, file: string) => ReadonlyMap<number, SourceCall>,
) {
  const [inputFile] = id.split(/[?#]/, 1);
  const moduleFile = isAbsolute(inputFile) ? resolve(inputFile) : inputFile;
  const originals = new Map<string, string[] | undefined>();
  function original(file: string) {
    if (!originals.has(file)) {
      let lines: string[] | undefined;
      try {
        lines = linesOf(withoutBom(readFileSync(file, 'utf8')));
      } catch {
        // Framework and virtual module IDs do not necessarily have a file on disk.
      }
      originals.set(file, lines);
    }
    return originals.get(file);
  }
  const moduleLines = !id.includes('\0') && isAbsolute(moduleFile) ? original(moduleFile) : undefined;
  const direct = moduleLines && inputFile === id && moduleLines.join('\n') === withoutBom(linesOf(code).join('\n'));

  const indexes = new Map<string, Map<number, SourceCall>>();
  function sourceCalls(file: string, disk: string[]) {
    const cached = indexes.get(file);
    if (cached) return cached;
    const calls = new Map<number, SourceCall>();
    for (const script of scripts(file, disk.join('\n'))) {
      for (const [start, call] of collectCalls(script.code, file)) calls.set(script.offset + start, call);
    }
    indexes.set(file, calls);
    return calls;
  }

  function readTerminal(source: string) {
    const file = sourceFile(source, moduleFile, root);
    if (!file) return;
    if (relative(moduleFile, file) !== '') {
      const local = relative(root, file);
      if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || !/\.(?:[cm]?[jt]sx?|vue)$/i.test(file))
        return;
    }
    const disk = original(file);
    if (!disk) return;
    const content = consumer?.sourceContentFor(source, true);
    const mappedLines = content ? linesOf(withoutBom(content)) : undefined;
    if (!mappedLines && /[?#]/.test(source)) return;
    // A virtual script whose generated JS happens to repeat a source line is still an intermediate.
    // A line-preserving preprocessor can edit other blocks while retaining the component's script boundary.
    if (mappedLines && /\.vue$/i.test(file)) {
      const scriptTag = /^\s*<script\b/i;
      const sameDocument = mappedLines.length === disk.length && mappedLines.every((line, i) => line === disk[i]);
      if (!sameDocument && !mappedLines.some((line, i) => scriptTag.test(line) && scriptTag.test(disk[i] ?? '')))
        return;
    }
    const offsets = [0];
    for (const line of disk) offsets.push(offsets[offsets.length - 1] + line.length + 1);
    return { file, disk, mappedLines, offsets, hasBom: content?.startsWith('\uFEFF'), calls: sourceCalls(file, disk) };
  }
  const terminals = new Map<string, ReturnType<typeof readTerminal>>();
  return (point: Position, call: SourceCall): LocatedPosition | undefined => {
    const mapped = mappedPosition(consumer, point);
    // An unchanged file can itself be compiled JS with a map to a different source.
    if (direct && (!mapped || sourceFile(mapped.source, moduleFile, root) === moduleFile)) {
      const column = point.column - (point.line === 1 && code.startsWith('\uFEFF') && point.column > 0 ? 1 : 0);
      return { file: moduleFile, line: point.line, column, functionName: call.functionName };
    }
    if (!mapped) return;
    if (!terminals.has(mapped.source)) terminals.set(mapped.source, readTerminal(mapped.source));
    const terminal = terminals.get(mapped.source);
    if (!terminal) return;
    const index = mapped.line - 1;
    const line = terminal.disk[index];
    const column = mapped.column - (index === 0 && terminal.hasBom && mapped.column > 0 ? 1 : 0);
    if (line === undefined || column >= line.length || (terminal.mappedLines && terminal.mappedLines[index] !== line))
      return;
    // Vite can supply the entire SFC as sourcesContent even when its coordinates still address generated JS.
    const original = terminal.calls.get(terminal.offsets[index] + column);
    if (
      !original ||
      original.level !== call.level ||
      original.message.length !== call.message.length ||
      !original.message.every((part, i) => part === call.message[i])
    )
      return;
    return { file: terminal.file, line: mapped.line, column, functionName: original.functionName };
  };
}
