import { parse } from '@babel/parser';
import type * as t from '@babel/types';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SourceMapGenerator, type RawSourceMap } from 'source-map-js';
import { type Plugin } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureLogline, resetLoglineConfig } from './core/config';
import { LOG } from './core/logger';
import { loglineVitePlugin, type LoglineVitePluginOptions } from './vite-plugin';

vi.mock('./core/env', () => ({ isTestEnv: () => false }));

const temporaryDirectories: string[] = [];

const createFixture = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'logline-provenance-')));
  temporaryDirectories.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo-app' }));
  mkdirSync(join(root, 'src'), { recursive: true });
  const packageARoot = join(root, 'node_modules/npm-a');
  mkdirSync(join(packageARoot, 'dist'), { recursive: true });
  writeFileSync(join(packageARoot, 'package.json'), JSON.stringify({ name: 'npm-a' }));
  return { packageAFile: join(packageARoot, 'dist/a.js'), root, srcDir: join(root, 'src') };
};

const invokeHook = async (hook: unknown, thisArg: object, args: readonly unknown[]): Promise<unknown> => {
  if (typeof hook === 'function') return Reflect.apply(hook, thisArg, args);
  if (hook && typeof hook === 'object' && 'handler' in hook && typeof hook.handler === 'function') {
    return Reflect.apply(hook.handler, thisArg, args);
  }
  return undefined;
};

const findPlugin = (result: Plugin | Plugin[], name: string): Plugin => {
  const plugin = (Array.isArray(result) ? result : [result]).find((candidate) => candidate.name === name);
  if (!plugin) throw new Error(`Vite plugin not found: ${name}`);
  return plugin;
};

const readCode = (result: unknown): string => {
  if (!result || typeof result !== 'object' || !('code' in result) || typeof result.code !== 'string') {
    throw new Error('Expected Vite transform to return code');
  }
  return result.code;
};

const findPos = (code: string, needle: string, occurrence = 0): { readonly line: number; readonly column: number } => {
  let index = -1;
  let fromIndex = 0;
  for (let i = 0; i <= occurrence; i += 1) {
    index = code.indexOf(needle, fromIndex);
    if (index === -1) throw new Error(`Missing occurrence ${occurrence} of ${JSON.stringify(needle)}`);
    fromIndex = index + 1;
  }
  const lines = code.slice(0, index).split('\n');
  return { column: lines.at(-1)?.length ?? 0, line: lines.length };
};

interface MappingSpec {
  readonly generated: { readonly line: number; readonly column: number };
  readonly original?: { readonly line: number; readonly column: number };
  readonly source?: string;
}

const buildMap = (
  mappings: readonly MappingSpec[],
  options: { readonly sourceRoot?: string; readonly sourcesContent?: Readonly<Record<string, string>> } = {},
): RawSourceMap => {
  const generator = new SourceMapGenerator({ sourceRoot: options.sourceRoot });
  for (const mapping of mappings) {
    if (mapping.original && mapping.source) {
      generator.addMapping({ generated: mapping.generated, original: mapping.original, source: mapping.source });
    } else {
      generator.addMapping({ generated: mapping.generated });
    }
  }
  if (options.sourcesContent) {
    for (const [source, content] of Object.entries(options.sourcesContent)) generator.setSourceContent(source, content);
  }
  return JSON.parse(generator.toString()) as RawSourceMap;
};

const mapNeedles = (
  compiled: string,
  original: string,
  source: string,
  needles: readonly (string | readonly [string, number])[],
  includeContent = true,
): RawSourceMap =>
  buildMap(
    needles.map((entry) => {
      const [needle, occ] = typeof entry === 'string' ? [entry, 0] : entry;
      return { generated: findPos(compiled, needle, occ), original: findPos(original, needle, occ), source };
    }),
    includeContent ? { sourcesContent: { [source]: original } } : undefined,
  );

interface TransformRunOptions {
  readonly root: string;
  readonly id: string;
  readonly code: string;
  readonly pluginOptions?: LoglineVitePluginOptions;
  readonly command?: 'build' | 'serve';
  readonly map?: unknown;
  readonly getCombinedSourcemap?: () => unknown;
  readonly logger?: { readonly info: (...args: unknown[]) => void; readonly warn?: (...args: unknown[]) => void };
}

const runTransform = async (options: TransformRunOptions) => {
  const warn = vi.fn();
  const logger = options.logger ?? { info: () => undefined, warn };
  const plugin = findPlugin(loglineVitePlugin(options.pluginOptions), 'logline-pure-strip');
  if (options.command) {
    await invokeHook(plugin.config, {}, [{ root: options.root }, { command: options.command, mode: 'production' }]);
  }
  await invokeHook(plugin.configResolved, {}, [{ logger, root: options.root }]);
  await invokeHook(plugin.buildStart, {}, []);
  const getCombinedSourcemap = options.getCombinedSourcemap ?? (() => options.map);
  const rawResult = await invokeHook(plugin.transform, { getCombinedSourcemap }, [options.code, options.id]);
  const code =
    rawResult && typeof rawResult === 'object' && 'code' in rawResult && typeof rawResult.code === 'string'
      ? rawResult.code
      : undefined;
  return { code, rawResult, warn };
};

const parseFirstTemplateCooked = (code: string): string => {
  const queue: t.Node[] = [parse(code, { plugins: ['typescript', 'jsx'], sourceType: 'module' }).program];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) continue;
    if (node.type === 'TemplateLiteral') return node.quasis[0]?.value.cooked ?? '';
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object' && 'type' in item) queue.push(item as t.Node);
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        queue.push(value as t.Node);
      }
    }
  }
  throw new Error('Expected a TemplateLiteral in transformed output');
};

const setupSfc = (call: string): string =>
  `<script setup lang="ts">\nimport { LOG } from 'logline';\n\n${call}\n</script>\n`;

const setupCompiled = (call: string): string =>
  [
    "import { defineComponent as _defineComponent } from 'vue';",
    "import { LOG } from 'logline';",
    'export default /*@__PURE__*/ _defineComponent({',
    "  __name: 'Example',",
    '  setup(__props) {',
    '    const __unused = 1;',
    `    ${call}`,
    '    return () => null;',
    '  },',
    '});',
    '',
  ].join('\n');

const normalSfc = (call: string): string =>
  `<script lang="ts">\nimport { LOG } from 'logline';\n\n${call}\n</script>\n`;

const normalCompiled = (call: string): string =>
  [
    "import { LOG } from 'logline';",
    'const __b1 = 1;',
    'const __b2 = 2;',
    'const __b3 = 3;',
    'export default {',
    '  created() {',
    `    ${call}`,
    '  },',
    '};',
    '',
  ].join('\n');

const expectSingleWarning = (warn: ReturnType<typeof vi.fn>, fragment: string, forbidden?: string): void => {
  expect(warn).toHaveBeenCalledTimes(1);
  const message = String(warn.mock.calls[0]?.[0]);
  expect(message).toContain(fragment);
  if (forbidden) expect(message).not.toContain(forbidden);
};

afterEach(() => {
  resetLoglineConfig();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe('Vue SFC source location provenance', () => {
  const literalCases = [
    { call: "LOG('hello');", isTemplate: false, label: 'string literal', namespace: undefined, suffix: 'hello' },
    {
      call: 'LOG(`hello ${user}`);',
      isTemplate: true,
      label: 'normal template',
      namespace: undefined,
      suffix: 'hello ',
    },
    {
      call: 'LOG(`${user} hello`);',
      isTemplate: true,
      label: 'interpolation-leading template',
      namespace: undefined,
      suffix: '',
    },
    { call: 'LOG(``);', isTemplate: true, label: 'empty template', namespace: undefined, suffix: '' },
    {
      call: 'LOG(`hello ${user}`);',
      isTemplate: true,
      label: 'special-character prefix template',
      namespace: 'ns\\`app${x}',
      suffix: 'hello ',
    },
  ] as const;

  const matrix = (
    [
      { compiled: setupCompiled, kind: 'script setup', query: '?vue&type=script&setup=true&lang.ts', sfc: setupSfc },
      { compiled: normalCompiled, kind: 'normal script', query: '?vue&type=script&lang.ts', sfc: normalSfc },
    ] as const
  ).flatMap((script) => literalCases.map((lit) => ({ ...script, ...lit, name: `${script.kind} / ${lit.label}` })));

  it.each(matrix)(
    'degrades broken 7:5 chain to [Example.vue] without generated function ($name)',
    async ({ call, compiled, isTemplate, namespace, query, sfc, suffix }) => {
      const fixture = createFixture();
      const sfcPath = join(fixture.srcDir, 'Example.vue');
      const moduleId = `${sfcPath}${query}`;
      const compiledJs = compiled(call);
      writeFileSync(sfcPath, sfc(call));

      const brokenMap = buildMap(
        [{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: moduleId }],
        { sourcesContent: { [moduleId]: compiledJs } },
      );
      const { code, warn } = await runTransform({
        code: compiledJs,
        id: moduleId,
        map: brokenMap,
        pluginOptions: namespace ? { logPrefixMacro: { namespace } } : undefined,
        root: fixture.root,
      });

      const transformed = readCode({ code });
      const prefix = namespace ? `[${namespace} Example.vue] ` : '[Example.vue] ';
      expect(transformed).not.toContain('7:5');
      expect(transformed).not.toContain('4:1');
      expect(transformed).not.toContain('Example.vue setup');
      expect(transformed).not.toContain('Example.vue created');
      if (isTemplate) expect(parseFirstTemplateCooked(transformed)).toBe(`${prefix}${suffix}`);
      else expect(transformed).toContain(`LOG(${JSON.stringify(`${prefix}${suffix}`)})`);
      expectSingleWarning(warn, 'src/Example.vue', fixture.root);
    },
  );

  it.each(matrix)(
    'verifies complete 4:1 sourcemap without generated function ($name)',
    async ({ call, compiled, isTemplate, namespace, query, sfc, suffix }) => {
      const fixture = createFixture();
      const sfcPath = join(fixture.srcDir, 'Example.vue');
      const originalSfc = sfc(call);
      const compiledJs = compiled(call);
      writeFileSync(sfcPath, originalSfc);

      const completeMap = buildMap(
        [{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: sfcPath }],
        { sourcesContent: { [sfcPath]: originalSfc } },
      );
      const { code, warn } = await runTransform({
        code: compiledJs,
        id: `${sfcPath}${query}`,
        map: completeMap,
        pluginOptions: namespace ? { logPrefixMacro: { namespace } } : undefined,
        root: fixture.root,
      });

      const transformed = readCode({ code });
      const prefix = namespace ? `[${namespace} Example.vue:4:1] ` : '[Example.vue:4:1] ';
      expect(transformed).not.toContain('7:5');
      expect(transformed).not.toContain('Example.vue:4:1 setup');
      expect(transformed).not.toContain('Example.vue:4:1 created');
      if (isTemplate) expect(parseFirstTemplateCooked(transformed)).toBe(`${prefix}${suffix}`);
      else expect(transformed).toContain(`LOG(${JSON.stringify(`${prefix}${suffix}`)})`);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('omits generated setup in <script setup> while preserving real user-written setup, handleClick, and mounted', async () => {
    const fixture = createFixture();
    const setupPath = join(fixture.srcDir, 'Example.vue');
    const setupSource = [
      '<script setup lang="ts">',
      "import { LOG } from 'logline';",
      '',
      "LOG('top');",
      'function setup() {',
      "  LOG('user-setup');",
      '}',
      'function handleClick() {',
      "  LOG('click');",
      '}',
      '</script>',
      '',
    ].join('\n');
    const setupOut = [
      "import { defineComponent as _defineComponent } from 'vue';",
      "import { LOG } from 'logline';",
      'export default _defineComponent({',
      '  setup(__props) {',
      '    const __pad = 1;',
      "    LOG('top');",
      '    function setup() {',
      "      LOG('user-setup');",
      '    }',
      '    function handleClick() {',
      "      LOG('click');",
      '    }',
      '    return { setup, handleClick };',
      '  },',
      '});',
      '',
    ].join('\n');
    writeFileSync(setupPath, setupSource);
    const setupRes = await runTransform({
      code: setupOut,
      id: `${setupPath}?vue&type=script&setup=true&lang.ts`,
      map: mapNeedles(setupOut, setupSource, setupPath, ["LOG('top')", "LOG('user-setup')", "LOG('click')"]),
      root: fixture.root,
    });
    const setupText = readCode({ code: setupRes.code });
    expect(setupText).toContain('LOG("[Example.vue:4:1] top")');
    expect(setupText).toContain('LOG("[Example.vue:6:3 setup] user-setup")');
    expect(setupText).toContain('LOG("[Example.vue:9:3 handleClick] click")');
    expect(setupRes.warn).not.toHaveBeenCalled();

    const normalPath = join(fixture.srcDir, 'Normal.vue');
    const normalSource = [
      '<script lang="ts">',
      "import { LOG } from 'logline';",
      'export default {',
      '  setup() {',
      "    LOG('opt-setup');",
      '  },',
      '  mounted() {',
      "    LOG('opt-mounted');",
      '  },',
      '};',
      '</script>',
      '',
    ].join('\n');
    const normalOut = `import { LOG } from 'logline';\nconst __shim = 1;\nexport default {\n  setup() {\n    LOG('opt-setup');\n  },\n  mounted() {\n    LOG('opt-mounted');\n  },\n};\n`;
    writeFileSync(normalPath, normalSource);
    const normalRes = await runTransform({
      code: normalOut,
      id: `${normalPath}?vue&type=script&lang.ts`,
      map: mapNeedles(normalOut, normalSource, normalPath, ["LOG('opt-setup')", "LOG('opt-mounted')"]),
      root: fixture.root,
    });
    const normalText = readCode({ code: normalRes.code });
    expect(normalText).toContain('LOG("[Normal.vue:5:5 setup] opt-setup")');
    expect(normalText).toContain('LOG("[Normal.vue:8:5 mounted] opt-mounted")');
    expect(normalRes.warn).not.toHaveBeenCalled();
  });
});

describe('Sourcemap anomalies, segment precision, identity, and SFC edge cases', () => {
  const anomalyCases: readonly { readonly label: string; readonly mapOf: (sfcPath: string) => unknown }[] = [
    { label: 'undefined map', mapOf: () => undefined },
    { label: 'null map', mapOf: () => null },
    { label: 'empty map', mapOf: () => ({ mappings: '', names: [], sources: [], sourcesContent: [], version: 3 }) },
    {
      label: 'getCombinedSourcemap throws',
      mapOf: () => {
        throw new Error('getCombinedSourcemap failed');
      },
    },
    { label: 'missing sources and names', mapOf: () => ({ mappings: 'AAAA', version: 3 }) },
    { label: 'non-array sources', mapOf: () => ({ mappings: 'AAAA', names: [], sources: 'bad', version: 3 }) },
    { label: 'invalid version', mapOf: (p) => ({ mappings: 'AAAA', names: [], sources: [p], version: 'bad' }) },
    {
      label: 'invalid VLQ lazy throw',
      mapOf: (p) => ({ mappings: ';;;;;;!!!INVALID_VLQ!!!', names: [], sources: [p], version: 3 }),
    },
    {
      label: 'out-of-bounds names index',
      mapOf: (p) => ({ mappings: ';;;;;;IAGAA', names: [], sources: [p], version: 3 }),
    },
    { label: '1-field unmapped segment', mapOf: (p) => ({ mappings: ';;;;;;I', names: [], sources: [p], version: 3 }) },
    {
      label: 'unmapped call line',
      mapOf: (p) => buildMap([{ generated: { column: 0, line: 1 }, original: { column: 0, line: 2 }, source: p }]),
    },
    {
      label: 'throwing sourcesContent getter',
      mapOf: (p) => {
        const base = buildMap([{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: p }]);
        const throwingContent = Object.defineProperty([''], '0', {
          enumerable: true,
          get() {
            throw new Error('source unavailable');
          },
        });
        return { ...base, sourcesContent: throwingContent };
      },
    },
    {
      label: 'throwing sources getter',
      mapOf: () => {
        const throwingSources = Object.defineProperty([''], '0', {
          enumerable: true,
          get() {
            throw new Error('sources unavailable');
          },
        });
        return { mappings: ';;;;;;IAGA', names: [], sources: throwingSources, version: 3 };
      },
    },
    {
      label: 'throwing names getter',
      mapOf: (p) => {
        const throwingNames = Object.defineProperty([''], '0', {
          enumerable: true,
          get() {
            throw new Error('names unavailable');
          },
        });
        return { mappings: ';;;;;;IAGAA', names: throwingNames, sources: [p], version: 3 };
      },
    },
  ];

  it.each(anomalyCases)('degrades cleanly without throwing on $label', async ({ mapOf }) => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    writeFileSync(sfcPath, setupSfc("LOG('hello');"));
    const { code, warn } = await runTransform({
      code: setupCompiled("LOG('hello');"),
      getCombinedSourcemap: () => mapOf(sfcPath),
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      root: fixture.root,
    });
    const transformed = readCode({ code });
    expect(transformed).toContain('LOG("[Example.vue] hello")');
    expect(transformed).not.toContain('7:5');
    expect(transformed).not.toContain('Example.vue setup');
    expectSingleWarning(warn, 'src/Example.vue', fixture.root);
  });

  it('rejects clean-path intermediate JS, multi-step shifted JS, and misleading identity SFC maps; accepts harmless query', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const originalSfc = [
      '<script setup lang="ts">',
      "import { LOG } from 'logline';",
      '',
      "LOG('hello');",
      'const a = 1;',
      'const b = 2;',
      'const c = 3;',
      '</script>',
      '',
    ].join('\n');
    const compiledJs = setupCompiled("LOG('hello');");
    writeFileSync(sfcPath, originalSfc);

    // Clean-path map whose sourcesContent is compiled intermediate JS.
    const cleanIntermediate = await runTransform({
      code: compiledJs,
      id: sfcPath,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: sfcPath }], {
        sourcesContent: { [sfcPath]: compiledJs },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: cleanIntermediate.code })).toContain('LOG("[Example.vue] hello")');
    expectSingleWarning(cleanIntermediate.warn, 'src/Example.vue');

    // Identity map pointing to original SFC where 7:5 is not a log call.
    const identityMismatch = await runTransform({
      code: compiledJs,
      id: sfcPath,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: sfcPath }], {
        sourcesContent: { [sfcPath]: originalSfc },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: identityMismatch.code })).toContain('LOG("[Example.vue] hello")');
    expectSingleWarning(identityMismatch.warn, 'src/Example.vue');

    // Two-step non-identity intermediate JS (normTerm !== normCode) contradicting physical disk source.
    const appFile = join(fixture.srcDir, 'app.ts');
    const diskTs =
      "import { LOG } from 'logline';\nconst a = 1;\nconst b = 2;\nLOG('real');\nconst c = 3;\nconst d = 4;\nline7();\n";
    const step1Js =
      "import { LOG } from 'logline';\nconst s1 = 1;\nconst s2 = 2;\nconst s3 = 3;\nconst s4 = 4;\nfunction w() {\n    LOG('real');\n}\n";
    const step2Js = `// banner\n${step1Js}`;
    writeFileSync(appFile, diskTs);
    const twoStep = await runTransform({
      code: step2Js,
      id: appFile,
      map: mapNeedles(step2Js, step1Js, appFile, ["LOG('real')"]),
      root: fixture.root,
    });
    const twoStepText = readCode({ code: twoStep.code });
    expect(twoStepText).toContain('LOG("[app.ts] real")');
    expect(twoStepText).not.toContain('7:5');
    expectSingleWarning(twoStep.warn, 'src/app.ts');

    // Harmless cache-busting query on unchanged physical TS file preserves coordinates.
    const harmless = await runTransform({
      code: diskTs,
      id: `${appFile}?t=1700&v=1`,
      map: undefined,
      root: fixture.root,
    });
    expect(readCode({ code: harmless.code })).toContain('LOG("[app.ts:4:1] real")');
    expect(harmless.warn).not.toHaveBeenCalled();
  });

  it('rejects GLB trailing borrow, preserves complete sparse maps, and supports Vue line-start indentation segments', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const moduleId = `${sfcPath}?vue&type=script&setup=true&lang.ts`;
    const twoCallSfc = setupSfc("LOG('same'); LOG('same');");
    const twoCallCompiled = setupCompiled("LOG('same'); LOG('same');");
    writeFileSync(sfcPath, twoCallSfc);

    // Only first of two same-line calls has a segment -> second must degrade, not borrow 4:1.
    const partial = await runTransform({
      code: twoCallCompiled,
      id: moduleId,
      map: mapNeedles(twoCallCompiled, twoCallSfc, sfcPath, [["LOG('same')", 0]]),
      root: fixture.root,
    });
    expect(readCode({ code: partial.code })).toContain('LOG("[Example.vue:4:1] same"); LOG("[Example.vue] same");');
    expectSingleWarning(partial.warn, 'src/Example.vue');

    // Complete sparse map with independent segments for both calls preserves both.
    const sparse = await runTransform({
      code: twoCallCompiled,
      id: moduleId,
      map: mapNeedles(twoCallCompiled, twoCallSfc, sfcPath, [
        ["LOG('same')", 0],
        ["LOG('same')", 1],
      ]),
      root: fixture.root,
    });
    expect(readCode({ code: sparse.code })).toContain('LOG("[Example.vue:4:1] same"); LOG("[Example.vue:4:14] same");');
    expect(sparse.warn).not.toHaveBeenCalled();

    // Real Vue line-start indentation segment (col 0 -> orig 4:0 with whitespace-only gap before col 4).
    const oneCallSfc = setupSfc("LOG('hello');");
    writeFileSync(sfcPath, oneCallSfc);
    const vueIndent = await runTransform({
      code: setupCompiled("LOG('hello');"),
      id: moduleId,
      map: buildMap(
        [
          { generated: { column: 0, line: 7 }, original: { column: 0, line: 4 }, source: sfcPath },
          { generated: { column: 8, line: 7 }, original: { column: 4, line: 4 }, source: sfcPath },
        ],
        { sourcesContent: { [sfcPath]: oneCallSfc } },
      ),
      root: fixture.root,
    });
    expect(readCode({ code: vueIndent.code })).toContain('LOG("[Example.vue:4:1] hello")');
    expect(vueIndent.warn).not.toHaveBeenCalled();

    // Non-whitespace token between col 0 segment and call must be rejected.
    const nonWs = await runTransform({
      code: setupCompiled("noop(); LOG('hello');"),
      id: moduleId,
      map: buildMap([{ generated: { column: 0, line: 7 }, original: { column: 0, line: 4 }, source: sfcPath }], {
        sourcesContent: { [sfcPath]: oneCallSfc },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: nonWs.code })).toContain('LOG("[Example.vue] hello")');
    expectSingleWarning(nonWs.warn, 'src/Example.vue');
  });

  it('handles unused first sources entry and duplicate normalized source conflicts safely', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const moduleId = `${sfcPath}?vue&type=script&setup=true&lang.ts`;
    const originalSfc = setupSfc("LOG('hello');");
    const compiledJs = setupCompiled("LOG('hello');");
    writeFileSync(sfcPath, originalSfc);

    const cases = [
      {
        expectWarn: false,
        expected: 'LOG("[Example.vue:4:1] hello")',
        sources: ['./Unused.vue', './Example.vue'],
        sourcesContent: ['<script setup>const unused = 1;</script>', originalSfc],
      },
      {
        expectWarn: true,
        expected: 'LOG("[Example.vue] hello")',
        sources: ['./Example.vue', 'Example.vue'],
        sourcesContent: ['<script setup>\n// STALE\n</script>', originalSfc],
      },
      {
        expectWarn: false,
        expected: 'LOG("[Example.vue:4:1] hello")',
        sources: ['./Example.vue', 'Example.vue'],
        sourcesContent: [originalSfc, originalSfc],
      },
    ] as const;

    for (const item of cases) {
      const map: RawSourceMap = {
        mappings: ';;;;;;ICGA',
        names: [],
        sourceRoot: fixture.srcDir,
        sources: [...item.sources],
        sourcesContent: [...item.sourcesContent],
        version: '3',
      };
      const res = await runTransform({ code: compiledJs, id: moduleId, map, root: fixture.root });
      expect(readCode({ code: res.code })).toContain(item.expected);
      if (item.expectWarn) expectSingleWarning(res.warn, 'src/Example.vue');
      else expect(res.warn).not.toHaveBeenCalled();
    }
  });

  it('handles missing sourcesContent across matching disk, mismatching disk, and remote/nonexistent sources', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const moduleId = `${sfcPath}?vue&type=script&setup=true&lang.ts`;
    const compiledJs = setupCompiled("LOG('hello');");
    writeFileSync(sfcPath, setupSfc("LOG('hello');"));

    const verified = await runTransform({
      code: compiledJs,
      id: moduleId,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: sfcPath }]),
      root: fixture.root,
    });
    expect(readCode({ code: verified.code })).toContain('LOG("[Example.vue:4:1] hello")');
    expect(verified.warn).not.toHaveBeenCalled();

    const mismatch = await runTransform({
      code: compiledJs,
      id: moduleId,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: sfcPath }]),
      root: fixture.root,
    });
    expect(readCode({ code: mismatch.code })).toContain('LOG("[Example.vue] hello")');
    expectSingleWarning(mismatch.warn, 'src/Example.vue');

    const remote = await runTransform({
      code: compiledJs,
      id: join(fixture.srcDir, 'InMemory.vue'),
      map: buildMap([
        { generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: 'https://example.com/a.vue' },
      ]),
      root: fixture.root,
    });
    expect(readCode({ code: remote.code })).toContain('LOG("[InMemory.vue] hello")');
    expectSingleWarning(remote.warn, 'src/InMemory.vue', 'https://');
  });

  it('handles virtual modules, cross-file forgery, file:// URLs, out-of-root leaf warnings, and explicit <script src>', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const otherPath = join(fixture.srcDir, 'Other.ts');
    const helperPath = join(fixture.srcDir, 'helper.ts');
    const originalSfc = setupSfc("LOG('hello');");
    const compiledJs = setupCompiled("LOG('hello');");
    const otherSource = "import { LOG } from 'logline';\n\n\nLOG('other');\n";
    writeFileSync(sfcPath, originalSfc);
    writeFileSync(otherPath, otherSource);

    // Virtual module strips leading NUL byte.
    const virtualRes = await runTransform({
      code: "import { LOG } from 'logline';\nLOG('from-virtual');\n",
      id: '\0virtual:demo.ts',
      map: undefined,
      root: fixture.root,
    });
    expect(readCode({ code: virtualRes.code })).toContain('LOG("[virtual:demo.ts] from-virtual")');
    expect(readCode({ code: virtualRes.code })).not.toContain('\0');
    expectSingleWarning(virtualRes.warn, 'virtual:demo.ts', '\0');

    // Cross-file forgery pointing to sibling Other.ts is rejected.
    const crossRes = await runTransform({
      code: compiledJs,
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: otherPath }], {
        sourcesContent: { [otherPath]: otherSource },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: crossRes.code })).toContain('LOG("[Example.vue] hello")');
    expect(readCode({ code: crossRes.code })).not.toContain('Other.ts');
    expectSingleWarning(crossRes.warn, 'src/Example.vue');

    // file:// URL pointing to current physical file verifies cleanly.
    const fileUrl = pathToFileURL(sfcPath).href;
    const urlRes = await runTransform({
      code: compiledJs,
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: fileUrl }], {
        sourcesContent: { [fileUrl]: originalSfc },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: urlRes.code })).toContain('LOG("[Example.vue:4:1] hello")');
    expect(urlRes.warn).not.toHaveBeenCalled();

    // Out-of-root index.vue exposes only safe leaf name in warning.
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'logline-outside-')));
    temporaryDirectories.push(outsideDir);
    const outsideIndex = join(outsideDir, 'index.vue');
    writeFileSync(outsideIndex, originalSfc);
    const outsideRes = await runTransform({
      code: compiledJs,
      id: `${outsideIndex}?vue&type=script&setup=true&lang.ts`,
      map: undefined,
      root: fixture.root,
    });
    expectSingleWarning(outsideRes.warn, 'index.vue', outsideDir);
    expect(String(outsideRes.warn.mock.calls[0]?.[0])).not.toContain('..');

    // Explicit <script src="./helper.ts"> via src=true sub-request and via component declaration.
    const helperSource =
      "import { LOG } from 'logline';\nexport function runHelper() {\n  const x = 1;\n  const y = 2;\n    LOG('from-helper');\n}\n";
    const compiledHelper = "import { LOG } from 'logline';\nexport function runHelper() {\n  LOG('from-helper');\n}\n";
    const externalCompPath = join(fixture.srcDir, 'ExternalScript.vue');
    writeFileSync(helperPath, helperSource);
    writeFileSync(externalCompPath, '<template><div /></template>\n<script lang="ts" src="./helper.ts"></script>\n');

    const srcQueryId = `${helperPath}?vue&type=script&src=true&lang.ts`;
    const queryRes = await runTransform({
      code: compiledHelper,
      id: srcQueryId,
      map: mapNeedles(compiledHelper, helperSource, srcQueryId, ["LOG('from-helper')"]),
      root: fixture.root,
    });
    expect(readCode({ code: queryRes.code })).toContain('LOG("[helper.ts:5:5 runHelper] from-helper")');
    expect(queryRes.warn).not.toHaveBeenCalled();

    const compRes = await runTransform({
      code: compiledHelper,
      id: externalCompPath,
      map: mapNeedles(compiledHelper, helperSource, helperPath, ["LOG('from-helper')"]),
      root: fixture.root,
    });
    expect(readCode({ code: compRes.code })).toContain('LOG("[helper.ts:5:5 runHelper] from-helper")');
    expect(readCode({ code: compRes.code })).not.toContain('ExternalScript.vue:5:5');
    expect(compRes.warn).not.toHaveBeenCalled();
  });

  it('handles legitimate preprocessing, UTF-8 BOM + CRLF (including single-line inline 1:56), and complex valid SFC blocks', async () => {
    const fixture = createFixture();

    // Legitimate preprocessing changing unrelated template/script lines.
    const prePath = join(fixture.srcDir, 'Preprocessed.vue');
    const preDisk =
      '<template><div class="raw" /></template>\n<script setup lang="ts">\nimport { LOG } from \'logline\';\nLOG(\'pre\');\nconst msg = __RAW__;\n</script>\n';
    const preSource =
      '<template><div class="html" /></template>\n<script setup lang="ts">\nimport { LOG } from \'logline\';\nLOG(\'pre\');\nconst msg = "ok";\n</script>\n';
    const preCompiled = setupCompiled("LOG('pre');");
    writeFileSync(prePath, preDisk);
    const preRes = await runTransform({
      code: preCompiled,
      id: `${prePath}?vue&type=script&setup=true&lang.ts`,
      map: mapNeedles(preCompiled, preSource, prePath, ["LOG('pre')"]),
      root: fixture.root,
    });
    expect(readCode({ code: preRes.code })).toContain('LOG("[Preprocessed.vue:4:1] pre")');
    expect(preRes.warn).not.toHaveBeenCalled();

    // Single-line BOM inline SFC => 1:56; broken BOM map => degrades; multi-line BOM + CRLF without sourcesContent => 4:1.
    const inlinePath = join(fixture.srcDir, 'Inline.vue');
    const inlineNoBom = '<script setup lang="ts">import { LOG } from "logline"; LOG("inline");</script>';
    const compiledInline = setupCompiled('LOG("inline");');
    writeFileSync(inlinePath, `\uFEFF${inlineNoBom}`);
    const inlineRes = await runTransform({
      code: compiledInline,
      id: `${inlinePath}?vue&type=script&setup=true&lang.ts`,
      map: buildMap(
        [
          {
            generated: findPos(compiledInline, 'LOG("inline")'),
            original: { column: 55, line: 1 },
            source: inlinePath,
          },
        ],
        { sourcesContent: { [inlinePath]: inlineNoBom } },
      ),
      root: fixture.root,
    });
    expect(readCode({ code: inlineRes.code })).toContain('LOG("[Inline.vue:1:56] inline")');
    expect(inlineRes.warn).not.toHaveBeenCalled();

    const brokenBomRes = await runTransform({
      code: compiledInline,
      id: `${inlinePath}?vue&type=script&setup=true&lang.ts`,
      map: undefined,
      root: fixture.root,
    });
    expect(readCode({ code: brokenBomRes.code })).toContain('LOG("[Inline.vue] inline")');
    expectSingleWarning(brokenBomRes.warn, 'src/Inline.vue');

    const crlfPath = join(fixture.srcDir, 'Crlf.vue');
    const compiledCrlf = setupCompiled("LOG('crlf');");
    writeFileSync(
      crlfPath,
      "\uFEFF<script setup lang=\"ts\">\r\nimport { LOG } from 'logline';\r\n\r\nLOG('crlf');\r\n</script>\r\n",
    );
    const crlfRes = await runTransform({
      code: compiledCrlf,
      id: `${crlfPath}?vue&type=script&setup=true&lang.ts`,
      map: buildMap([
        { generated: findPos(compiledCrlf, "LOG('crlf')"), original: { column: 0, line: 4 }, source: crlfPath },
      ]),
      root: fixture.root,
    });
    expect(readCode({ code: crlfRes.code })).toContain('LOG("[Crlf.vue:4:1] crlf")');
    expect(crlfRes.warn).not.toHaveBeenCalled();

    // Complex SFCs: generic attribute with '>', comment/template fake <script>, <i18n> custom block, and dual script blocks.
    const complexCases = [
      {
        compiled: setupCompiled("LOG('generic');"),
        expected: ['LOG("[Generic.vue:7:3] generic")'],
        file: 'Generic.vue',
        needles: ["LOG('generic')"],
        sfc: [
          '<!-- <script>LOG("fake-comment")</script> -->',
          '<template>',
          '  <div><script>LOG("fake-template")</script></div>',
          '</template>',
          '<script setup lang="ts" generic="T extends Record<string, unknown>">',
          "import { LOG } from 'logline';",
          "  LOG('generic');",
          '</script>',
          '',
        ].join('\n'),
      },
      {
        compiled: setupCompiled("LOG('custom');"),
        expected: ['LOG("[Custom.vue:6:1] custom")'],
        file: 'Custom.vue',
        needles: ["LOG('custom')"],
        sfc: '<i18n>\n{"en":{}}\n</i18n>\n<script setup lang="ts">\nimport { LOG } from \'logline\';\nLOG(\'custom\');\n</script>\n',
      },
      {
        compiled: [
          "import { defineComponent as _defineComponent } from 'vue';",
          "import { LOG } from 'logline';",
          'export function sharedHelper() {',
          "  LOG('from-normal');",
          '}',
          'export default _defineComponent({',
          '  setup(__props) {',
          "    LOG('from-setup');",
          '    return () => null;',
          '  },',
          '});',
          '',
        ].join('\n'),
        expected: ['LOG("[Dual.vue:4:3 sharedHelper] from-normal")', 'LOG("[Dual.vue:8:1] from-setup")'],
        file: 'Dual.vue',
        needles: ["LOG('from-normal')", "LOG('from-setup')"],
        sfc: [
          '<script lang="ts">',
          "import { LOG } from 'logline';",
          'export function sharedHelper() {',
          "  LOG('from-normal');",
          '}',
          '</script>',
          '<script setup lang="ts">',
          "LOG('from-setup');",
          '</script>',
          '',
        ].join('\n'),
      },
    ] as const;

    for (const item of complexCases) {
      const filePath = join(fixture.srcDir, item.file);
      writeFileSync(filePath, item.sfc);
      const res = await runTransform({
        code: item.compiled,
        id: `${filePath}?vue&type=script&setup=true&lang.ts`,
        map: mapNeedles(item.compiled, item.sfc, filePath, item.needles),
        root: fixture.root,
      });
      const text = readCode({ code: res.code });
      for (const expected of item.expected) expect(text).toContain(expected);
      expect(res.warn).not.toHaveBeenCalled();
    }
  });

  it('rejects pseudo-calls inside multiline comments when original script syntax cannot be parsed', async () => {
    const fixture = createFixture();
    const compiledJs = setupCompiled("LOG('hello');");

    const coffeePath = join(fixture.srcDir, 'Example.vue');
    const coffeeSfc = [
      '<script lang="coffee">',
      "import { LOG } from 'logline'",
      '',
      "LOG('hello')",
      '###',
      'multiline comment',
      "    LOG('hello');",
      '###',
      '</script>',
      '',
    ].join('\n');
    writeFileSync(coffeePath, coffeeSfc);
    const coffeeRes = await runTransform({
      code: compiledJs,
      id: `${coffeePath}?vue&type=script&lang.coffee`,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: coffeePath }], {
        sourcesContent: { [coffeePath]: coffeeSfc },
      }),
      root: fixture.root,
    });
    const coffeeText = readCode({ code: coffeeRes.code });
    expect(coffeeText).toContain('LOG("[Example.vue] hello")');
    expect(coffeeText).not.toContain('7:5');
    expect(coffeeText).not.toContain('Example.vue setup');
    expectSingleWarning(coffeeRes.warn, 'src/Example.vue', fixture.root);

    const tsPath = join(fixture.srcDir, 'Unsupported.ts');
    const unparseableTs = [
      "import { LOG } from 'logline';",
      'const unsupported = @@@;',
      '',
      "LOG('hello');",
      '/*',
      'multiline comment',
      "    LOG('hello');",
      '*/',
      '',
    ].join('\n');
    writeFileSync(tsPath, unparseableTs);
    const tsRes = await runTransform({
      code: compiledJs,
      id: tsPath,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 4, line: 7 }, source: tsPath }], {
        sourcesContent: { [tsPath]: unparseableTs },
      }),
      root: fixture.root,
    });
    const tsText = readCode({ code: tsRes.code });
    expect(tsText).toContain('LOG("[Unsupported.ts] hello")');
    expect(tsText).not.toContain('7:5');
    expect(tsText).not.toContain('Unsupported.ts setup');
    expectSingleWarning(tsRes.warn, 'src/Unsupported.ts', fixture.root);
  });

  it('verifies TypeScript angle-bracket type assertions in <script setup lang="ts"> and bare .ts files', async () => {
    const fixture = createFixture();

    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const sfcWithAssertion = [
      '<script setup lang="ts">',
      "import { LOG } from 'logline';",
      'const qty = <number>1;',
      "LOG('hello');",
      '</script>',
      '',
    ].join('\n');
    const compiledSfc = setupCompiled("LOG('hello');");
    writeFileSync(sfcPath, sfcWithAssertion);
    const sfcRes = await runTransform({
      code: compiledSfc,
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      map: buildMap([{ generated: { column: 4, line: 7 }, original: { column: 0, line: 4 }, source: sfcPath }], {
        sourcesContent: { [sfcPath]: sfcWithAssertion },
      }),
      root: fixture.root,
    });
    expect(readCode({ code: sfcRes.code })).toContain('LOG("[Example.vue:4:1] hello")');
    expect(sfcRes.warn).not.toHaveBeenCalled();

    const tsPath = join(fixture.srcDir, 'Example.ts');
    const tsSource = [
      "import { LOG } from 'logline';",
      'export function submit() {',
      '  const qty = <number>1;',
      "  LOG('hello', qty);",
      '}',
      'submit();',
      '',
    ].join('\n');
    const compiledTs = [
      "import { LOG } from 'logline';",
      'export function submit() {',
      '  const qty = 1;',
      "  LOG('hello', qty);",
      '}',
      'submit();',
      '',
    ].join('\n');
    writeFileSync(tsPath, tsSource);
    const tsRes = await runTransform({
      code: compiledTs,
      id: tsPath,
      map: mapNeedles(compiledTs, tsSource, tsPath, ["LOG('hello', qty)"]),
      root: fixture.root,
    });
    expect(readCode({ code: tsRes.code })).toContain('LOG("[Example.ts:4:3 submit] hello", qty)');
    expect(tsRes.warn).not.toHaveBeenCalled();
  });
});

describe('Log prefix and transform compatibility', () => {
  it('preserves coordinates for unmodified local JS/TS but degrades shifted JS/TS under the same corrupt map', async () => {
    const fixture = createFixture();
    const nativeFile = join(fixture.srcDir, 'native.ts');
    const shiftedFile = join(fixture.srcDir, 'shifted.ts');
    const source = "import { LOG } from 'logline';\nexport function run() {\n  LOG('native-ok');\n}\n";
    writeFileSync(nativeFile, source);
    writeFileSync(shiftedFile, source);
    const corrupt = (file: string): RawSourceMap => ({
      mappings: ';;!!!INVALID_VLQ!!!',
      names: [],
      sources: [file],
      version: '3',
    });

    const nativeRes = await runTransform({
      code: source,
      id: nativeFile,
      map: corrupt(nativeFile),
      root: fixture.root,
    });
    expect(readCode({ code: nativeRes.code })).toContain('LOG("[native.ts:3:3 run] native-ok")');
    expect(nativeRes.warn).not.toHaveBeenCalled();

    const shiftedRes = await runTransform({
      code: `// line 1\n// line 2\n${source}`,
      id: shiftedFile,
      map: corrupt(shiftedFile),
      root: fixture.root,
    });
    expect(readCode({ code: shiftedRes.code })).toContain('LOG("[shifted.ts] native-ok")');
    expect(readCode({ code: shiftedRes.code })).not.toContain('5:3');
    expectSingleWarning(shiftedRes.warn, 'src/shifted.ts');
  });

  it('preserves npm dependency attribution under author maps, corrupt maps, and app namespace without warnings', async () => {
    const fixture = createFixture();
    const code = "import { LOG } from 'logline';\nexport function funa() {\n  LOG('dep-msg');\n}\n";
    writeFileSync(fixture.packageAFile, code);

    const maps: readonly RawSourceMap[] = [
      buildMap([{ generated: { column: 2, line: 3 }, original: { column: 0, line: 99 }, source: '../src/author.ts' }]),
      { mappings: ';;!!!BAD!!!', names: [], sources: [fixture.packageAFile], version: '3' },
    ];
    for (const map of maps) {
      const res = await runTransform({
        code,
        id: fixture.packageAFile,
        map,
        pluginOptions: { logPrefixMacro: { namespace: 'app-ns' } },
        root: fixture.root,
      });
      expect(readCode({ code: res.code })).toContain('LOG("[npm:npm-a dist/a.js:3:3 funa] dep-msg")');
      expect(res.warn).not.toHaveBeenCalled();
    }
  });

  it('respects namespace and includeFunctionName: false across verified and degraded calls', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Example.vue');
    const originalSfc =
      "<script lang=\"ts\">\nimport { LOG } from 'logline';\nexport function handleClick() {\n  LOG('clicked');\n}\n</script>\n";
    const compiledJs =
      "import { LOG } from 'logline';\nconst __pad = 1;\nexport function handleClick() {\n  LOG('clicked');\n}\n";
    writeFileSync(sfcPath, originalSfc);

    const verified = await runTransform({
      code: compiledJs,
      id: `${sfcPath}?vue&type=script&lang.ts`,
      map: mapNeedles(compiledJs, originalSfc, sfcPath, ["LOG('clicked')"]),
      pluginOptions: { logPrefixMacro: { includeFunctionName: false, namespace: 'portal' } },
      root: fixture.root,
    });
    expect(readCode({ code: verified.code })).toContain('LOG("[portal Example.vue:4:3] clicked")');
    expect(verified.warn).not.toHaveBeenCalled();

    const degraded = await runTransform({
      code: compiledJs,
      id: `${sfcPath}?vue&type=script&lang.ts`,
      map: undefined,
      pluginOptions: { logPrefixMacro: { includeFunctionName: false, namespace: 'portal' } },
      root: fixture.root,
    });
    expect(readCode({ code: degraded.code })).toContain('LOG("[portal Example.vue] clicked")');
    expectSingleWarning(degraded.warn, 'src/Example.vue');
  });

  it('verifies aliased imports, member calls, optional chaining, and sequence expressions', async () => {
    const fixture = createFixture();
    const sfcPath = join(fixture.srcDir, 'Calls.vue');
    const originalSfc = [
      '<script setup lang="ts">',
      "import { LOG as L } from 'logline';",
      "import * as logline from 'logline';",
      'function runCalls() {',
      "  L('alias');",
      "  logline.WARN('member');",
      "  logline?.DEBUG?.('optional');",
      "  (0, logline.ERROR)('sequence');",
      '}',
      '</script>',
      '',
    ].join('\n');
    const compiledJs = [
      "import { defineComponent as _defineComponent } from 'vue';",
      "import { LOG as L } from 'logline';",
      "import * as logline from 'logline';",
      'export default _defineComponent({',
      '  setup(__props) {',
      '    function runCalls() {',
      "      L('alias');",
      "      logline.WARN('member');",
      "      logline?.DEBUG?.('optional');",
      "      (0, logline.ERROR)('sequence');",
      '    }',
      '    return { runCalls };',
      '  },',
      '});',
      '',
    ].join('\n');
    writeFileSync(sfcPath, originalSfc);

    const needles = [
      "L('alias')",
      "logline.WARN('member')",
      "logline?.DEBUG?.('optional')",
      "(0, logline.ERROR)('sequence')",
    ] as const;
    const { code, warn } = await runTransform({
      code: compiledJs,
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      map: mapNeedles(compiledJs, originalSfc, sfcPath, needles),
      root: fixture.root,
    });
    const text = readCode({ code });
    expect(text).toContain('L("[Calls.vue:5:3 runCalls] alias")');
    expect(text).toContain('logline.WARN("[Calls.vue:6:3 runCalls] member")');
    expect(text).toContain('logline?.DEBUG?.("[Calls.vue:7:3 runCalls] optional")');
    expect(text).toContain('(0, logline.ERROR)("[Calls.vue:8:3 runCalls] sequence")');
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not rewrite or warn on shadowed local LOG, comments, strings, non-literal args, or sourcemapRetrack: false', async () => {
    const fixture = createFixture();
    const shadowPath = join(fixture.srcDir, 'Shadow.vue');
    const shadowCode = [
      "import { LOG as RealLog } from 'logline';",
      'const LOG = (msg: string) => msg;',
      "LOG('shadowed');",
      "// LOG('in-comment')",
      'const text = "LOG(\'in-string\')";',
      'RealLog(text);',
      '',
    ].join('\n');
    writeFileSync(shadowPath, `<script setup lang="ts">\n${shadowCode}</script>\n`);
    const shadowRes = await runTransform({
      code: shadowCode,
      id: `${shadowPath}?vue&type=script&setup=true&lang.ts`,
      map: undefined,
      root: fixture.root,
    });
    expect(shadowRes.rawResult).toBeUndefined();
    expect(shadowRes.warn).not.toHaveBeenCalled();

    const sfcPath = join(fixture.srcDir, 'Example.vue');
    writeFileSync(sfcPath, setupSfc("LOG('retrack-off');"));
    const getCombinedSourcemap = vi.fn(() => {
      throw new Error('must not call getCombinedSourcemap when sourcemapRetrack is false');
    });
    const offRes = await runTransform({
      code: setupCompiled("LOG('retrack-off');"),
      getCombinedSourcemap,
      id: `${sfcPath}?vue&type=script&setup=true&lang.ts`,
      pluginOptions: { logPrefixMacro: { sourcemapRetrack: false } },
      root: fixture.root,
    });
    expect(getCombinedSourcemap).not.toHaveBeenCalled();
    expect(readCode({ code: offRes.code })).toContain('LOG("[Example.vue:7:5 setup] retrack-off")');
    expect(offRes.warn).not.toHaveBeenCalled();
  });

  it('preserves multi-arg printf formatting, runtime filter compatibility, level/enable stripping without false warnings, and warnless logger stubs', async () => {
    const fixture = createFixture();
    const formatPath = join(fixture.srcDir, 'Format.vue');
    const formatCall = "LOG('user %s count %d meta %o', 'alice', 3, { ok: true });";
    writeFileSync(formatPath, setupSfc(formatCall));
    const formatRes = await runTransform({
      code: setupCompiled(formatCall),
      id: `${formatPath}?vue&type=script&setup=true&lang.ts`,
      map: undefined,
      root: fixture.root,
    });
    expect(readCode({ code: formatRes.code })).toContain(
      `LOG("[Format.vue] user %s count %d meta %o", 'alice', 3, { ok: true })`,
    );
    expectSingleWarning(formatRes.warn, 'src/Format.vue');

    const captured: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      configureLogline({
        filter: (record) => !record.args.some((arg) => typeof arg === 'string' && arg.includes('blocked')),
        plugins: [
          {
            name: 'capture',
            onLog: (record) => {
              captured.push(record.formattedArgs.map(String).join(' '));
            },
          },
        ],
      });
      LOG('[Format.vue] user %s count %d meta %o', 'alice', 3, { ok: true });
      LOG('[Format.vue] blocked %s', 'secret');
    } finally {
      logSpy.mockRestore();
    }
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain('[Format.vue] user alice count 3 meta');
    expect(captured[0]).toContain('"ok":true');

    const strippedPath = join(fixture.srcDir, 'Stripped.vue');
    const strippedId = `${strippedPath}?vue&type=script&setup=true&lang.ts`;
    writeFileSync(strippedPath, '<script setup lang="ts">\n</script>\n');

    const levelRes = await runTransform({
      code: "import { DEBUG, LOG } from 'logline';\nDEBUG('d');\nLOG('l');\n",
      command: 'build',
      id: strippedId,
      map: undefined,
      pluginOptions: { level: 'WARN' },
      root: fixture.root,
    });
    expect(readCode({ code: levelRes.code })).toContain('(void 0)');
    expect(readCode({ code: levelRes.code })).not.toContain('DEBUG(');
    expect(levelRes.warn).not.toHaveBeenCalled();

    const disabledRes = await runTransform({
      code: "import { ERROR } from 'logline';\nERROR('fatal');\n",
      command: 'build',
      id: strippedId,
      map: undefined,
      pluginOptions: { enable: false },
      root: fixture.root,
    });
    expect(readCode({ code: disabledRes.code })).toContain('(void 0)');
    expect(disabledRes.warn).not.toHaveBeenCalled();

    const noWarnRes = await runTransform({
      code: setupCompiled("LOG('no-warn-stub');"),
      id: strippedId,
      logger: { info: () => undefined },
      map: undefined,
      root: fixture.root,
    });
    expect(readCode({ code: noWarnRes.code })).toContain('LOG("[Stripped.vue] no-warn-stub")');
  });
});
