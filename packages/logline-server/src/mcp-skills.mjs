import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export const skillsExtension = 'io.modelcontextprotocol/skills';

/** Load public skill files once so reads and manifests use the same immutable bytes. */
const catalog = new Map(
  ['logline', 'logline-server'].map((name) => {
    const bytes = readFileSync(new URL(`../../../skills/${name}/SKILL.md`, import.meta.url));
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const frontmatter = header && parse(header[1], { maxAliasCount: 0 });
    if (
      frontmatter?.name !== name ||
      typeof frontmatter.description !== 'string' ||
      frontmatter.description.length === 0 ||
      frontmatter.description.length > 1024
    )
      throw new Error(`Invalid frontmatter for bundled skill ${name}`);
    const uri = `skill://${name}/SKILL.md`;
    const mimeType = 'text/markdown';
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    return [
      uri,
      {
        skill: { uri, frontmatter, resources: [{ uri, digest, size: bytes.length }] },
        resource: { uri, name, description: frontmatter.description, mimeType, size: bytes.length },
        content: { uri, mimeType, text },
      },
    ];
  }),
);

export const skills = [...catalog.values()].map(({ skill }) => skill);
export const skillResources = [...catalog.values()].map(({ resource }) => resource);

/** Resolve only published URIs. Request values are never used as filenames. */
export const getSkillResource = (uri) => catalog.get(uri);
