import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Position, SourceMapConsumer } from 'source-map-js';

interface LocatedPosition extends Position {
  file: string;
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

/** Verify each mapped span against its named source, reading a terminal file at most once per transform. */
export function applicationPositions(id: string, code: string, root: string, consumer?: SourceMapConsumer) {
  const [inputFile] = id.split(/[?#]/, 1);
  const moduleFile = isAbsolute(inputFile) ? resolve(inputFile) : inputFile;
  const originals = new Map<string, string[] | undefined>();
  function original(file: string) {
    if (!originals.has(file)) {
      let lines: string[] | undefined;
      try {
        lines = linesOf(readFileSync(file, 'utf8'));
      } catch {
        // Framework and virtual module IDs do not necessarily have a file on disk.
      }
      originals.set(file, lines);
    }
    return originals.get(file);
  }
  const moduleLines = !id.includes('\0') && isAbsolute(moduleFile) ? original(moduleFile) : undefined;
  const direct =
    moduleLines && inputFile === id && withoutBom(moduleLines.join('\n')) === withoutBom(linesOf(code).join('\n'));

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
    const mappedLines = content ? linesOf(content) : undefined;
    // A virtual script whose generated JS happens to repeat a source line is still an intermediate.
    // A line-preserving preprocessor can edit other blocks while retaining the component's script boundary.
    if (mappedLines && /\.vue$/i.test(file)) {
      const scriptTag = /^\s*<script\b/i;
      const sameDocument =
        mappedLines.length === disk.length &&
        mappedLines.every((line, i) => (i === 0 ? withoutBom(line) === withoutBom(disk[0]) : line === disk[i]));
      if (!sameDocument && !mappedLines.some((line, i) => scriptTag.test(line) && scriptTag.test(disk[i] ?? '')))
        return;
    }
    return { file, disk, mappedLines };
  }
  const terminals = new Map<string, ReturnType<typeof readTerminal>>();
  return (point: Position, spelling: string, requireSpelling = false): LocatedPosition | undefined => {
    const mapped = mappedPosition(consumer, point);
    if (mapped) {
      if (!terminals.has(mapped.source)) terminals.set(mapped.source, readTerminal(mapped.source));
      const terminal = terminals.get(mapped.source);
      const raw = terminal?.disk[mapped.line - 1];
      if (terminal && raw !== undefined) {
        const first = mapped.line === 1;
        const line = first ? withoutBom(raw) : raw;
        const embedded = terminal.mappedLines?.[mapped.line - 1];
        const column = mapped.column - (first && embedded?.startsWith('\uFEFF') && mapped.column > 0 ? 1 : 0);
        const sameSpelling = Boolean(spelling) && line.startsWith(spelling, column);
        const confirmed = terminal.mappedLines
          ? embedded !== undefined && (first ? withoutBom(embedded) : embedded) === line
          : !/[?#]/.test(mapped.source) && sameSpelling;
        // A sparse map may point Vue's synthesized setup method at the SFC's setup attribute.
        const onScriptTag =
          requireSpelling && /\.vue$/i.test(terminal.file) && /^\s*<script\b[^>]*$/i.test(line.slice(0, column));
        if (column >= 0 && column < line.length && confirmed && (!requireSpelling || (sameSpelling && !onScriptTag)))
          return { file: terminal.file, line: mapped.line, column };
      }
    }
    if (direct) {
      const column = point.column - (point.line === 1 && code.startsWith('\uFEFF') && point.column > 0 ? 1 : 0);
      return { file: moduleFile, line: point.line, column };
    }
    return undefined;
  };
}
