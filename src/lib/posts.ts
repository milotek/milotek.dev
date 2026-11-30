/**
 * @fileoverview Blog collection loader and sorting helpers.
 */

import {getCollection, render, type CollectionEntry} from 'astro:content';

import {getFileAddedDate} from './git';

/** A blog post enriched with metadata derived from its body and Git history. */
export interface BlogPost {
  readonly id: string;
  readonly title: string;
  /** The line directly under the H1, if any (see `lib/tagline.ts`). */
  readonly tagline: string | undefined;
  readonly published: Date;
  readonly entry: CollectionEntry<'blog'>;
}

const HEADING_PATTERN = /^#\s+(.+)$/m;

/** Extracts the first Markdown H1 heading, falling back to the entry slug. */
function extractTitle(entry: CollectionEntry<'blog'>): string {
  const match = entry.body?.match(HEADING_PATTERN);
  return match?.[1]?.trim() ?? entry.id;
}

/** Builds a `BlogPost` from a collection entry. */
async function toPost(entry: CollectionEntry<'blog'>): Promise<BlogPost> {
  const {remarkPluginFrontmatter} = await render(entry);
  const tagline: unknown = remarkPluginFrontmatter['tagline'];
  return {
    id: entry.id,
    title: extractTitle(entry),
    tagline: typeof tagline === 'string' ? tagline : undefined,
    published: entry.filePath ? getFileAddedDate(entry.filePath) : new Date(),
    entry,
  };
}

/** Returns all blog posts sorted newest-first by their Git creation date. */
export async function getPosts(): Promise<BlogPost[]> {
  const entries = await getCollection('blog');
  const posts = await Promise.all(entries.map(toPost));

  posts.sort(
    (first, second) => second.published.getTime() - first.published.getTime(),
  );
  return posts;
}
