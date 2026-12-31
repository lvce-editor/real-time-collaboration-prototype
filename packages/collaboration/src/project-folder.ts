import { randomUUID } from 'node:crypto'
import { constants, watch, type FSWatcher, type Stats } from 'node:fs'
import { access, chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import * as Y from 'yjs'
import { applyLocalText } from './native/binding.ts'
import { canAddProjectFile, isProjectPath, maxProjectFiles, maxProjectLength, sampleFiles } from './project-files.ts'

/** The live session, which stays the authority while participants edit. */
export type LiveProject = {
  doc: Y.Doc
  files: readonly string[]
  addFile: (file: string) => void
  applyUpdate: (update: Uint8Array) => void
}
type DiskFile = { text: string; crlf: boolean; version: string; modified: number }
// What the folder and the session last agreed on. The document state makes it
// possible to merge a later change on disk with edits made since then.
type SyncedFile = { text: string; crlf: boolean; state: Uint8Array }

const syncDelay = 200
// Programs often empty a file before they write it. Reading it in between would
// drop its text, and replacing it would lose what the program writes afterwards.
const settleTime = 200
// After a failed write, and while the system cannot watch the folder.
const retryDelay = 1000
const maxFileBytes = 8_000_000
const maxFolderEntries = 10_000
const ignoredNames = new Set(['.git', 'node_modules'])
// Windows ignores the case and trailing dots and spaces of a name.
const isIgnored = (name: string): boolean => ignoredNames.has(name.toLowerCase().replace(/[. ]+$/, ''))
const versionOf = (stats: Stats): string => `${stats.ino}:${stats.size}:${stats.mtimeMs}`
const isCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException)?.code === code
const ifExists = <T>(result: Promise<T>): Promise<T | undefined> => result.catch(error => {
  if (isCode(error, 'ENOENT')) return undefined
  throw error
})

/**
 * Keeps the text files of one folder and a session equal. Binary files, symbolic
 * links, `.git`, `node_modules` and names that a project cannot contain are
 * neither shared nor written.
 */
export class ProjectFolder {
  readonly path: string
  private readonly log: (message: string) => void
  private project: LiveProject | undefined
  private loaded = new Map<string, DiskFile>()
  private readonly synced = new Map<string, SyncedFile>()
  private readonly watchers = new Map<string, { identity: string; watcher: FSWatcher }>()
  private readonly reported = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private due = 0
  private unwatched = false
  private unsettled = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(path: string, log: (message: string) => void = message => console.info(`[collaboration] ${message}`)) {
    this.path = path
    this.log = log
  }

  /** Reads the project. A folder without any text file receives the sample files. */
  load(): Promise<Record<string, string>> {
    return this.enqueue(async () => {
      await mkdir(this.path, { recursive: true })
      if (!await this.read()) {
        for (const [file, text] of Object.entries(sampleFiles)) {
          await mkdir(dirname(join(this.path, file)), { recursive: true })
          await writeFile(join(this.path, file), text, { flag: 'wx' })
        }
        await this.read()
      }
      return Object.fromEntries([...this.loaded].map(([file, { text }]) => [file, text]))
    })
  }

  /** Starts syncing with a session that was created from the loaded files. */
  start(project: LiveProject): void {
    this.project = project
    const state = Y.encodeStateAsUpdate(project.doc)
    this.synced.clear()
    for (const [file, { text, crlf }] of this.loaded) this.synced.set(file, { text, crlf, state })
    this.schedule(0)
  }

  /** Call after each change of the session. Changes are combined into one write. */
  schedule(delay = syncDelay): void {
    if (!this.project) return
    const due = Date.now() + delay
    if (this.timer && this.due <= due) return
    clearTimeout(this.timer)
    this.due = due
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.enqueue(() => this.sync()).catch(error => this.report('', String(error)))
    }, delay)
  }

  /** Writes pending changes, then stops syncing. */
  stop(): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.sync()
        if (this.unsettled) {
          await new Promise(resolve => setTimeout(resolve, settleTime))
          await this.sync(true)
        }
      } catch (error) {
        this.log(`could not save ${this.path}: ${error}`)
      } finally {
        this.project = undefined
        clearTimeout(this.timer)
        this.timer = undefined
        for (const { watcher } of this.watchers.values()) watcher.close()
        this.watchers.clear()
      }
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => {})
    return result
  }

  private report(file: string, reason: string): void {
    const message = file ? `${file}: ${reason}` : reason
    if (this.reported.has(message)) return
    this.reported.add(message)
    this.log(message)
  }

  private async read(): Promise<number> {
    this.loaded = new Map()
    for (const file of await this.scan()) {
      const disk = await this.readText(file)
      if (!disk) continue
      this.loaded.set(file, disk)
      if (this.loaded.size > maxProjectFiles) break
    }
    const length = JSON.stringify(Object.fromEntries([...this.loaded].map(([file, { text }]) => [file, text]))).length
    if (this.loaded.size > maxProjectFiles || length > maxProjectLength) throw new Error(`Project limit: 100 text files / 500 kB, exceeded by ${this.path}`)
    return this.loaded.size
  }

  private async scan(): Promise<string[]> {
    const files: string[] = [], directories = new Set<string>()
    let entries = 0
    const walk = async (directory: string): Promise<void> => {
      directories.add(directory)
      // Watching first, so that nothing created during the scan is missed.
      await this.watch(directory)
      const listing = readdir(join(this.path, directory), { withFileTypes: true })
      for (const entry of await (directory ? ifExists(listing) : listing) ?? []) {
        if (++entries > maxFolderEntries) throw new Error(`Too many files in ${this.path}`)
        if (isIgnored(entry.name)) continue
        const path = directory ? `${directory}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(path)
        else if (entry.isFile() && isProjectPath(path)) files.push(path)
        else this.report(path, 'not shared, unsupported name or file type')
      }
    }
    await walk('')
    for (const [directory, { watcher }] of this.watchers) {
      if (directories.has(directory)) continue
      watcher.close()
      this.watchers.delete(directory)
    }
    return files.sort()
  }

  private async watch(directory: string): Promise<void> {
    if (!this.project) return
    const path = join(this.path, directory)
    const stats = await ifExists(lstat(path))
    if (!stats) return
    // A folder that was deleted and created again needs a new watcher.
    const identity = `${stats.ino}:${stats.birthtimeMs}`
    const previous = this.watchers.get(directory)
    if (previous?.identity === identity) return
    previous?.watcher.close()
    this.watchers.delete(directory)
    try {
      const watcher = watch(path, { persistent: false }, () => this.schedule())
      watcher.on('error', () => {
        watcher.close()
        if (this.watchers.get(directory)?.watcher === watcher) this.watchers.delete(directory)
        this.schedule()
      })
      this.watchers.set(directory, { identity, watcher })
    } catch (error) {
      // For example when other programs use all inotify instances of the user.
      this.unwatched = true
      this.report('', `checking ${this.path} for changes every second, because watching failed: ${(error as Error).message}`)
    }
  }

  // Returns undefined for a missing file and null for one that is not text.
  private async readText(file: string): Promise<DiskFile | undefined | null> {
    const path = join(this.path, file)
    const stats = await ifExists(lstat(path))
    if (!stats) return undefined
    if (stats.isFile() && stats.size <= maxFileBytes) {
      const bytes = await ifExists(readFile(path))
      if (!bytes) return undefined
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        // The version is from before the read and the time from after it, so that
        // a write during the read is noticed by both checks.
        const { mtimeMs } = await ifExists(lstat(path)) ?? stats
        if (!text.includes('\0')) return { text: text.replace(/\r\n?/g, '\n'), crlf: text.includes('\r\n'), version: versionOf(stats), modified: mtimeMs }
      } catch {}
    }
    this.report(file, 'not shared, only UTF-8 text files are supported')
    return null
  }

  private async sync(final = false): Promise<void> {
    const { project } = this
    if (!project) return
    this.unwatched = this.unsettled = false
    const onDisk = new Set(await this.scan())
    if (this.unwatched) this.schedule(retryDelay)
    for (const file of new Set([...project.files, ...onDisk])) {
      try {
        await this.syncFile(project, file, onDisk.has(file), final)
      } catch (error) {
        this.report(file, `not saved, ${error}`)
        this.schedule(retryDelay)
      }
    }
  }

  private async syncFile(project: LiveProject, file: string, exists: boolean, final: boolean): Promise<void> {
    const disk = exists ? await this.readText(file) : undefined
    // Never overwrite content that the session cannot represent.
    if (disk === null) return
    const synced = this.synced.get(file)
    if (!final && disk && disk.text !== synced?.text && Math.abs(Date.now() - disk.modified) < settleTime) {
      this.postpone()
      return
    }
    if (disk && !this.receive(project, file, disk, synced)) return
    const text = project.doc.getText(file).toString()
    // A file that was deleted on disk returns only when somebody edits it.
    if (!disk && text === synced?.text) return
    const crlf = (disk ?? synced)?.crlf ?? false
    const state = text === synced?.text ? synced.state : Y.encodeStateAsUpdate(project.doc)
    if (text !== disk?.text && !await this.write(file, crlf ? text.replaceAll('\n', '\r\n') : text, disk?.version)) return
    this.synced.set(file, { text, crlf, state })
  }

  // Brings a change made on disk into the session. It is applied to the state
  // that was last synced, so that edits made by participants since then survive.
  private receive(project: LiveProject, file: string, disk: DiskFile, synced: SyncedFile | undefined): boolean {
    const isNew = !project.files.includes(file)
    const before = synced?.text ?? ''
    const changed = disk.text !== before && disk.text !== project.doc.getText(file).toString()
    if (!isNew && !changed) return true
    const length = project.files.reduce((sum, other) => other === file ? sum : sum + project.doc.getText(other).length, disk.text.length)
    if (length > maxProjectLength || isNew && !canAddProjectFile(project.files, file)) {
      this.report(file, 'change on disk ignored, project limit: 100 text files / 500 kB')
      return false
    }
    if (isNew) project.addFile(file)
    if (!changed) return true
    const doc = new Y.Doc()
    try {
      if (synced) Y.applyUpdate(doc, synced.state)
      const vector = Y.encodeStateVector(doc)
      applyLocalText(doc.getText(file), before, disk.text)
      project.applyUpdate(Y.encodeStateAsUpdate(doc, vector))
    } finally { doc.destroy() }
    return true
  }

  // Another program is changing the file. Continue once it is done.
  private postpone(): void {
    this.unsettled = true
    this.schedule(settleTime)
  }

  private async write(file: string, content: string, version: string | undefined): Promise<boolean> {
    // Participants choose the names of new files. They must not reach outside of
    // the folder through a link, or replace files that are not shared.
    const parts = file.split('/')
    if (parts.some(isIgnored)) { this.report(file, 'not saved, this name is not shared'); return false }
    let directory = this.path
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part)
      const stats = await ifExists(lstat(directory))
      if (!stats) await mkdir(directory)
      else if (!stats.isDirectory()) { this.report(file, 'not saved, its folder is a link or a file'); return false }
    }
    const path = join(this.path, file)
    const stats = await ifExists(lstat(path))
    if (stats && (version === undefined || !stats.isFile())) { this.report(file, 'not saved, another file has this name'); return false }
    if (stats) await access(path, constants.W_OK)
    // Not a valid project path, so a leftover is never shared.
    const temporary = join(directory, `.${basename(file).slice(0, 100)}~${randomUUID()}`)
    try {
      await writeFile(temporary, content, { flag: 'wx' })
      if (stats) await chmod(temporary, stats.mode)
      const current = await ifExists(lstat(path))
      if ((current && versionOf(current)) !== version) {
        await rm(temporary, { force: true })
        this.postpone()
        return false
      }
      await rename(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    return true
  }
}
