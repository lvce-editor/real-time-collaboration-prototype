import type { EditorPresence, EditorView, RemoteCursor } from '../page-channel.ts'

const element = (className: string, style: Partial<CSSStyleDeclaration> = {}): HTMLElement => {
  const result = document.createElement('div')
  result.className = className
  Object.assign(result.style, style)
  return result
}

function textBoundary(row: HTMLElement, column: number): number | undefined {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode() as Text | null
  if (!node && column === 0) return row.getBoundingClientRect().left
  let remaining = column
  while (node) {
    const { length } = node.data
    if (remaining <= length) {
      if (!length) return row.getBoundingClientRect().left
      const range = document.createRange()
      range.setStart(node, Math.max(0, remaining - 1)); range.setEnd(node, Math.max(1, remaining))
      const { left, right } = range.getBoundingClientRect()
      return remaining === 0 ? left : right
    }
    remaining -= length
    node = walker.nextNode() as Text | null
  }
  return undefined
}

// The editor renders only visible rows, without their number. Look for the text
// of the row next to the expected position, which also finds it in wrapped or
// partly scrolled editors.
function renderedRow(rows: HTMLElement | null, line: string, top: number): HTMLElement | undefined {
  let closest: HTMLElement | undefined, distance = Infinity
  for (const candidate of rows?.querySelectorAll<HTMLElement>('.EditorRow') ?? []) {
    if (candidate.textContent !== line) continue
    const candidateDistance = Math.abs(candidate.getBoundingClientRect().top - top)
    if (candidateDistance < distance) { closest = candidate; distance = candidateDistance }
  }
  return closest
}

/** Draws the cursors of the others above the native editors, which have no such layer. */
export class PresenceOverlay {
  private editors: EditorPresence[] = []
  private readonly overlays = new Map<number, { element: HTMLElement; content: string }>()
  private frame = 0

  update(editors: EditorPresence[]): void {
    this.editors = editors
    this.draw()
  }
  /** The editors render on their own time, so measure again after they did. */
  schedule(): void {
    if (this.overlays.size) this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.draw() })
  }
  dispose(): void {
    cancelAnimationFrame(this.frame)
    for (const { element } of this.overlays.values()) element.remove()
    this.overlays.clear()
  }

  private draw(): void {
    const live = new Set<number>()
    for (const { uid, view, cursors } of this.editors) {
      const editor = document.querySelector<HTMLElement>(`.Editor[data-uid="${uid}"]`)
      if (!editor) continue
      live.add(uid)
      let overlay = this.overlays.get(uid)
      if (!overlay) {
        overlay = { element: element('collaboration-presence'), content: '' }
        document.body.append(overlay.element)
        this.overlays.set(uid, overlay)
      }
      const { left, top, width, height } = editor.getBoundingClientRect()
      const next = element('collaboration-presence', { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
      next.append(...cursors.flatMap(cursor => this.cursor(cursor, view, editor, left, top)))
      // Changing the document unnecessarily would cause the next measurement.
      if (overlay.content === next.outerHTML) continue
      overlay.content = next.outerHTML
      overlay.element.replaceWith(next)
      overlay.element = next
    }
    for (const [uid, { element }] of this.overlays) if (!live.has(uid)) { element.remove(); this.overlays.delete(uid) }
  }
  private cursor({ id, name, color, row, column, line, selection }: RemoteCursor, view: EditorView, editor: HTMLElement, left: number, top: number): HTMLElement[] {
    const rows = editor.querySelector<HTMLElement>('.EditorRows')
    // The text starts after the line numbers.
    const gutter = rows ? rows.getBoundingClientRect().left - left : 50
    const place = (row: number, line: string, column: number): { x: number; y: number; height: number } => {
      const y = row * view.rowHeight - view.deltaY
      const rendered = renderedRow(rows, line, top + y), rect = rendered?.getBoundingClientRect()
      const x = rendered && textBoundary(rendered, column)
      return { x: x === undefined ? gutter + column * view.charWidth - view.deltaX : x - left, y: rect ? rect.top - top : y, height: rect?.height ?? view.rowHeight }
    }
    const { x, y, height } = place(row, line, column)
    const caret = element('remote-cursor', { left: `${x}px`, top: `${y}px`, height: `${height}px`, borderColor: color })
    caret.dataset.participant = id
    const label = document.createElement('span'), avatar = document.createElement('span')
    label.className = 'remote-cursor-label'; label.style.backgroundColor = color
    avatar.className = 'collaboration-avatar'; avatar.textContent = name.slice(0, 1).toUpperCase(); avatar.setAttribute('aria-hidden', 'true')
    label.append(avatar, document.createTextNode(name)); caret.append(label)
    return [caret, ...selection.map(({ row, start, end, line }) => {
      const from = place(row, line, start), to = place(row, line, end)
      return element('remote-selection', { backgroundColor: color, left: `${from.x}px`, top: `${from.y}px`, width: `${to.x - from.x}px`, height: `${from.height}px` })
    })]
  }
}
