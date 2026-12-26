import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceMapConsumer, type RawSourceMap } from 'source-map-js';
import { type LogLevelName } from './core/constants';
import {
  createAnalyzedSourceDocument,
  normalizeSourceText,
  splitRawLines,
  type AnalyzedSourceDocument,
  type NormalizedSourceText,
  type OriginalCallInfo,
} from './vite-source-script';

const { dirname, isAbsolute, relative, resolve } = path;

const HARMLESS_QUERY_KEYS = new Set(['t', 'v', 'import', 'used']);
const VUE_EXTERNAL_SCRIPT_ALLOWED_KEYS = new Set([
  'vue',
  'type',
  'src',
  'setup',
  'lang',
  'scoped',
  'index',
  't',
  'v',
  'import',
  'used',
]);
const COMPILE_SUBBLOCK_QUERY_KEYS = new Set([
  'vue',
  'type',
  'setup',
  'lang',
  'svelte',
  'astro',
  'raw',
  'inline',
  'worker',
  'sharedworker',
  'url',
]);
const JS_TS_FILE_PATTERN = /\.(?:[cm]?[jt]sx?)$/i;
const VUE_FILE_PATTERN = /\.vue$/i;
const INDEX_ENTRY_FILENAME_PATTERN = /^index\.(?:ts|vue|js|tsx|jsx|mjs|cjs)$/i;
const REMOTE_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]+/g;

type QueryKind = 'none-or-harmless' | 'vue-external-script' | 'compile-subblock' | 'other';

export interface ParsedModuleIdentity {
  readonly kind: 'local' | 'virtual' | 'remote';
  readonly basePath: string;
  readonly realPath?: string;
  readonly rawCleanPath?: string;
  readonly isVue: boolean;
  readonly isJsTs: boolean;
  readonly queryKind: QueryKind;
  readonly dedupKey: string;
}

interface SafeWarningLogger {
  readonly warn?: (message: string) => void;
}

type SourceContentEntry =
  { readonly kind: 'present'; readonly content: string } | { readonly kind: 'missing' } | { readonly kind: 'conflict' };

interface LoadedSourceMap {
  readonly status: 'missing' | 'invalid' | 'valid';
  readonly consumer?: SourceMapConsumer;
  readonly contentByConsumerSource?: ReadonlyMap<string, SourceContentEntry>;
}

type IndexedColumnEntry =
  | {
      readonly generatedColumn: number;
      readonly valid: true;
      readonly source: string;
      readonly originalLine: number;
      readonly originalColumn: number;
    }
  | {
      readonly generatedColumn: number;
      readonly valid: false;
    };

interface AllowedTarget {
  readonly kind: 'current' | 'explicit-script-src';
  readonly realPath: string;
  readonly rawCleanPath: string;
  readonly identity: ParsedModuleIdentity;
  readonly isVue: boolean;
}

interface PendingCallCoordinate {
  readonly level: LogLevelName;
  readonly generatedLine: number;
  readonly generatedColumn: number;
  readonly compiledFunctionName?: string;
}

type VerifiedLocationResult =
  | {
      readonly kind: 'verified';
      readonly displayPath: string;
      readonly line: number;
      readonly column: number;
      readonly functionName?: string;
    }
  | {
      readonly kind: 'unverified';
      readonly displayPath: string;
    };

export const normalizePath = (p: string): string => p.replace(/\\/g, '/');

/** Normalize path separators and Windows drive letter casing without folding case-sensitive filenames. */
export const normalizeFsPath = (p: string): string => {
  const normalized = normalizePath(p);
  return normalized.replace(/^[A-Z]:(?=\/)/, (drive) => drive.toLowerCase());
};

/**
 * Resolve symlinks for a local filesystem path, walking up to the nearest existing ancestor
 * when the leaf path does not exist on disk (e.g. macOS `/var` -> `/private/var`).
 */
export const safeRealpath = (filePath: string): string => {
  const absolutePath = resolve(filePath);
  try {
    return normalizeFsPath(realpathSync(absolutePath));
  } catch {
    const tail: string[] = [];
    let current = absolutePath;
    while (true) {
      const parent = dirname(current);
      if (parent === current) {
        return normalizeFsPath(absolutePath);
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const resolvedAncestor = realpathSync(current);
        return normalizeFsPath(resolve(resolvedAncestor, ...tail));
      } catch {
        // Keep walking up.
      }
    }
  }
};

/** Check whether a realpath-normalized target resides inside a realpath-normalized root directory. */
export const isPathInsideRoot = (targetRealPath: string, rootRealPath: string): boolean => {
  const rel = normalizePath(relative(rootRealPath, targetRealPath));
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
};

const stripControlChars = (value: string): string => value.replace(CONTROL_CHAR_PATTERN, '');

const splitBaseAndQuery = (raw: string): { readonly base: string; readonly query: string } => {
  const hashIndex = raw.indexOf('#');
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex === -1) return { base: withoutHash, query: '' };
  return {
    base: withoutHash.slice(0, queryIndex),
    query: withoutHash.slice(queryIndex + 1),
  };
};

const classifyQuery = (query: string, basePath: string): QueryKind => {
  if (!query) return 'none-or-harmless';
  const rawParams = query.split('&').filter((part) => part.length > 0);
  if (rawParams.length === 0) return 'none-or-harmless';

  const entries: { readonly key: string; readonly value: string }[] = rawParams.map((part) => {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) return { key: part.toLowerCase(), value: '' };
    return {
      key: part.slice(0, eqIndex).toLowerCase(),
      value: part.slice(eqIndex + 1).toLowerCase(),
    };
  });

  if (entries.every((entry) => HARMLESS_QUERY_KEYS.has(entry.key))) {
    return 'none-or-harmless';
  }

  const hasVue = entries.some((entry) => entry.key === 'vue');
  const hasScriptType = entries.some((entry) => entry.key === 'type' && entry.value === 'script');
  const hasSrc = entries.some((entry) => entry.key === 'src' && entry.value !== 'false');
  const isJsTsBase = JS_TS_FILE_PATTERN.test(basePath) && !VUE_FILE_PATTERN.test(basePath);

  if (
    hasVue &&
    hasScriptType &&
    hasSrc &&
    isJsTsBase &&
    entries.every((entry) => VUE_EXTERNAL_SCRIPT_ALLOWED_KEYS.has(entry.key) || entry.key.startsWith('lang.'))
  ) {
    return 'vue-external-script';
  }

  if (
    entries.some((entry) => COMPILE_SUBBLOCK_QUERY_KEYS.has(entry.key) || entry.key.startsWith('lang.')) ||
    VUE_FILE_PATTERN.test(basePath)
  ) {
    return 'compile-subblock';
  }

  return 'other';
};

/** Decode a local `file://` URL to a local filesystem path; rejects remote hosts and malformed URLs. */
const decodeLocalFileUrl = (value: string): string | undefined => {
  try {
    const url = new URL(value);
    if (url.protocol.toLowerCase() !== 'file:') return undefined;
    if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') return undefined;
    return fileURLToPath(url);
  } catch {
    return undefined;
  }
};

const isAbsoluteLocalPath = (value: string): boolean => {
  return value.startsWith('/') || WINDOWS_DRIVE_PATTERN.test(value);
};

const isNonFileUriScheme = (value: string): boolean => {
  if (WINDOWS_DRIVE_PATTERN.test(value)) return false;
  if (/^file:/i.test(value)) return false;
  return REMOTE_SCHEME_PATTERN.test(value) || value.startsWith('//');
};

/**
 * Parse a Vite/Rollup module ID into a normalized local, virtual, or remote identity.
 * Never performs file content reads or network requests.
 */
export const parseModuleIdentity = (
  rawId: string,
  projectRootRaw: string,
  projectRootReal: string,
): ParsedModuleIdentity => {
  if (rawId.startsWith('\0')) {
    const withoutNull = rawId.replace(/^\0+/, '');
    const { base, query } = splitBaseAndQuery(withoutNull);
    return {
      basePath: base,
      dedupKey: `virtual:${base}`,
      isJsTs: JS_TS_FILE_PATTERN.test(base),
      isVue: VUE_FILE_PATTERN.test(base),
      kind: 'virtual',
      queryKind: classifyQuery(query, base),
    };
  }

  const { base, query } = splitBaseAndQuery(rawId);

  if (/^virtual:/i.test(base)) {
    return {
      basePath: base,
      dedupKey: `virtual:${base}`,
      isJsTs: JS_TS_FILE_PATTERN.test(base),
      isVue: VUE_FILE_PATTERN.test(base),
      kind: 'virtual',
      queryKind: classifyQuery(query, base),
    };
  }

  if (/^file:/i.test(base)) {
    const decoded = decodeLocalFileUrl(base);
    if (!decoded) {
      return {
        basePath: base,
        dedupKey: `remote:${base}`,
        isJsTs: false,
        isVue: false,
        kind: 'remote',
        queryKind: classifyQuery(query, base),
      };
    }
    const rawCleanPath = normalizeFsPath(resolve(decoded));
    const realPath = safeRealpath(decoded);
    return {
      basePath: rawCleanPath,
      dedupKey: realPath,
      isJsTs: JS_TS_FILE_PATTERN.test(realPath),
      isVue: VUE_FILE_PATTERN.test(realPath),
      kind: 'local',
      queryKind: classifyQuery(query, realPath),
      rawCleanPath,
      realPath,
    };
  }

  if (isNonFileUriScheme(base)) {
    return {
      basePath: base,
      dedupKey: `remote:${base}`,
      isJsTs: false,
      isVue: false,
      kind: 'remote',
      queryKind: classifyQuery(query, base),
    };
  }

  const resolvedRaw = isAbsoluteLocalPath(base) ? resolve(base) : resolve(projectRootRaw, base);
  const rawCleanPath = normalizeFsPath(resolvedRaw);
  const realPath = safeRealpath(isAbsoluteLocalPath(base) ? base : resolve(projectRootReal, base));
  return {
    basePath: rawCleanPath,
    dedupKey: realPath,
    isJsTs: JS_TS_FILE_PATTERN.test(realPath),
    isVue: VUE_FILE_PATTERN.test(realPath),
    kind: 'local',
    queryKind: classifyQuery(query, realPath),
    rawCleanPath,
    realPath,
  };
};

const extractSafeLeaf = (rawPath: string): string => {
  const cleaned = stripControlChars(normalizePath(rawPath));
  const parts = cleaned.split('/').filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  const leaf = parts.at(-1) ?? '';
  if (!leaf || WINDOWS_DRIVE_PATTERN.test(`${leaf}/`) || leaf.includes('://')) return 'unknown';
  return leaf;
};

const formatSafeVirtualPath = (basePath: string): string => {
  const cleaned = stripControlChars(normalizePath(basePath)).replace(/^\/+/, '');
  if (!cleaned) return 'unknown';
  if (/^virtual:/i.test(cleaned)) {
    const rest = cleaned.slice('virtual:'.length);
    if (
      rest.length > 0 &&
      !rest.startsWith('/') &&
      !rest.includes('..') &&
      !WINDOWS_DRIVE_PATTERN.test(rest) &&
      !rest.includes('://')
    ) {
      return `virtual:${rest}`;
    }
    return extractSafeLeaf(rest);
  }
  return extractSafeLeaf(cleaned);
};

const formatSafeRemoteLeaf = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return extractSafeLeaf(parsed.pathname);
  } catch {
    return extractSafeLeaf(rawUrl);
  }
};

/**
 * Format a safe filename for log prefixes (`[tagPrefix <displayPath>...]`).
 * Inside project root: keeps `dir/index.<ext>` for index files and basename otherwise.
 * Outside project root (including `index.vue`): keeps only the sanitized leaf filename.
 */
export const formatSafeDisplayFilename = (identity: ParsedModuleIdentity, projectRootReal: string): string => {
  if (identity.kind === 'virtual') return formatSafeVirtualPath(identity.basePath);
  if (identity.kind === 'remote') return formatSafeRemoteLeaf(identity.basePath);
  if (!identity.realPath) return 'unknown';

  const rel = normalizePath(relative(projectRootReal, identity.realPath));
  const insideRoot = rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
  if (!insideRoot) {
    return extractSafeLeaf(identity.realPath);
  }

  const parts = stripControlChars(rel)
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  const filename = parts.at(-1);
  if (!filename) return 'unknown';
  if (INDEX_ENTRY_FILENAME_PATTERN.test(filename) && parts.length >= 2) {
    return parts.slice(-2).join('/');
  }
  return filename;
};

/**
 * Format a safe project-relative path for Vite warning logs.
 * Never leaks absolute machine paths, drive letters, parent directories outside root, URLs, or control chars.
 */
const formatSafeWarningPath = (identity: ParsedModuleIdentity, projectRootReal: string): string => {
  if (identity.kind === 'virtual') return formatSafeVirtualPath(identity.basePath);
  if (identity.kind === 'remote') return formatSafeRemoteLeaf(identity.basePath);
  if (!identity.realPath) return 'unknown';

  const rel = normalizePath(relative(projectRootReal, identity.realPath));
  const insideRoot = rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
  if (!insideRoot) {
    return extractSafeLeaf(identity.realPath);
  }

  const safeSegments = stripControlChars(rel)
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  if (safeSegments.length === 0) return 'unknown';
  const candidate = safeSegments.join('/');
  if (candidate.startsWith('/') || WINDOWS_DRIVE_PATTERN.test(candidate) || candidate.includes('://')) {
    return extractSafeLeaf(candidate);
  }
  return candidate;
};

/**
 * Track per-file per-build deduplicated warnings via the Vite logger.
 * State resets on `configResolved` and `buildStart` (in dev, each file warns at most once per session).
 */
export const createUnverifiedWarningTracker = (initialProjectRoot: string) => {
  const warnedFiles = new Set<string>();
  let projectRootReal = safeRealpath(initialProjectRoot);
  let logger: SafeWarningLogger | undefined;

  return {
    setProjectRoot(root: string): void {
      projectRootReal = safeRealpath(root);
    },
    configure(root: string, resolvedLogger?: SafeWarningLogger): void {
      projectRootReal = safeRealpath(root);
      logger = resolvedLogger;
      warnedFiles.clear();
    },
    reset(): void {
      warnedFiles.clear();
    },
    warnOnce(identity: ParsedModuleIdentity): void {
      if (warnedFiles.has(identity.dedupKey)) return;
      warnedFiles.add(identity.dedupKey);
      const safePath = formatSafeWarningPath(identity, projectRootReal);
      const message = `[logline] Original source locations could not be verified for ${safePath}. Unverified logs from this file will display filenames only.`;
      try {
        logger?.warn?.(message);
      } catch {
        // Ignore logger errors so logging never breaks compilation.
      }
    },
  };
};

type ExtractedExternalSourceMap =
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' }
  | {
      readonly status: 'ready';
      readonly rawSourceMap: RawSourceMap;
      readonly rawContents?: readonly (string | null)[];
    };

/**
 * Copy and validate all properties and array elements from an untrusted external sourcemap object.
 * Isolates throwing property/index getters and proxies at the external boundary.
 */
const readExternalSourceMap = (getRawMap: () => unknown): ExtractedExternalSourceMap => {
  let raw: unknown;
  try {
    raw = getRawMap();
  } catch {
    return { status: 'invalid' };
  }

  if (raw === null || raw === undefined) return { status: 'missing' };

  try {
    if (typeof raw !== 'object' || Array.isArray(raw)) return { status: 'invalid' };
    const record = raw as Record<string, unknown>;
    const mappings = record.mappings;
    const version = record.version;
    const sources = record.sources;
    const names = record.names;
    const sourcesContent = record.sourcesContent;
    const file = record.file;
    const sourceRoot = record.sourceRoot;

    if (typeof mappings !== 'string') return { status: 'invalid' };

    // Handle Rollup/Vite bare empty placeholder maps `{ mappings: '' }`.
    if (
      mappings === '' &&
      version === undefined &&
      sources === undefined &&
      names === undefined &&
      sourcesContent === undefined
    ) {
      return { status: 'missing' };
    }

    if (version !== 3 && version !== '3') return { status: 'invalid' };
    if (!Array.isArray(sources)) return { status: 'invalid' };
    const copiedSources: string[] = [];
    for (let index = 0; index < sources.length; index++) {
      const entry: unknown = sources[index];
      if (typeof entry !== 'string') return { status: 'invalid' };
      copiedSources.push(entry);
    }

    const copiedNames: string[] = [];
    if (names !== undefined) {
      if (!Array.isArray(names)) return { status: 'invalid' };
      for (let index = 0; index < names.length; index++) {
        const entry: unknown = names[index];
        if (typeof entry !== 'string') return { status: 'invalid' };
        copiedNames.push(entry);
      }
    }

    if (file !== undefined && file !== null && typeof file !== 'string') return { status: 'invalid' };
    if (sourceRoot !== undefined && sourceRoot !== null && typeof sourceRoot !== 'string') return { status: 'invalid' };

    let rawContents: (string | null)[] | undefined;
    if (sourcesContent !== undefined && sourcesContent !== null) {
      if (!Array.isArray(sourcesContent)) return { status: 'invalid' };
      rawContents = [];
      for (let index = 0; index < sourcesContent.length; index++) {
        const item: unknown = sourcesContent[index];
        if (typeof item === 'string') {
          rawContents.push(item);
        } else if (item === null || item === undefined) {
          rawContents.push(null);
        } else {
          return { status: 'invalid' };
        }
      }
    }

    if (mappings === '') return { status: 'missing' };

    return {
      rawContents,
      rawSourceMap: {
        ...(typeof file === 'string' ? { file } : {}),
        mappings,
        names: copiedNames,
        ...(typeof sourceRoot === 'string' ? { sourceRoot } : {}),
        sources: copiedSources,
        version: '3',
      },
      status: 'ready',
    };
  } catch {
    return { status: 'invalid' };
  }
};

/**
 * Safely invoke, validate, normalize, and wrap an external combined sourcemap.
 * Pre-associates `consumer.sources[i]` with raw `sourcesContent[i]` without losing `null` vs `''`
 * and flags normalized duplicate sources with conflicting content.
 */
export const loadCombinedSourcemap = (getRawMap: () => unknown): LoadedSourceMap => {
  const extracted = readExternalSourceMap(getRawMap);
  if (extracted.status !== 'ready') return { status: extracted.status };

  const { rawSourceMap, rawContents } = extracted;

  let consumer: SourceMapConsumer;
  let consumerSources: readonly string[];
  try {
    consumer = new SourceMapConsumer(rawSourceMap);
    consumerSources = consumer.sources;
  } catch {
    return { status: 'invalid' };
  }

  if (!Array.isArray(consumerSources) || consumerSources.length !== rawSourceMap.sources.length) {
    return { status: 'invalid' };
  }

  const contentByConsumerSource = new Map<string, SourceContentEntry>();
  for (let index = 0; index < consumerSources.length; index++) {
    const key = consumerSources[index];
    const rawItem = rawContents && index < rawContents.length ? rawContents[index] : null;
    const entry: SourceContentEntry =
      typeof rawItem === 'string' ? { content: rawItem, kind: 'present' } : { kind: 'missing' };
    const existing = contentByConsumerSource.get(key);
    if (!existing) {
      contentByConsumerSource.set(key, entry);
    } else if (existing.kind === 'conflict') {
      continue;
    } else if (existing.kind === 'present' && entry.kind === 'present' && existing.content === entry.content) {
      continue;
    } else if (existing.kind === 'missing' && entry.kind === 'missing') {
      continue;
    } else {
      contentByConsumerSource.set(key, { kind: 'conflict' });
    }
  }

  return {
    consumer,
    contentByConsumerSource,
    status: 'valid',
  };
};

/**
 * Scan the consumer at most once per transform via `eachMapping` (never calling reverse APIs),
 * deduplicating each generated column into a sorted per-line array for O(log S) lookup.
 */
const indexGeneratedLineSegments = (
  consumer: SourceMapConsumer,
  targetGeneratedLines: ReadonlySet<number>,
): ReadonlyMap<number, readonly IndexedColumnEntry[]> | undefined => {
  const entriesByLine = new Map<number, IndexedColumnEntry[]>();
  try {
    consumer.eachMapping(
      (item) => {
        if (!targetGeneratedLines.has(item.generatedLine)) return;
        let list = entriesByLine.get(item.generatedLine);
        if (!list) {
          list = [];
          entriesByLine.set(item.generatedLine, list);
        }

        const nextEntry: IndexedColumnEntry =
          item.source !== null &&
          typeof item.originalLine === 'number' &&
          typeof item.originalColumn === 'number' &&
          item.originalLine >= 1 &&
          item.originalColumn >= 0
            ? {
                generatedColumn: item.generatedColumn,
                originalColumn: item.originalColumn,
                originalLine: item.originalLine,
                source: item.source,
                valid: true,
              }
            : { generatedColumn: item.generatedColumn, valid: false };

        const last = list.at(-1);
        if (last && last.generatedColumn === nextEntry.generatedColumn) {
          if (!last.valid) return;
          if (
            !nextEntry.valid ||
            last.source !== nextEntry.source ||
            last.originalLine !== nextEntry.originalLine ||
            last.originalColumn !== nextEntry.originalColumn
          ) {
            list[list.length - 1] = { generatedColumn: nextEntry.generatedColumn, valid: false };
          }
          return;
        }

        list.push(nextEntry);
      },
      undefined,
      SourceMapConsumer.GENERATED_ORDER,
    );
  } catch {
    return undefined;
  }
  return entriesByLine;
};

type SegmentMatch =
  | {
      readonly ok: true;
      readonly source: string;
      readonly originalLine: number;
      readonly originalColumn: number;
    }
  | { readonly ok: false };

/**
 * Binary-search a call's generated coordinate against sorted per-column entries on its line.
 * Accepts exact matches or segments followed exclusively by indentation whitespace.
 * Rejects GLB cross-token borrowing, explicit unmapped segments, and conflicting segments.
 */
const matchGeneratedSegment = (
  entriesByLine: ReadonlyMap<number, readonly IndexedColumnEntry[]>,
  generatedLine: number,
  generatedColumn: number,
  generatedLineText: string,
): SegmentMatch => {
  if (generatedColumn < 0 || generatedColumn > generatedLineText.length) return { ok: false };
  const lineEntries = entriesByLine.get(generatedLine);
  if (!lineEntries || lineEntries.length === 0) return { ok: false };

  let low = 0;
  let high = lineEntries.length - 1;
  let bestIndex = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineEntries[mid].generatedColumn <= generatedColumn) {
      bestIndex = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (bestIndex < 0) return { ok: false };

  const entry = lineEntries[bestIndex];
  if (!entry.valid) return { ok: false };

  if (entry.generatedColumn === generatedColumn) {
    return {
      ok: true,
      originalColumn: entry.originalColumn,
      originalLine: entry.originalLine,
      source: entry.source,
    };
  }

  const gap = generatedLineText.slice(entry.generatedColumn, generatedColumn);
  if (gap.length > 0 && /^\s*$/.test(gap)) {
    return {
      ok: true,
      originalColumn: entry.originalColumn,
      originalLine: entry.originalLine,
      source: entry.source,
    };
  }

  return { ok: false };
};

interface ParsedMappedSource {
  readonly localBase: string;
  readonly queryKind: QueryKind;
}

const parseMappedSource = (mappedSource: string): ParsedMappedSource | undefined => {
  if (!mappedSource || mappedSource.startsWith('\0')) return undefined;
  const { base, query } = splitBaseAndQuery(mappedSource);
  if (!base || /^virtual:/i.test(base)) return undefined;

  let localBase: string;
  if (/^file:/i.test(base)) {
    const decoded = decodeLocalFileUrl(base);
    if (!decoded) return undefined;
    localBase = normalizeFsPath(decoded);
  } else if (isNonFileUriScheme(base)) {
    return undefined;
  } else {
    localBase = normalizePath(base);
  }

  const queryKind = classifyQuery(query, localBase);
  if (queryKind !== 'none-or-harmless' && queryKind !== 'vue-external-script') {
    return undefined;
  }

  return { localBase, queryKind };
};

/**
 * Create a single-transform verifier for application code when `sourcemapRetrack` is enabled.
 * All file reads, SFC scans, AST parses, and `eachMapping` scans are scoped to this transform.
 */
export const createApplicationSourceVerifier = (params: {
  readonly code: string;
  readonly id: string;
  readonly projectRootRaw: string;
  readonly projectRootReal: string;
  readonly includeFunctionName: boolean;
  readonly getRawSourcemap: () => unknown;
  readonly targetGeneratedLines: ReadonlySet<number>;
}) => {
  const { code, id, projectRootRaw, projectRootReal, includeFunctionName, getRawSourcemap, targetGeneratedLines } =
    params;
  const currentIdentity = parseModuleIdentity(id, projectRootRaw, projectRootReal);
  const currentDisplayPath = formatSafeDisplayFilename(currentIdentity, projectRootReal);
  const normalizedCode = normalizeSourceText(code);
  const rawCodeLines = splitRawLines(code);

  const diskNormalizedCache = new Map<string, NormalizedSourceText | null>();
  const embeddedNormalizedCache = new Map<string, NormalizedSourceText>();
  const analyzedDocCache = new Map<string, AnalyzedSourceDocument>();
  let allowedTargetsCache: readonly AllowedTarget[] | undefined;

  const getAnalyzedDocument = (normalizedText: string, isVue: boolean, sourcePath: string): AnalyzedSourceDocument => {
    const mode = isVue ? 'v' : path.extname(sourcePath).toLowerCase();
    const cacheKey = `${mode}:${normalizedText}`;
    let cached = analyzedDocCache.get(cacheKey);
    if (!cached) {
      cached = createAnalyzedSourceDocument(normalizedText, isVue, sourcePath);
      analyzedDocCache.set(cacheKey, cached);
    }
    return cached;
  };

  const readPhysicalNormalized = (realPath: string): NormalizedSourceText | null => {
    const cached = diskNormalizedCache.get(realPath);
    if (cached !== undefined) return cached;
    let raw: string;
    try {
      const stats = statSync(realPath);
      if (!stats.isFile()) {
        diskNormalizedCache.set(realPath, null);
        return null;
      }
      raw = readFileSync(realPath, 'utf8');
    } catch {
      diskNormalizedCache.set(realPath, null);
      return null;
    }
    const normalized = normalizeSourceText(raw);
    diskNormalizedCache.set(realPath, normalized);
    return normalized;
  };

  const getEmbeddedNormalized = (sourceKey: string, rawContent: string): NormalizedSourceText => {
    let cached = embeddedNormalizedCache.get(sourceKey);
    if (!cached) {
      cached = normalizeSourceText(rawContent);
      embeddedNormalizedCache.set(sourceKey, cached);
    }
    return cached;
  };

  const getAllowedTargets = (): readonly AllowedTarget[] => {
    if (allowedTargetsCache) return allowedTargetsCache;
    if (currentIdentity.kind !== 'local' || !currentIdentity.realPath || !currentIdentity.rawCleanPath) {
      allowedTargetsCache = [];
      return allowedTargetsCache;
    }

    const targets: AllowedTarget[] = [
      {
        identity: currentIdentity,
        isVue: currentIdentity.isVue,
        kind: 'current',
        rawCleanPath: currentIdentity.rawCleanPath,
        realPath: currentIdentity.realPath,
      },
    ];

    if (currentIdentity.isVue) {
      const diskNormalized = readPhysicalNormalized(currentIdentity.realPath);
      const diskDoc = diskNormalized
        ? getAnalyzedDocument(diskNormalized.text, true, currentIdentity.realPath)
        : undefined;
      if (diskDoc?.isValidStructure && diskDoc.explicitScriptSrcs.length > 0) {
        const seenPaths = new Set<string>([currentIdentity.realPath]);
        const componentDir = dirname(currentIdentity.realPath);
        for (const rawSrc of diskDoc.explicitScriptSrcs) {
          if (rawSrc.startsWith('\0') || /^virtual:/i.test(rawSrc) || isNonFileUriScheme(rawSrc)) continue;
          const { base: cleanSrc } = splitBaseAndQuery(rawSrc);
          if (!cleanSrc || !JS_TS_FILE_PATTERN.test(cleanSrc) || VUE_FILE_PATTERN.test(cleanSrc)) continue;
          const resolvedScript = cleanSrc.startsWith('/')
            ? resolve(projectRootReal, `.${cleanSrc}`)
            : resolve(componentDir, cleanSrc);
          let isRegularFile = false;
          try {
            isRegularFile = statSync(resolvedScript).isFile();
          } catch {
            isRegularFile = false;
          }
          if (!isRegularFile) continue;
          const scriptRealPath = safeRealpath(resolvedScript);
          if (!isPathInsideRoot(scriptRealPath, projectRootReal)) continue;
          if (seenPaths.has(scriptRealPath)) continue;
          seenPaths.add(scriptRealPath);
          const scriptIdentity = parseModuleIdentity(scriptRealPath, projectRootRaw, projectRootReal);
          targets.push({
            identity: scriptIdentity,
            isVue: false,
            kind: 'explicit-script-src',
            rawCleanPath: normalizeFsPath(resolvedScript),
            realPath: scriptRealPath,
          });
        }
      }
    }

    allowedTargetsCache = targets;
    return targets;
  };

  const matchAllowedTarget = (mappedSource: string): AllowedTarget | undefined => {
    const parsed = parseMappedSource(mappedSource);
    if (!parsed) return undefined;
    const targets = getAllowedTargets();
    if (targets.length === 0) return undefined;

    const currentTarget = targets[0];
    const currentDirReal = dirname(currentTarget.realPath);
    const currentDirRaw = dirname(currentTarget.rawCleanPath);

    const matchesTarget = (target: AllowedTarget): boolean => {
      if (parsed.queryKind === 'vue-external-script' && target.isVue) return false;
      if (isAbsoluteLocalPath(parsed.localBase)) {
        const normalizedAbs = normalizeFsPath(resolve(parsed.localBase));
        if (normalizedAbs === target.realPath || normalizedAbs === target.rawCleanPath) return true;
        if (projectRootRaw !== projectRootReal && normalizedAbs.startsWith(`${projectRootRaw}/`)) {
          if (`${projectRootReal}${normalizedAbs.slice(projectRootRaw.length)}` === target.realPath) return true;
        }
        if (currentDirRaw !== currentDirReal && normalizedAbs.startsWith(`${currentDirRaw}/`)) {
          if (`${currentDirReal}${normalizedAbs.slice(currentDirRaw.length)}` === target.realPath) return true;
        }
        return false;
      }

      const candidates = [
        normalizeFsPath(resolve(currentDirReal, parsed.localBase)),
        normalizeFsPath(resolve(currentDirRaw, parsed.localBase)),
        normalizeFsPath(resolve(projectRootReal, parsed.localBase)),
        normalizeFsPath(resolve(projectRootRaw, parsed.localBase)),
      ];
      return candidates.some((candidate) => candidate === target.realPath || candidate === target.rawCleanPath);
    };

    const matched = targets.filter(matchesTarget);
    return matched.length === 1 ? matched[0] : undefined;
  };

  // Load sourcemap once and run at most one eachMapping scan for all pending calls.
  const loadedMap = loadCombinedSourcemap(getRawSourcemap);
  let effectiveMapStatus: LoadedSourceMap['status'] = loadedMap.status;
  let entriesByLine: ReadonlyMap<number, readonly IndexedColumnEntry[]> | undefined;
  if (loadedMap.status === 'valid' && loadedMap.consumer) {
    entriesByLine = indexGeneratedLineSegments(loadedMap.consumer, targetGeneratedLines);
    if (!entriesByLine) {
      effectiveMapStatus = 'invalid';
    }
  }

  let directPhysicalCache: boolean | undefined;
  const canTrustDirectPhysicalSource = (): boolean => {
    if (directPhysicalCache !== undefined) return directPhysicalCache;
    if (currentIdentity.kind !== 'local' || !currentIdentity.realPath) {
      directPhysicalCache = false;
      return false;
    }
    if (currentIdentity.isVue || !currentIdentity.isJsTs) {
      directPhysicalCache = false;
      return false;
    }
    const allowedQuery =
      currentIdentity.queryKind === 'none-or-harmless' ||
      (currentIdentity.queryKind === 'vue-external-script' && effectiveMapStatus === 'missing');
    if (!allowedQuery) {
      directPhysicalCache = false;
      return false;
    }
    const diskNormalized = readPhysicalNormalized(currentIdentity.realPath);
    directPhysicalCache = Boolean(diskNormalized && diskNormalized.text === normalizedCode.text);
    return directPhysicalCache;
  };

  const verifyCall = (call: PendingCallCoordinate): VerifiedLocationResult => {
    const unverified: VerifiedLocationResult = {
      displayPath: currentDisplayPath,
      kind: 'unverified',
    };

    if (effectiveMapStatus === 'valid' && entriesByLine && loadedMap.contentByConsumerSource) {
      const generatedLineText = rawCodeLines[call.generatedLine - 1] ?? '';
      const segMatch = matchGeneratedSegment(
        entriesByLine,
        call.generatedLine,
        call.generatedColumn,
        generatedLineText,
      );
      if (!segMatch.ok) return unverified;

      const contentEntry = loadedMap.contentByConsumerSource.get(segMatch.source);
      if (!contentEntry || contentEntry.kind === 'conflict') return unverified;

      const target = matchAllowedTarget(segMatch.source);
      if (!target) return unverified;

      let embeddedNormalized: NormalizedSourceText | undefined;
      let embeddedCall: OriginalCallInfo | undefined;
      let canonicalColumn = segMatch.originalColumn;

      if (contentEntry.kind === 'present') {
        embeddedNormalized = getEmbeddedNormalized(segMatch.source, contentEntry.content);
        if (segMatch.originalLine === 1 && embeddedNormalized.hasBom) {
          canonicalColumn = segMatch.originalColumn - 1;
        }
        if (canonicalColumn < 0) return unverified;

        const embeddedDoc = getAnalyzedDocument(embeddedNormalized.text, target.isVue, target.realPath);
        if (!embeddedDoc.isValidStructure) return unverified;

        embeddedCall = embeddedDoc.findCallAt(segMatch.originalLine, canonicalColumn);
        if (!embeddedCall || embeddedCall.level !== call.level) return unverified;
      }

      const diskNormalized = readPhysicalNormalized(target.realPath);
      let verifiedCall: OriginalCallInfo | undefined;

      if (diskNormalized) {
        if (embeddedNormalized && embeddedCall && diskNormalized.text === embeddedNormalized.text) {
          // Reuse the already-verified AST result when disk and embedded source match after normalization.
          verifiedCall = embeddedCall;
        } else {
          const diskDoc = getAnalyzedDocument(diskNormalized.text, target.isVue, target.realPath);
          if (!diskDoc.isValidStructure) return unverified;
          const diskCall = diskDoc.findCallAt(segMatch.originalLine, canonicalColumn);
          if (!diskCall || diskCall.level !== call.level) return unverified;
          if (target.isVue && embeddedCall && diskCall.isSetupScript !== embeddedCall.isSetupScript) {
            return unverified;
          }
          verifiedCall = diskCall;
        }
      } else {
        // Without a readable physical file, never accept missing content or unverified non-Vue identity maps.
        if (contentEntry.kind === 'missing' || !embeddedNormalized || !embeddedCall) return unverified;
        if (target.kind === 'explicit-script-src') return unverified;
        if (!target.isVue && embeddedNormalized.text === normalizedCode.text) return unverified;
        verifiedCall = embeddedCall;
      }

      const displayPath =
        target.kind === 'current' ? currentDisplayPath : formatSafeDisplayFilename(target.identity, projectRootReal);

      return {
        column: canonicalColumn,
        displayPath,
        functionName: includeFunctionName ? verifiedCall.functionName : undefined,
        kind: 'verified',
        line: segMatch.originalLine,
      };
    }

    // Independently verified unchanged local JS/TS source retains its current AST location when maps are missing or invalid.
    if (canTrustDirectPhysicalSource()) {
      const canonicalColumn =
        call.generatedLine === 1 && normalizedCode.hasBom ? call.generatedColumn - 1 : call.generatedColumn;
      if (canonicalColumn >= 0) {
        return {
          column: canonicalColumn,
          displayPath: currentDisplayPath,
          functionName: includeFunctionName ? call.compiledFunctionName : undefined,
          kind: 'verified',
          line: call.generatedLine,
        };
      }
    }

    return unverified;
  };

  return {
    identity: currentIdentity,
    verifyCall,
  };
};
