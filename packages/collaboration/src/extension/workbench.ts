import { createOutputChannel, executeCommand, mkdir, openOutputView, registerStatusBarItemProvider, remove, showQuickInput, showQuickPick, writeFile } from '@lvce-editor/api'
import type { NoticeAction, StatusItem } from '../access-view.ts'
import type { TextEdit } from '../document-sync.ts'
import type { EditorView } from '../page-channel.ts'

const folder = 'memfs:///collaboration'
const root = `${folder}/`
export type DocumentEvent =
  | { type: 'open'; file: string; version: number; text: string }
  | { type: 'change'; file: string; version: number; edit: TextEdit }
  | { type: 'selection'; file: string; uid: number; version: number; selections: number[]; moved: boolean; view: EditorView }
  | { type: 'close' | 'blocked'; file: string }

/** Everything the session does with the editor. All of it goes through the extension API. */
export class Workbench {
  readonly execute = executeCommand as (command: string, ...args: any[]) => Promise<any>
  private readonly output = createOutputChannel('collaboration')
  private status: StatusItem = { icon: '', text: '', tooltip: '' }
  private readonly statusBar = registerStatusBarItemProvider({
    id: 'collaboration.status',
    getStatusBarItem: () => this.status.text ? {
      name: 'Collaboration', icon: this.status.icon, text: this.status.text, title: this.status.tooltip,
      ariaLabel: `${this.status.text}. ${this.status.tooltip}`, onClick: 'collaboration.controls',
    } : undefined,
  })
  private outputTail: Promise<void> = Promise.resolve()
  private lines: string[] = []

  setStatus(status: StatusItem): Promise<void> {
    this.status = status
    return this.statusBar.refresh()
  }
  /** Lines written during a request to the output are combined into the next one. */
  log(line: string): void {
    this.lines.push(line)
    if (this.lines.length === 1) this.outputTail = this.outputTail.then(() => this.output.append(`${this.lines.splice(0).join('\n')}\n`)).catch(console.error)
  }
  clearLog(): Promise<void> {
    this.lines = []
    return this.outputTail = this.outputTail.then(() => this.output.clear()).catch(console.error)
  }
  showLog(): Promise<void> { return openOutputView({ channel: 'collaboration' }) }
  async pick(actions: readonly { id?: string; label: string }[]): Promise<any> {
    return showQuickPick({ items: actions.map(action => ({ label: action.label, description: '', value: action as NoticeAction })) })
  }
  input(placeholder: string, value = ''): Promise<string | undefined> { return showQuickInput({ placeholder, value }) }

  /** Replaces the open folder with the files of a session. */
  async openProject(files: Record<string, string>): Promise<void> {
    await this.closeEditors()
    // Files of an earlier session.
    await remove(folder).catch(() => {})
    await mkdir(folder)
    for (const [file, text] of Object.entries(files)) await this.writeFile(file, text)
    await this.execute('Workspace.setPath', folder)
  }
  openFile(file: string): Promise<void> { return this.execute('Main.openUri', root + file) }
  closeEditors(): Promise<void> { return this.execute('Main.closeAllEditors') }
  async writeFile(file: string, text: string): Promise<void> {
    let path = folder
    for (const part of file.split('/').slice(0, -1)) {
      path += `/${part}`
      await mkdir(path)
    }
    await writeFile(root + file, text)
  }
  refreshExplorer(): Promise<void> { return this.execute('Layout.handleWorkspaceRefresh', {}) }

  // The next commands are added to the pinned editor worker, see text-document.js.
  observeDocuments(): Promise<void> { return this.execute('TextDocument.observe', root, 'collaboration.documents') }
  setReadOnly(readOnly: boolean): Promise<void> { return this.execute('TextDocument.setReadOnly', root, readOnly) }
  applyEdits(file: string, version: number, edits: readonly TextEdit[]): Promise<{ applied: boolean; version: number }> {
    return this.execute('TextDocument.applyEdits', root + file, version, edits)
  }
}

export const documentEvent = ({ uri, ...event }: any): DocumentEvent => ({ ...event, file: uri.slice(root.length) })
