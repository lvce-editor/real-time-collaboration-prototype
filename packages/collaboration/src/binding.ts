import * as Y from 'yjs'

export const localOrigin = Symbol('native-editor')

// Yjs replaces both halves of a split surrogate pair with U+FFFD, so a splice
// must not start or end between the two code units of one character.
const splitsCharacter = (text: string, offset: number): boolean =>
  offset > 0 && offset < text.length && text.codePointAt(offset - 1)! > 0xffff

// A native command runs against the current replica. Preserve unaffected CRDT
// items rather than replacing the document, including when deleting a selection.
export function applyLocalText(text: Y.Text, before: string, after: string): void {
  if (before === after) return
  if (text.toString() !== before) throw new Error('Editor command used a stale replica')
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  if (splitsCharacter(before, start) || splitsCharacter(after, start)) start--
  let endBefore = before.length, endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter-- }
  if (splitsCharacter(before, endBefore) || splitsCharacter(after, endAfter)) { endBefore++; endAfter++ }
  text.doc!.transact(() => {
    if (endBefore > start) text.delete(start, endBefore - start)
    if (endAfter > start) text.insert(start, after.slice(start, endAfter))
  }, localOrigin)
}

export function offsetAt(text: string, row: number, column: number): number {
  const lines = text.split('\n')
  const boundedRow = Math.min(row, lines.length - 1)
  let offset = 0
  for (let i = 0; i < boundedRow; i++) offset += lines[i].length + 1
  return offset + Math.min(column, lines[boundedRow].length)
}

export function positionAt(text: string, offset: number): [number, number] {
  const lines = text.slice(0, Math.max(0, Math.min(offset, text.length))).split('\n')
  return [lines.length - 1, lines.at(-1)!.length]
}
