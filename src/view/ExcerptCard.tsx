// An excerpt the user sent, under their message: the file and the lines it
// is from, and its first lines quoted in the code face. The token in the
// message's text (`[post.mdx:12-18]`) says where in the sentence it was
// mentioned; the card says what it is. Pressing it is the app's: an editor
// shows the file there (`onAttachment`), and with no handler it is a quote.

import type { ReactElement } from 'react';

import type { AgentMessage, FilePart } from '../core/types.js';
import { useChat } from './context.js';
import { Glyph } from './icons.js';
import { useLook } from './look.js';

/** How many of an excerpt's lines the card quotes. */
export const EXCERPT_LINES = 4;

export function ExcerptCard({
  part,
  message,
}: {
  part: FilePart;
  message: AgentMessage;
}): ReactElement {
  const { onAttachment, fontSize } = useChat();
  const look = useLook();
  const lines = (part.data ?? '').replace(/\n$/, '').split('\n');
  const shown = lines.slice(0, EXCERPT_LINES);
  const more = lines.length - shown.length;
  const name = part.path ? part.path.split(/[\\/]/).pop()! : part.label;
  const where = part.lines
    ? part.lines.start === part.lines.end
      ? `line ${part.lines.start}`
      : `lines ${part.lines.start}–${part.lines.end}`
    : '';
  const press = onAttachment ? () => onAttachment(part, message) : undefined;
  const code = Math.max(10, (fontSize ?? 13) - 2);
  return (
    <box
      role={press ? 'button' : 'group'}
      aria-label={`Excerpt: ${[part.path ?? name, where].filter(Boolean).join(', ')}`}
      {...(press ? { onClick: press } : {})}
      style={{
        flexDirection: 'column',
        gap: 4,
        alignSelf: 'stretch',
        paddingLeft: look.inset,
        paddingRight: look.inset,
        paddingTop: 6,
        paddingBottom: 6,
        borderRadius: look.radius,
        borderWidth: 1,
        borderColor: look.border,
        backgroundColor: look.background,
        ...(press
          ? { cursor: 'pointer', ':hover': { borderColor: look.muted } }
          : {}),
      }}
    >
      <box style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Glyph name="file" size={12} color={look.muted} />
        <text
          style={{
            fontSize: look.smallSize + 1,
            color: look.text,
            fontWeight: 'bold',
            flexShrink: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {name}
        </text>
        {where ? (
          <text
            style={{
              fontSize: look.smallSize + 1,
              color: look.muted,
              flexShrink: 0,
            }}
          >
            {where}
          </text>
        ) : null}
      </box>
      <box
        style={{
          flexDirection: 'column',
          borderLeftWidth: 2,
          borderColor: look.border,
          paddingLeft: 8,
        }}
      >
        {shown.map((line, i) => (
          <text
            key={i}
            style={{
              fontFamily: look.mono,
              fontSize: code,
              color: look.muted,
              textOverflow: 'ellipsis',
            }}
          >
            {line || ' '}
          </text>
        ))}
        {more > 0 ? (
          <text style={{ fontSize: look.smallSize, color: look.muted }}>
            {`${more} more line${more === 1 ? '' : 's'}`}
          </text>
        ) : null}
      </box>
    </box>
  );
}

/**
 * A user's text with each attachment's token drawn as a chip: `[label]`
 * becomes inline code, which is how the composer drew it while it was
 * typed. Only tokens of this message's own attachments are touched.
 */
export function chippedText(text: string, parts: readonly FilePart[]): string {
  let out = text;
  for (const p of parts) {
    if (p.label.includes('`')) continue;
    out = out.split(`[${p.label}]`).join(`\`${p.label}\``);
  }
  return out;
}
