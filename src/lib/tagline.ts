/**
 * @fileoverview Satteri MDAST plugin that promotes the line directly under a
 * post's H1 into a tagline.
 *
 * A tagline is the first line of the paragraph that sits on the line right
 * after the H1, with no blank line between them:
 *
 * ```md
 * # Don't use Kravasign
 * Just don't. Please.
 * ```
 *
 * Leave a blank line after the H1 to opt out. The tagline is rendered as
 * `<p class="tagline">` and exposed as `remarkPluginFrontmatter.tagline`.
 */

import type {PhrasingContent, RootContent} from 'mdast';
import type {MdastPluginDefinition} from 'satteri';

/** Splits inline content at its first soft or hard line break. */
function splitAtFirstLineBreak(
  children: readonly PhrasingContent[],
): [PhrasingContent[], PhrasingContent[]] {
  for (const [index, child] of children.entries()) {
    const before = children.slice(0, index);
    const after = children.slice(index + 1);
    if (child.type === 'break') {
      return [before, after];
    }
    if (child.type !== 'text') {
      continue;
    }
    const breakAt = child.value.indexOf('\n');
    if (breakAt === -1) {
      continue;
    }
    const head = child.value.slice(0, breakAt).trimEnd();
    const tail = child.value.slice(breakAt + 1).trimStart();
    return [
      head ? [...before, {type: 'text', value: head}] : before,
      tail ? [{type: 'text', value: tail}, ...after] : after,
    ];
  }
  return [[...children], []];
}

/** Concatenates the plain text of inline nodes. */
function toPlainText(nodes: readonly PhrasingContent[]): string {
  return nodes
    .map((node) => {
      if ('value' in node) {
        return node.value;
      }
      return 'children' in node ? toPlainText(node.children) : '';
    })
    .join('')
    .trim();
}

/** Returns the first H1 and the node immediately after it, if any. */
function findHeadingAndNext(
  children: readonly RootContent[],
): [RootContent, RootContent] | undefined {
  const index = children.findIndex(
    (node) => node.type === 'heading' && node.depth === 1,
  );
  const heading = children[index];
  const next = children[index + 1];
  return heading && next ? [heading, next] : undefined;
}

export const taglinePlugin: MdastPluginDefinition = {
  name: 'tagline',
  options: {position: true},
  before(root, context) {
    const pair = findHeadingAndNext(root.children);
    if (!pair) {
      return;
    }
    const [heading, paragraph] = pair;
    const headingEnd = heading.position?.end.line;
    if (
      paragraph.type !== 'paragraph' ||
      headingEnd === undefined ||
      paragraph.position?.start.line !== headingEnd + 1
    ) {
      return;
    }

    const [taglineChildren, remainingChildren] = splitAtFirstLineBreak(
      paragraph.children,
    );
    const tagline = toPlainText(taglineChildren);
    if (!tagline) {
      return;
    }

    context.replaceNode(paragraph, [
      {
        type: 'paragraph',
        children: taglineChildren,
        data: {hProperties: {className: ['tagline']}},
      },
      ...(remainingChildren.length > 0
        ? [{type: 'paragraph' as const, children: remainingChildren}]
        : []),
    ]);

    const astro = context.data['astro'] as
      | {frontmatter?: Record<string, unknown>}
      | undefined;
    if (astro?.frontmatter) {
      astro.frontmatter['tagline'] = tagline;
    }
  },
};
