// An excerpt as the agent reads it: the text, in a block that names the
// file and the lines, so "this" in the message can be found in the file and
// edited there. The label is the token the composer wrote into the text
// (`[post.mdx:12-18]`), so the message and the block can be matched up.

import type { Attachment, LineRange } from './types.js';

/** `12-18`, or `12` for one line. */
export function lineRangeText(lines: LineRange): string {
  return lines.start === lines.end
    ? `${lines.start}`
    : `${lines.start}-${lines.end}`;
}

/**
 * An excerpt as text: `<excerpt label path lines>` around what was selected.
 * What every driver sends for one; a harness with a richer form of its own
 * can send that instead.
 */
export function excerptBlock(attachment: Attachment): string {
  const attrs = [
    `label="${quote(attachment.label)}"`,
    ...(attachment.path ? [`path="${quote(attachment.path)}"`] : []),
    ...(attachment.lines ? [`lines="${lineRangeText(attachment.lines)}"`] : []),
  ];
  const body = (attachment.data ?? '').replace(/\n$/, '');
  return `<excerpt ${attrs.join(' ')}>\n${body}\n</excerpt>`;
}

function quote(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
