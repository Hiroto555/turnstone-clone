import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Document, isAlias, isScalar, isSeq, parseDocument, visit } from 'yaml';
import {
  BrainFrontmatterSchema, BrainSnapshotSchema,
  type BrainEntry, type BrainScope, type BrainSnapshot,
} from '@turnstone/shared';

export function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function checkScope(expected: BrainScope, snapshot: BrainSnapshot) {
  if (!isDeepStrictEqual(expected, snapshot.scope)) throw new Error('Brain scope mismatch');
  if (snapshot.tombstones.some(t => t.revision > snapshot.revision)) {
    throw new Error('Invalid deletion generation');
  }
}

export function validateMarkdown(markdown: string) {
  if (/^<!--\s*entry\b/im.test(markdown) || /\r(?!\n)|[\ud800-\udfff]/u.test(markdown)) {
    throw new Error('Invalid Markdown or reserved Brain entry marker');
  }
}

function parseEntries(body: string): BrainEntry[] {
  const entries: BrainEntry[] = [];
  const markers = /^<!-- entry:([A-Za-z0-9_-]+) -->[ \t]*(?:\r?\n|$)/gm;
  let offset = 0;
  let id: string | undefined;
  function finish(end: number) {
    const markdown = body.slice(offset, end).replace(/\r?\n$/, '');
    if (id === undefined) {
      if (markdown.trim()) throw new Error('Missing Brain entry marker');
    } else {
      validateMarkdown(markdown);
      entries.push({ id, markdown });
    }
  }
  for (const marker of body.matchAll(markers)) {
    finish(marker.index);
    id = marker[1];
    offset = marker.index + marker[0].length;
  }
  finish(body.length);
  return entries;
}

export function parseDocumentFile(scope: BrainScope, text: string | null) {
  if (text === null) {
    const snapshot: BrainSnapshot = {
      version: 1, scope, revision: 0, tombstones: [], entries: [], digest: digest(''),
    };
    return { snapshot, header: new Document({ version: 1, scope }), eol: '\n' };
  }
  const match = /^\uFEFF?---(\r?\n)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match || !match[2] || /^%/m.test(match[2])) throw new Error('Invalid Brain frontmatter');
  const header = parseDocument(match[2], {
    resolveKnownTags: false, stringKeys: true, prettyErrors: false,
  });
  if (header.errors.length || header.warnings.length) throw new Error('Invalid Brain YAML');
  visit(header, {
    Node(_, node) {
      if (isAlias(node) || node.tag || node.anchor) throw new Error('Unsupported Brain YAML');
    },
  });
  // Check tags and aliases even inside ignored fields before removing mapping keys.
  visit(header, {
    Pair(_, { key }) {
      if (isScalar(key) && (key.value === '__proto__' || key.value === 'constructor')) return visit.REMOVE;
    },
  });
  const metadata = BrainFrontmatterSchema.parse(header.toJS({ maxAliasCount: 0 }));
  const snapshot = BrainSnapshotSchema.parse({
    ...metadata, digest: digest(text), entries: parseEntries(text.slice(match[0].length)),
  });
  checkScope(scope, snapshot);
  return { snapshot, header, eol: match[1] ?? '\n' };
}

export function serialize(
  { header, eol }: ReturnType<typeof parseDocumentFile>,
  snapshot: BrainSnapshot,
) {
  header.set('revision', snapshot.revision);
  const previous = header.get('tombstones', true);
  if (!isSeq(previous) || !isDeepStrictEqual(previous.toJSON(), snapshot.tombstones)) {
    header.set('tombstones', header.createNode(snapshot.tombstones));
  }
  const yaml = header.toString({ lineWidth: 0 }).replaceAll('\n', eol);
  const body = snapshot.entries.map(({ id, markdown }) =>
    '<!-- entry:' + id + ' -->' + eol + markdown + eol,
  ).join('');
  return '---' + eol + yaml + '---' + eol + body;
}
