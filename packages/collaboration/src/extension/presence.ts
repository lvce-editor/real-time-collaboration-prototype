import * as Y from 'yjs'
import type { DocumentSync } from '../document-sync.ts'
import type { Cursor, Member } from '../messages.ts'
import type { PresenceRange, RemoteCursor } from '../page-channel.ts'

/** Where to draw the cursors and selections of the others in a file, for the text its editor shows. */
export function remoteCursors(sync: Pick<DocumentSync, 'position' | 'textOf'>, file: string, cursors: Iterable<Cursor>, members: ReadonlyMap<string, Member>): RemoteCursor[] {
  const lines = sync.textOf(file)?.split('\n') ?? []
  const result: RemoteCursor[] = []
  for (const { cursor, file: cursorFile, id } of cursors) {
    const member = members.get(id)
    if (cursorFile !== file || !member?.online) continue
    const resolve = (position: Cursor['cursor']['head']): [number, number] | undefined => sync.position(file, Y.createRelativePositionFromJSON(position))
    const head = resolve(cursor.head), anchor = resolve(cursor.anchor) ?? head
    if (!head || !anchor) continue
    const isForward = anchor[0] < head[0] || (anchor[0] === head[0] && anchor[1] <= head[1])
    const [start, end] = isForward ? [anchor, head] : [head, anchor]
    const selection: PresenceRange[] = []
    if (String(start) !== String(end)) {
      for (let row = start[0]; row <= end[0]; row++) {
        const line = lines[row] ?? ''
        selection.push({ row, start: row === start[0] ? start[1] : 0, end: row === end[0] ? end[1] : line.length, line })
      }
    }
    result.push({ id, name: member.name, color: member.color, row: head[0], column: head[1], line: lines[head[0]] ?? '', selection })
  }
  return result
}
