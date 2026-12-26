import MagicString from 'magic-string';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { SourceMapGenerator, type RawSourceMap } from 'source-map-js';
import { build as viteBuild, type Logger, type Plugin, type ResolvedConfig, type UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loglineVitePlugin, type LoglineVitePluginOptions } from './vite-plugin';

const buildSpies = vi.hoisted(() => ({ esbuildBuildCalls: 0, viteBuildCalls: 0 }));

vi.mock(import('esbuild'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    build: (...args: Parameters<typeof actual.build>) => {
      buildSpies.esbuildBuildCalls += 1;
      return actual.build(...args);
    },
  };
});

vi.mock(import('vite'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    build: (...args: Parameters<typeof actual.build>) => {
      buildSpies.viteBuildCalls += 1;
      return actual.build(...args);
    },
  };
});

interface RollupChunk {
  readonly code: string;
  readonly isEntry: boolean;
  readonly type: 'chunk';
}

interface RollupWatcherLike {
  close: () => Promise<void>;
  on: (event: 'event', listener: (payload: { code: string; error?: unknown }) => void) => unknown;
  off?: (event: 'event', listener: (payload: { code: string; error?: unknown }) => void) => unknown;
  removeListener?: (event: 'event', listener: (payload: { code: string; error?: unknown }) => void) => unknown;
}

interface TempProject {
  readonly root: string;
  readonly srcDir: string;
  write: (relPath: string, content: string) => string;
}

const temporaryDirectories: string[] = [];
const activeWatchers: RollupWatcherLike[] = [];

const normalizeSlashes = (value: string): string => value.replace(/\\/g, '/');

const createTempProject = (prefix = 'logline-build-test-'): TempProject => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporaryDirectories.push(root);
  const srcDir = join(root, 'src');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo-app', private: true, type: 'module' }));
  return {
    root,
    srcDir,
    write(relPath: string, content: string): string {
      const target = join(root, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
      return target;
    },
  };
};

const createCaptureLogger = () => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    clearScreen: () => undefined,
    error: (msg) => {
      errors.push(msg);
    },
    hasErrorLogged: () => errors.length > 0,
    hasWarned: false,
    info: () => undefined,
    warn: (msg) => {
      logger.hasWarned = true;
      warnings.push(msg);
    },
    warnOnce: () => {
      logger.hasWarned = true;
    },
  };
  return { errors, logger, warnings };
};

const findPlugin = (result: Plugin | Plugin[], name: string): Plugin => {
  const plugins = Array.isArray(result) ? result : [result];
  const plugin = plugins.find((candidate) => candidate.name === name);
  if (!plugin) throw new Error(`Vite plugin not found: ${name}`);
  return plugin;
};

const invokeHook = async (hook: unknown, thisArg: object, args: readonly unknown[]): Promise<unknown> => {
  if (typeof hook === 'function') return Reflect.apply(hook, thisArg, args);
  if (hook && typeof hook === 'object' && 'handler' in hook && typeof hook.handler === 'function') {
    return Reflect.apply(hook.handler, thisArg, args);
  }
  return undefined;
};

const readEntryChunkCode = (result: unknown): string => {
  const outputs = Array.isArray(result) ? result : [result];
  const chunks: RollupChunk[] = [];
  for (const item of outputs) {
    if (!item || typeof item !== 'object' || !('output' in item) || !Array.isArray(item.output)) continue;
    for (const entry of item.output) {
      if (entry && typeof entry === 'object' && entry.type === 'chunk') chunks.push(entry as RollupChunk);
    }
  }
  const entry = chunks.find((chunk) => chunk.isEntry) ?? chunks[0];
  if (!entry) throw new Error('Expected at least one output chunk from Vite build');
  return entry.code;
};

const listFilesRecursive = (dir: string, baseDir = dir): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? listFilesRecursive(full, baseDir) : [normalizeSlashes(relative(baseDir, full))];
    })
    .sort();

const createSfcSource = (message = 'hello'): string =>
  ['<script setup lang="ts">', "import { LOG } from 'logline';", '', `LOG('${message}');`, '</script>', ''].join('\n');

const createShiftedIntermediate = (message = 'hello'): string =>
  [
    "import { LOG } from 'logline';",
    'export default {',
    '  setup() {',
    '    // generated initialization',
    '    const generated = true;',
    '    void generated;',
    `    LOG('${message}');`,
    '  }',
    '};',
    '',
  ].join('\n');

const toViteSourceMap = (generator: SourceMapGenerator): Omit<RawSourceMap, 'version'> & { version: number } => {
  const raw = generator.toJSON();
  return { ...raw, version: Number(raw.version) };
};

const buildExactMap = (code: string, sourceId: string, sourceContent: string, fileId?: string) => {
  const generator = new SourceMapGenerator({ file: fileId });
  code.split('\n').forEach((line, index) => {
    for (let column = 0; column <= line.length; column += 1) {
      generator.addMapping({
        generated: { column, line: index + 1 },
        original: { column, line: index + 1 },
        source: sourceId,
      });
    }
  });
  generator.setSourceContent(sourceId, sourceContent);
  return toViteSourceMap(generator);
};

/** Mirror @vitejs/plugin-vue sparse mappings: segment at column 0 followed by indentation before the call. */
const buildLeadingIndentSfcMap = (
  generatedCode: string,
  originalSfc: string,
  sourceId: string,
  callLineInGenerated: number,
  callLineInOriginal: number,
) => {
  const generator = new SourceMapGenerator({ file: sourceId });
  generator.addMapping({ generated: { column: 0, line: 1 }, original: { column: 0, line: 2 }, source: sourceId });
  generator.addMapping({
    generated: { column: 0, line: callLineInGenerated },
    original: { column: 0, line: callLineInOriginal },
    source: sourceId,
  });
  const argStart = (generatedCode.split('\n')[callLineInGenerated - 1] ?? '').indexOf('(');
  if (argStart > 0) {
    generator.addMapping({
      generated: { column: argStart, line: callLineInGenerated },
      original: { column: Math.max(0, argStart - 4), line: callLineInOriginal },
      source: sourceId,
    });
  }
  generator.setSourceContent(sourceId, originalSfc);
  return toViteSourceMap(generator);
};

const createBrokenQuerySfcPlugin = (targetPath: string, message = 'hello'): Plugin => ({
  enforce: 'pre',
  name: 'fixture-broken-query-sfc',
  transform(code, id) {
    const cleanId = id.replace(/[?#].*$/, '');
    if (normalizeSlashes(cleanId) !== normalizeSlashes(targetPath) || !code.includes('<script')) return undefined;
    const intermediate = createShiftedIntermediate(message);
    return {
      code: intermediate,
      map: buildExactMap(intermediate, `${targetPath}?vue&type=script&setup=true&lang.ts`, intermediate, id),
    };
  },
});

const createCountObserverPlugin = () => {
  const counts = { buildStart: 0, closeBundle: 0, generateBundle: 0 };
  const plugin: Plugin = {
    name: 'fixture-build-counter',
    buildStart() {
      counts.buildStart += 1;
    },
    closeBundle() {
      counts.closeBundle += 1;
    },
    generateBundle() {
      counts.generateBundle += 1;
    },
  };
  return { counts, plugin };
};

const runBuild = async (params: {
  readonly build?: UserConfig['build'];
  readonly entryFile: string;
  readonly ignoreUnusedExternalImport?: boolean;
  readonly logger?: Logger;
  readonly plugins: NonNullable<UserConfig['plugins']>;
  readonly resolve?: UserConfig['resolve'];
  readonly root: string;
}) => {
  const { build, entryFile, ignoreUnusedExternalImport, logger, plugins, resolve, root } = params;
  return viteBuild({
    build: {
      minify: false,
      write: false,
      ...build,
      rollupOptions: {
        external: ['logline'],
        input: build?.lib ? undefined : entryFile,
        onwarn: ignoreUnusedExternalImport
          ? (warning, defaultHandler) => {
              if (warning.code === 'UNUSED_EXTERNAL_IMPORT') return;
              defaultHandler(warning);
            }
          : undefined,
        ...build?.rollupOptions,
      },
    },
    configFile: false,
    customLogger: logger,
    logLevel: logger ? undefined : 'silent',
    plugins,
    resolve,
    root,
  });
};

const createSingleSfcFixture = (message = 'hello') => {
  const project = createTempProject();
  const sfcFile = project.write('src/Example.vue', createSfcSource(message));
  const entryFile = project.write('src/main.ts', "import comp from './Example.vue';\ncomp.setup();\n");
  return { entryFile, project, sfcFile };
};

const setupHookHarness = async (
  project: TempProject,
  logger: Pick<Logger, 'info'> & Partial<Pick<Logger, 'warn'>>,
  command: 'build' | 'serve' = 'build',
) => {
  const plugin = findPlugin(loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }), 'logline-pure-strip');
  const resolved = { base: '/', cacheDir: join(project.root, 'node_modules/.vite'), logger, root: project.root };
  await invokeHook(plugin.config, {}, [{ root: project.root }, { command, mode: 'production' }]);
  await invokeHook(plugin.configResolved, {}, [resolved]);
  return { plugin, resolved };
};

const isRollupWatcher = (value: unknown): value is RollupWatcherLike =>
  Boolean(value && typeof value === 'object' && 'on' in value && typeof value.on === 'function' && 'close' in value);

const createWatcherMonitor = (watcher: RollupWatcherLike) => {
  let endCount = 0;
  let lastError: unknown;
  const waiters: Array<{
    reject: (error: unknown) => void;
    resolve: (count: number) => void;
    targetEndCount: number;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const handler = (event: { code: string; error?: unknown }): void => {
    if (event.code === 'ERROR') {
      lastError = event.error ?? new Error('Watcher build failed');
      while (waiters.length > 0) {
        const waiter = waiters.shift()!;
        clearTimeout(waiter.timer);
        waiter.reject(lastError);
      }
      return;
    }
    if (event.code === 'END') {
      endCount += 1;
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        const waiter = waiters[index]!;
        if (endCount >= waiter.targetEndCount) {
          waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(endCount);
        }
      }
    }
  };

  watcher.on('event', handler);
  return {
    waitForEnd(targetEndCount: number, timeoutMs = 15_000): Promise<number> {
      if (lastError) return Promise.reject(lastError);
      if (endCount >= targetEndCount) return Promise.resolve(endCount);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((candidate) => candidate.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for watcher END #${targetEndCount} (current: ${endCount})`));
        }, timeoutMs);
        waiters.push({ reject, resolve, targetEndCount, timer });
      });
    },
    dispose(): void {
      if (typeof watcher.off === 'function') watcher.off('event', handler);
      else if (typeof watcher.removeListener === 'function') watcher.removeListener('event', handler);
      for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
    },
  };
};

afterEach(async () => {
  while (activeWatchers.length > 0) await activeWatchers.pop()!.close();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe('real Vite build source verification and fallback', { timeout: 15_000 }, () => {
  it('degrades broken intermediate query-id map to safe filename and warns once', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          createBrokenQuerySfcPlugin(sfcFile),
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] hello');
    expect(code).not.toContain('Example.vue:7:5');
    expect(code).not.toContain('setup]');
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0]).toContain('src/Example.vue');
    expect(capture.warnings[0]).not.toContain(project.root);
  });

  it('degrades missing upstream map followed by shifted map pointing at clean source', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-missing-map-step',
            transform(_code, id) {
              if (normalizeSlashes(id) !== normalizeSlashes(sfcFile)) return undefined;
              return { code: createShiftedIntermediate('hello'), map: null };
            },
          },
          {
            enforce: 'pre',
            name: 'fixture-reattach-clean-source-map',
            transform(code, id) {
              if (normalizeSlashes(id) !== normalizeSlashes(sfcFile)) return undefined;
              const ms = new MagicString(code);
              ms.prepend('// downstream banner\n');
              return {
                code: ms.toString(),
                map: ms.generateMap({ hires: true, includeContent: true, source: sfcFile }),
              };
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] hello');
    expect(code).not.toMatch(/Example\.vue:[78]:5/);
    expect(code).not.toContain('setup]');
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0]).toContain('src/Example.vue');
  });

  it('preserves trusted complete map with leading-indent segment and emits no warnings', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const originalSfc = createSfcSource('hello');
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-valid-leading-indent-sfc',
            transform(_code, id) {
              if (normalizeSlashes(id) !== normalizeSlashes(sfcFile)) return undefined;
              const intermediate = createShiftedIntermediate('hello');
              return { code: intermediate, map: buildLeadingIndentSfcMap(intermediate, originalSfc, sfcFile, 7, 4) };
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue:4:1] hello');
    expect(code).not.toContain('setup]');
    expect(capture.warnings).toEqual([]);
  });

  it('applies namespace consistently to verified and degraded prefixes', async () => {
    const project = createTempProject();
    const validSfc = createSfcSource('trusted-msg');
    const validFile = project.write('src/Valid.vue', validSfc);
    const brokenFile = project.write('src/Broken.vue', createSfcSource('broken-msg'));
    const entryFile = project.write(
      'src/main.ts',
      "import a from './Valid.vue';\nimport b from './Broken.vue';\na.setup();\nb.setup();\n",
    );
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-mixed-sfc',
            transform(_code, id) {
              const norm = normalizeSlashes(id);
              if (norm === normalizeSlashes(validFile)) {
                const intermediate = createShiftedIntermediate('trusted-msg');
                return { code: intermediate, map: buildLeadingIndentSfcMap(intermediate, validSfc, validFile, 7, 4) };
              }
              if (norm === normalizeSlashes(brokenFile)) {
                const intermediate = createShiftedIntermediate('broken-msg');
                return {
                  code: intermediate,
                  map: buildExactMap(
                    intermediate,
                    `${brokenFile}?vue&type=script&setup=true&lang.ts`,
                    intermediate,
                    id,
                  ),
                };
              }
              return undefined;
            },
          },
          loglineVitePlugin({ logPrefixMacro: { namespace: 'app:trade', sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[app:trade Valid.vue:4:1] trusted-msg');
    expect(code).toContain('[app:trade Broken.vue] broken-msg');
    expect(code).not.toContain('setup]');
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0]).toContain('src/Broken.vue');
  });

  it('preserves coordinates and function names for normal TypeScript Vite builds', async () => {
    const project = createTempProject();
    const entryFile = project.write(
      'src/main.ts',
      [
        "import { LOG } from 'logline';",
        'export function handleSubmit(count: number): void {',
        "  LOG('submitted', count);",
        '}',
        'handleSubmit(1);',
        '',
      ].join('\n'),
    );
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } })],
        root: project.root,
      }),
    );

    expect(code).toContain('[main.ts:3:3 handleSubmit] submitted');
    expect(capture.warnings).toEqual([]);
  });
});

describe('warning deduplication, identity, zero-warning rules, and safe paths', { timeout: 15_000 }, () => {
  it('deduplicates warnings per file across multiple calls, templates, and query variants', async () => {
    const project = createTempProject();
    const sfcFile = project.write('src/Example.vue', createSfcSource('first'));
    const entryFile = project.write(
      'src/main.ts',
      [
        "import a from './Example.vue';",
        "import b from './Example.vue?vue&type=script&setup=true&lang.ts';",
        'a.setup();',
        'b.setup();',
        '',
      ].join('\n'),
    );
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-multi-query-broken-sfc',
            load(id) {
              return normalizeSlashes(id.replace(/[?#].*$/, '')) === normalizeSlashes(sfcFile)
                ? readFileSync(sfcFile, 'utf8')
                : undefined;
            },
            transform(_code, id) {
              if (normalizeSlashes(id.replace(/[?#].*$/, '')) !== normalizeSlashes(sfcFile)) return undefined;
              const tag = id.includes('?') ? 'query-variant' : 'plain-variant';
              const intermediate = [
                "import { LOG } from 'logline';",
                'export default {',
                '  setup() {',
                `    const tag = '${tag}';`,
                "    LOG('string-call');",
                '    LOG(`template-${tag}`);',
                '    LOG(`${tag}-interpolated`);',
                '  }',
                '};',
                '',
              ].join('\n');
              return {
                code: intermediate,
                map: buildExactMap(intermediate, `${sfcFile}?vue&type=script&setup=true&lang.ts`, intermediate, id),
              };
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] string-call');
    expect(code).toContain('[Example.vue] template-${tag}');
    expect(code).toContain('[Example.vue] ${tag}-interpolated');
    expect(code).not.toMatch(/Example\.vue:[567]:/);
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0]).toContain('src/Example.vue');
  });

  it('deduplicates real path and symlink pointing to the same physical file', async () => {
    const project = createTempProject();
    const sfcFile = project.write('src/Example.vue', createSfcSource('hello'));
    const linkDir = join(project.root, 'linked-src');
    symlinkSync(project.srcDir, linkDir, 'dir');
    const symlinkFile = join(linkDir, 'Example.vue');
    const entryFile = project.write(
      'src/main.ts',
      [
        "import realComp from './Example.vue';",
        "import linkedComp from '../linked-src/Example.vue';",
        'realComp.setup();',
        'linkedComp.setup();',
        '',
      ].join('\n'),
    );
    const capture = createCaptureLogger();
    const realTarget = realpathSync(sfcFile);

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-symlink-broken-sfc',
            transform(_code, id) {
              const cleanId = id.replace(/[?#].*$/, '');
              if (normalizeSlashes(cleanId) !== normalizeSlashes(sfcFile) && cleanId !== symlinkFile) return undefined;
              const intermediate = createShiftedIntermediate('hello');
              return {
                code: intermediate,
                map: buildExactMap(intermediate, `${realTarget}?vue&type=script&setup=true&lang.ts`, intermediate, id),
              };
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        // Keep the symlink ID so the plugin itself must deduplicate by real file identity.
        resolve: { preserveSymlinks: true },
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] hello');
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0]).toContain('src/Example.vue');
    expect(capture.warnings[0]).not.toContain('linked-src');
    expect(capture.warnings[0]).not.toContain(project.root);
    expect(capture.warnings[0]).not.toContain('..');
  });

  it('emits separate warnings for same-named files in different directories', async () => {
    const project = createTempProject();
    const files = ['src/a/Example.vue', 'src/b/Example.vue', 'src/a/index.vue', 'src/b/index.vue'];
    const fileSet = new Set(files.map((rel) => normalizeSlashes(project.write(rel, createSfcSource('same-name')))));
    const entryFile = project.write(
      'src/main.ts',
      [
        "import a1 from './a/Example.vue';",
        "import b1 from './b/Example.vue';",
        "import a2 from './a/index.vue';",
        "import b2 from './b/index.vue';",
        'a1.setup();',
        'b1.setup();',
        'a2.setup();',
        'b2.setup();',
        '',
      ].join('\n'),
    );
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-same-name-different-dirs',
            transform(_code, id) {
              const cleanId = id.replace(/[?#].*$/, '');
              if (!fileSet.has(normalizeSlashes(cleanId))) return undefined;
              const intermediate = createShiftedIntermediate('same-name');
              return {
                code: intermediate,
                map: buildExactMap(intermediate, `${cleanId}?vue&type=script&setup=true&lang.ts`, intermediate, id),
              };
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] same-name');
    expect(code).toContain('[a/index.vue] same-name');
    expect(code).toContain('[b/index.vue] same-name');
    expect(code).not.toContain('7:5');
    expect(capture.warnings).toHaveLength(4);
    for (const expectedPath of files) {
      expect(capture.warnings.some((message) => message.includes(expectedPath))).toBe(true);
    }
  });

  it('emits zero warnings for normal files, npm dependencies, stripped calls, and disabled modes', async () => {
    const project = createTempProject();
    const npmFile = project.write(
      'node_modules/npm-a/dist/a.js',
      ["import { LOG } from 'logline';", 'export function run() {', "  LOG('from-npm');", '}', 'run();', ''].join('\n'),
    );
    project.write(
      'node_modules/npm-a/package.json',
      JSON.stringify({ exports: './dist/a.js', name: 'npm-a', type: 'module' }),
    );
    const brokenFile = project.write(
      'src/Broken.vue',
      [
        '<script setup lang="ts">',
        "import { DEBUG } from 'logline';",
        '',
        "DEBUG('stripped-debug');",
        '</script>',
      ].join('\n'),
    );
    const entryFile = project.write(
      'src/main.ts',
      [
        "import 'npm-a';",
        "import comp from './Broken.vue';",
        "import { LOG } from 'logline';",
        'comp.setup();',
        "LOG('normal-app');",
        '',
      ].join('\n'),
    );

    const runCase = async (options: LoglineVitePluginOptions) => {
      const capture = createCaptureLogger();
      const result = await runBuild({
        entryFile,
        ignoreUnusedExternalImport: true,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-npm-and-debug-broken',
            transform(code, id) {
              const norm = normalizeSlashes(id.replace(/[?#].*$/, ''));
              if (norm === normalizeSlashes(npmFile)) {
                const ms = new MagicString(code);
                ms.prepend('// shifted npm wrapper\n');
                return {
                  code: ms.toString(),
                  map: buildExactMap(ms.toString(), `${npmFile}?broken`, ms.toString(), id),
                };
              }
              if (norm === normalizeSlashes(brokenFile)) {
                const intermediate = [
                  "import { DEBUG } from 'logline';",
                  'export default {',
                  '  setup() {',
                  '    // shifted',
                  "    DEBUG('stripped-debug');",
                  '  }',
                  '};',
                  '',
                ].join('\n');
                return {
                  code: intermediate,
                  map: buildExactMap(
                    intermediate,
                    `${brokenFile}?vue&type=script&setup=true&lang.ts`,
                    intermediate,
                    id,
                  ),
                };
              }
              return undefined;
            },
          },
          loglineVitePlugin(options),
        ],
        root: project.root,
      });
      return { code: readEntryChunkCode(result), warnings: capture.warnings };
    };

    const strippedByLevel = await runCase({ level: 'ERROR', logPrefixMacro: { sourcemapRetrack: true } });
    expect(strippedByLevel.warnings).toEqual([]);
    expect(strippedByLevel.code).not.toContain('stripped-debug');
    expect(strippedByLevel.code).not.toContain('normal-app');

    const disabledBuild = await runCase({ enable: false, logPrefixMacro: { sourcemapRetrack: true } });
    expect(disabledBuild.warnings).toEqual([]);
    expect(disabledBuild.code).not.toContain('stripped-debug');
    expect(disabledBuild.code).not.toContain('normal-app');

    const disabledMacro = await runCase({ level: 'DEBUG', logPrefixMacro: false });
    expect(disabledMacro.warnings).toEqual([]);
    expect(disabledMacro.code).toContain('stripped-debug');

    const disabledRetrack = await runCase({ level: 'DEBUG', logPrefixMacro: { sourcemapRetrack: false } });
    expect(disabledRetrack.warnings).toEqual([]);
    expect(disabledRetrack.code).toContain('[npm:npm-a dist/a.js:4:3 run] from-npm');
    expect(disabledRetrack.code).toContain('[Broken.vue:5:5 setup] stripped-debug');
  });

  it('sanitizes warning paths for outside-root index, virtual NUL ids, and control characters', async () => {
    const project = createTempProject();
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'outside-secret-dir-')));
    temporaryDirectories.push(outsideDir);
    const outsideIndex = join(outsideDir, 'index.vue');
    writeFileSync(outsideIndex, createSfcSource('outside-msg'), 'utf8');
    const virtualId = '\0virtual:broken-mod.ts';
    const entryFile = project.write(
      'src/main.ts',
      [
        `import outside from ${JSON.stringify(normalizeSlashes(outsideIndex))};`,
        "import virt from 'virtual:broken-mod.ts';",
        'outside.setup();',
        'virt.setup();',
        '',
      ].join('\n'),
    );
    const capture = createCaptureLogger();

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          {
            enforce: 'pre',
            name: 'fixture-outside-and-virtual',
            resolveId: (id) => (id === 'virtual:broken-mod.ts' ? virtualId : undefined),
            load: (id) => (id === virtualId ? createShiftedIntermediate('virtual-msg') : undefined),
            transform(_code, id) {
              if (normalizeSlashes(id) === normalizeSlashes(outsideIndex)) {
                const intermediate = createShiftedIntermediate('outside-msg');
                return {
                  code: intermediate,
                  map: buildExactMap(
                    intermediate,
                    `${outsideIndex}?vue&type=script&setup=true&lang.ts`,
                    intermediate,
                    id,
                  ),
                };
              }
              if (id === virtualId) {
                const intermediate = createShiftedIntermediate('virtual-msg');
                return {
                  code: intermediate,
                  map: buildExactMap(intermediate, `${virtualId}?compiled`, intermediate, id),
                };
              }
              return undefined;
            },
          },
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[index.vue] outside-msg');
    expect(code).not.toContain('outside-secret-dir');
    expect(capture.warnings).toHaveLength(2);
    for (const warning of capture.warnings) {
      expect(warning).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(warning).not.toContain(project.root);
      expect(warning).not.toContain(outsideDir);
      expect(warning).not.toContain('outside-secret-dir');
      expect(warning).not.toContain('file://');
    }
    expect(capture.warnings.some((warning) => warning.includes('index.vue'))).toBe(true);
    expect(capture.warnings.some((warning) => warning.includes('virtual:broken-mod.ts'))).toBe(true);

    // Control characters inside module IDs cannot be created on real POSIX filesystems; verify via transform hook.
    const controlCapture = createCaptureLogger();
    const { plugin } = await setupHookHarness(project, controlCapture.logger);
    const controlId = join(project.srcDir, 'bad\n\r\t\x1b\x00name.vue');
    const intermediate = createShiftedIntermediate('ctrl-msg');
    const transformed = await invokeHook(
      plugin.transform,
      {
        getCombinedSourcemap: () =>
          buildExactMap(intermediate, `${controlId}?vue&type=script`, intermediate, controlId),
      },
      [intermediate, controlId],
    );
    expect(transformed).toBeTruthy();
    expect(controlCapture.warnings).toHaveLength(1);
    expect(controlCapture.warnings[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(controlCapture.warnings[0]).not.toContain(project.root);
  });

  it('does not crash when resolved logger only implements info()', async () => {
    const { project, sfcFile } = createSingleSfcFixture();
    const { plugin } = await setupHookHarness(project, { info: () => undefined });
    const intermediate = createShiftedIntermediate('hello');
    const result = await invokeHook(
      plugin.transform,
      { getCombinedSourcemap: () => buildExactMap(intermediate, `${sfcFile}?vue&type=script`, intermediate, sfcFile) },
      [intermediate, sfcFile],
    );
    expect(result).toMatchObject({ code: expect.stringContaining('[Example.vue] hello') });
  });
});

describe('instance isolation, lifecycle reset, sequential builds, and watch rebuild', { timeout: 15_000 }, () => {
  it('isolates warning deduplication state across independent plugin instances', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const captureA = createCaptureLogger();
    const captureB = createCaptureLogger();

    for (const capture of [captureA, captureB]) {
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          createBrokenQuerySfcPlugin(sfcFile),
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      });
    }

    expect(captureA.warnings).toHaveLength(1);
    expect(captureB.warnings).toHaveLength(1);
  });

  it('resets deduplication on configResolved and buildStart, and warns once per serve session', async () => {
    const { project, sfcFile } = createSingleSfcFixture();
    const capture = createCaptureLogger();
    const { plugin, resolved } = await setupHookHarness(project, capture.logger, 'serve');
    const intermediate = createShiftedIntermediate('hello');
    const context = {
      getCombinedSourcemap: () => buildExactMap(intermediate, `${sfcFile}?vue&type=script`, intermediate, sfcFile),
    };

    await invokeHook(plugin.transform, context, [intermediate, sfcFile]);
    await invokeHook(plugin.transform, context, [intermediate, sfcFile]);
    expect(capture.warnings).toHaveLength(1);

    await invokeHook(plugin.buildStart, context, []);
    await invokeHook(plugin.transform, context, [intermediate, sfcFile]);
    expect(capture.warnings).toHaveLength(2);

    await invokeHook(plugin.configResolved, {}, [resolved]);
    await invokeHook(plugin.transform, context, [intermediate, sfcFile]);
    expect(capture.warnings).toHaveLength(3);
  });

  it('warns again across sequential viteBuild runs reusing the same plugin instance', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const capture = createCaptureLogger();
    const sharedPlugin = loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } });

    for (let round = 1; round <= 2; round += 1) {
      const code = readEntryChunkCode(
        await runBuild({
          entryFile,
          logger: capture.logger,
          plugins: [createBrokenQuerySfcPlugin(sfcFile), sharedPlugin],
          root: project.root,
        }),
      );
      expect(code).toContain('[Example.vue] hello');
      expect(capture.warnings).toHaveLength(round);
    }
  });

  it('rebuilds and warns again when an affected file changes during real Vite watch', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture('first');
    const outDir = join(project.root, 'dist');
    const capture = createCaptureLogger();
    const counter = createCountObserverPlugin();

    const watcher = await runBuild({
      build: {
        emptyOutDir: true,
        lib: { entry: entryFile, fileName: () => 'bundle.js', formats: ['es'] },
        outDir,
        watch: { buildDelay: 50, chokidar: { awaitWriteFinish: false } },
        write: true,
      },
      entryFile,
      logger: capture.logger,
      plugins: [
        {
          enforce: 'pre',
          name: 'fixture-watch-broken-sfc',
          transform(code, id) {
            if (normalizeSlashes(id) !== normalizeSlashes(sfcFile)) return undefined;
            const message = /LOG\('([^']+)'\)/.exec(code)?.[1] ?? 'unknown';
            const intermediate = createShiftedIntermediate(message);
            return {
              code: intermediate,
              map: buildExactMap(intermediate, `${sfcFile}?vue&type=script&setup=true&lang.ts`, intermediate, id),
            };
          },
        },
        counter.plugin,
        loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
      ],
      root: project.root,
    });

    if (!isRollupWatcher(watcher)) throw new Error('Expected Vite watch build to return a RollupWatcher');
    activeWatchers.push(watcher);
    const monitor = createWatcherMonitor(watcher);

    try {
      await monitor.waitForEnd(1, 15_000);
      expect(counter.counts.buildStart).toBe(1);
      expect(capture.warnings).toHaveLength(1);
      expect(capture.warnings[0]).toContain('src/Example.vue');
      const firstBundle = readFileSync(join(outDir, 'bundle.js'), 'utf8');
      expect(firstBundle).toContain('[Example.vue] first');
      expect(firstBundle).not.toContain('7:5');

      writeFileSync(sfcFile, createSfcSource('second'), 'utf8');
      const bumpedTime = new Date(Date.now() + 2_000);
      utimesSync(sfcFile, bumpedTime, bumpedTime);

      await monitor.waitForEnd(2, 15_000);
      expect(counter.counts.buildStart).toBe(2);
      expect(capture.warnings).toHaveLength(2);
      expect(capture.warnings[1]).toContain('src/Example.vue');
      const secondBundle = readFileSync(join(outDir, 'bundle.js'), 'utf8');
      expect(secondBundle).toContain('[Example.vue] second');
      expect(secondBundle).not.toContain('7:5');
    } finally {
      monitor.dispose();
    }
  }, 25_000);
});

describe('build counts and conditional auto-hidden sourcemap behavior', { timeout: 15_000 }, () => {
  it('runs one outer build with zero extra plugin builds when fallback triggers', async () => {
    const { entryFile, project, sfcFile } = createSingleSfcFixture();
    const capture = createCaptureLogger();
    const counter = createCountObserverPlugin();

    buildSpies.viteBuildCalls = 0;
    buildSpies.esbuildBuildCalls = 0;

    const code = readEntryChunkCode(
      await runBuild({
        entryFile,
        logger: capture.logger,
        plugins: [
          createBrokenQuerySfcPlugin(sfcFile),
          counter.plugin,
          loglineVitePlugin({ logPrefixMacro: { sourcemapRetrack: true } }),
        ],
        root: project.root,
      }),
    );

    expect(code).toContain('[Example.vue] hello');
    expect(capture.warnings).toHaveLength(1);
    expect(counter.counts).toEqual({ buildStart: 1, closeBundle: 1, generateBundle: 1 });
    expect(buildSpies.viteBuildCalls).toBe(1);
    expect(buildSpies.esbuildBuildCalls).toBe(0);
  });

  it.each<{
    readonly configured?: boolean | 'hidden' | 'inline';
    readonly expectedMapFile: boolean;
    readonly expectedResolved: boolean | 'hidden' | 'inline';
    readonly expectedUrl: 'external' | 'inline' | 'none';
    readonly label: string;
    readonly options?: LoglineVitePluginOptions;
  }>([
    {
      expectedMapFile: true,
      expectedResolved: 'hidden',
      expectedUrl: 'none',
      label: 'auto-enables hidden when sourcemap is unset in a normal build',
    },
    {
      configured: false,
      expectedMapFile: false,
      expectedResolved: false,
      expectedUrl: 'none',
      label: 'preserves explicit sourcemap: false',
      options: { logPrefixMacro: { sourcemapRetrack: true } },
    },
    {
      configured: true,
      expectedMapFile: true,
      expectedResolved: true,
      expectedUrl: 'external',
      label: 'preserves explicit sourcemap: true',
      options: { logPrefixMacro: { sourcemapRetrack: true } },
    },
    {
      configured: 'hidden',
      expectedMapFile: true,
      expectedResolved: 'hidden',
      expectedUrl: 'none',
      label: 'preserves explicit sourcemap: hidden',
      options: { logPrefixMacro: { sourcemapRetrack: true } },
    },
    {
      configured: 'inline',
      expectedMapFile: false,
      expectedResolved: 'inline',
      expectedUrl: 'inline',
      label: 'preserves explicit sourcemap: inline',
      options: { logPrefixMacro: { sourcemapRetrack: true } },
    },
    {
      expectedMapFile: false,
      expectedResolved: false,
      expectedUrl: 'none',
      label: 'does not auto-enable hidden when logPrefixMacro is false',
      options: { logPrefixMacro: false },
    },
    {
      expectedMapFile: false,
      expectedResolved: false,
      expectedUrl: 'none',
      label: 'does not auto-enable hidden when sourcemapRetrack is false',
      options: { logPrefixMacro: { sourcemapRetrack: false } },
    },
    {
      expectedMapFile: false,
      expectedResolved: false,
      expectedUrl: 'none',
      label: 'does not auto-enable hidden when enable is false',
      options: { enable: false },
    },
  ])('$label', async ({ configured, expectedMapFile, expectedResolved, expectedUrl, options }) => {
    const project = createTempProject();
    const outDir = join(project.root, 'dist');
    const entryFile = project.write('src/main.ts', "import { LOG } from 'logline';\nLOG('sourcemap-mode');\n");
    let resolvedSourcemap: ResolvedConfig['build']['sourcemap'] | undefined = undefined;

    await runBuild({
      build: {
        emptyOutDir: true,
        lib: { entry: entryFile, fileName: () => 'bundle.js', formats: ['es'] },
        outDir,
        ...(configured === undefined ? {} : { sourcemap: configured }),
        write: true,
      },
      entryFile,
      plugins: [
        {
          name: 'fixture-config-observer',
          configResolved(resolved) {
            resolvedSourcemap = resolved.build.sourcemap;
          },
        },
        loglineVitePlugin(options),
      ],
      root: project.root,
    });

    const files = listFilesRecursive(outDir);
    const jsCode = readFileSync(join(outDir, 'bundle.js'), 'utf8');
    expect(resolvedSourcemap).toBe(expectedResolved);
    expect(files.some((file) => file.endsWith('.map'))).toBe(expectedMapFile);
    if (expectedUrl === 'none') {
      expect(jsCode).not.toContain('sourceMappingURL=');
    } else if (expectedUrl === 'external') {
      expect(jsCode).toMatch(/\/\/# sourceMappingURL=bundle\.js\.map\b/);
    } else {
      expect(jsCode).toContain('//# sourceMappingURL=data:application/json');
    }
  });
});
