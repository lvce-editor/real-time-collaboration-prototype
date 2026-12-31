import * as Y from 'yjs'
import { applyLocalText, localOrigin, offsetAt, positionAt } from './binding.ts'

/** Replaces `deleted` characters at `offset`. Several edits all refer to the text before the first one. */
export type TextEdit = { offset: number; deleted: number; inserted: string }
export type EditorHost = {
  /** Fails when the editor text is not at `version` any more, which means that an unseen local edit exists. */
  applyEdits: (file: string, version: number, edits: readonly TextEdit[]) => Promise<{ applied: boolean; version: number }>
  onError: (error: unknown) => void
  /** The editor and the position of cursors in it agree again. */
  onSynced: (file: string) => void
}
type Open = {
  version: number
  text: string
  /**
   * The project as the editor of this file shows it: `text` is the content of this
   * file here. Local edits are made in it, at the position the user saw, and Yjs
   * merges them into the project. Missing until the editor shows the project text.
   */
  replica: Y.Doc | undefined
  applying: boolean
  /** Edits reported while an own edit is on its way. Their version tells which came first. */
  held: { version: number; edit: TextEdit }[]
  outdated: boolean
  /** The last remote edit was refused, so it waits for the local edit in between. */
  refused: boolean
}

export const applyEdit = (text: string, { offset, deleted, inserted }: TextEdit): string => text.slice(0, offset) + inserted + text.slice(offset + deleted)

/** The single edit that turns one text into the other. */
export function editBetween(before: string, after: string): TextEdit {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let endBefore = before.length, endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter-- }
  return { offset: start, deleted: endBefore - start, inserted: after.slice(start, endAfter) }
}

/** Moves an edit so that it can follow `other`, when both were made to the same text. */
export function rebaseEdit(edit: TextEdit, other: TextEdit): TextEdit {
  const move = (offset: number): number => {
    if (offset < other.offset || (offset === other.offset && !other.deleted && offset === edit.offset && edit.deleted)) return offset
    if (offset >= other.offset + other.deleted) return offset + other.inserted.length - other.deleted
    return other.offset + other.inserted.length
  }
  const start = move(edit.offset), end = Math.max(start, move(edit.offset + edit.deleted))
  return { offset: start, deleted: end - start, inserted: edit.inserted }
}

/** Edits of one Yjs text change, relative to the text before it. */
export function editsOf(delta: readonly { retain?: number; insert?: unknown; delete?: number }[]): TextEdit[] {
  const edits: TextEdit[] = []
  let offset = 0
  for (const { retain, insert, delete: deleted } of delta) {
    if (retain) { offset += retain; continue }
    const last = edits.at(-1)
    const edit = last && last.offset + last.deleted === offset ? last : { offset, deleted: 0, inserted: '' }
    if (edit !== last) edits.push(edit)
    if (typeof insert === 'string') edit.inserted += insert
    if (deleted) { edit.deleted += deleted; offset += deleted }
  }
  return edits
}

const copyOf = (doc: Y.Doc): Y.Doc => {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

/**
 * Keeps native editors and the shared document equal. Neither side waits for the
 * other: users type into the editor directly, and remote edits carry the version
 * of the text they were computed for. The editor refuses an edit for an older
 * version, and it is computed again once the local edit in between has arrived.
 */
export class DocumentSync {
  private readonly host: EditorHost
  private readonly editors = new Map<string, Open>()
  private doc: Y.Doc | undefined
  private shared: (file: string) => boolean = () => false

  constructor(host: EditorHost) { this.host = host }

  /** Starts with a new project document, or stops when there is none. Editors keep their text until it is replaced. */
  attach(doc: Y.Doc | undefined, shared: (file: string) => boolean = () => false): void {
    this.doc = doc
    this.shared = shared
    for (const [file, editor] of this.editors) {
      this.release(editor)
      this.refresh(file)
    }
  }

  opened(file: string, version: number, text: string): void {
    const previous = this.editors.get(file)
    if (previous) this.release(previous)
    this.editors.set(file, { version, text, replica: undefined, applying: false, held: [], outdated: false, refused: false })
    this.refresh(file)
  }
  closed(file: string): void {
    const editor = this.editors.get(file)
    if (!editor) return
    this.release(editor)
    this.editors.delete(file)
  }

  /** The user edited the file. */
  changed(file: string, version: number, edit: TextEdit): void {
    const editor = this.editors.get(file)
    if (!editor || version <= editor.version) return
    if (editor.applying) { editor.held.push({ version, edit }); return }
    const before = editor.text, after = applyEdit(before, edit)
    editor.version = version
    editor.text = after
    if (!this.doc || !this.shared(file)) return
    if (editor.replica) {
      applyLocalText(editor.replica.getText(file), before, after)
      // The next step also corrects a surrogate pair that was split, which Yjs replaces.
      if (!editor.refused && this.doc.getText(file).toString() === after) { this.host.onSynced(file); return }
    } else {
      // The editor opened with an older text. Keep the edit, at its place in the current one.
      const text = this.doc.getText(file), current = text.toString()
      const moved = rebaseEdit(edit, editBetween(before, current))
      applyLocalText(text, current, applyEdit(current, moved))
    }
    this.refresh(file)
  }

  /** Call after others changed the file, or after the list of shared files changed. */
  refresh(file?: string): void {
    for (const [name, editor] of this.editors) {
      if (file !== undefined && name !== file) continue
      editor.outdated = true
      if (!editor.applying) void this.update(name, editor).catch(this.host.onError)
    }
  }

  textOf(file: string): string | undefined { return this.editors.get(file)?.text }

  /** Whether positions of this editor version can be translated. */
  isSynced(file: string, version?: number): boolean {
    const editor = this.editors.get(file)
    return !!editor?.replica && !editor.applying && (version === undefined || version === editor.version)
  }
  relativePosition(file: string, row: number, column: number): Y.RelativePosition | undefined {
    const editor = this.editors.get(file)
    return editor?.replica && Y.createRelativePositionFromTypeIndex(editor.replica.getText(file), offsetAt(editor.text, row, column))
  }
  /** Where the editor shows a position of the project, or nothing when it is in another file or not shown yet. */
  position(file: string, relative: Y.RelativePosition): [row: number, column: number] | undefined {
    const editor = this.editors.get(file)
    if (!editor?.replica) return undefined
    const absolute = Y.createAbsolutePositionFromRelativePosition(relative, editor.replica)
    return absolute?.type === editor.replica.getText(file) ? positionAt(editor.text, absolute.index) : undefined
  }

  private release(editor: Open): void {
    editor.replica?.destroy()
    editor.replica = undefined
  }

  private adopt(file: string, editor: Open, replica: Y.Doc): void {
    // Edits of one editor stay together under one author id.
    const author = editor.replica?.clientID
    this.release(editor)
    if (author !== undefined) replica.clientID = author
    editor.replica = replica
    replica.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === localOrigin && editor.replica === replica && this.doc) Y.applyUpdate(this.doc, update, localOrigin)
    })
    this.host.onSynced(file)
  }

  private async update(file: string, editor: Open): Promise<void> {
    while (editor.outdated && this.editors.get(file) === editor) {
      editor.outdated = editor.refused = false
      const { doc } = this
      if (!doc || !this.shared(file)) return
      const { replica, text, version } = editor
      const next = copyOf(replica ?? doc)
      let edits: TextEdit[] = []
      if (replica) {
        const missing = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(replica))
        next.getText(file).observe(event => { edits = editsOf(event.delta) })
        Y.applyUpdate(next, missing)
      } else {
        const target = next.getText(file).toString()
        if (target !== text) edits = [editBetween(text, target)]
      }
      const after = edits.reduceRight(applyEdit, text)
      if (after !== next.getText(file).toString()) {
        // Replace what differs instead.
        next.destroy()
        this.release(editor)
        editor.outdated = true
        continue
      }
      if (!edits.length) { this.adopt(file, editor, next); continue }
      editor.applying = true
      let result
      try { result = await this.host.applyEdits(file, version, edits) }
      catch (error) { next.destroy(); throw error }
      finally { editor.applying = false }
      if (this.editors.get(file) !== editor) { next.destroy(); return }
      if (result.applied) {
        editor.version = result.version
        editor.text = after
        // The project can have been replaced meanwhile, for example after reconnecting.
        if (this.doc === doc && editor.replica === replica) this.adopt(file, editor, next)
        else { next.destroy(); editor.outdated = true }
      } else {
        next.destroy()
        editor.refused = true
      }
      for (const { version, edit } of editor.held.splice(0)) this.changed(file, version, edit)
    }
  }
}
