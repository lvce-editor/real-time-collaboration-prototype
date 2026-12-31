import { cp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { patchEditorSource } from './editor-patch.ts'

export async function buildWorkbench(output: string) {
  const require = createRequire(import.meta.url)
  const root = dirname(require.resolve('@lvce-editor/static-server/package.json'))
  const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
  if (config.version !== '0.118.22' || config.commit !== '56b33a7') throw new Error('Unsupported LVCE workbench artifact')
  await cp(join(root, 'static'), join(output, 'workbench'), { recursive: true })
  const base = join(output, 'workbench', config.commit, 'packages')
  const replace = async (file: string, patches: [string, string][]) => {
    let source = await readFile(file, 'utf8')
    for (const [before, after] of patches) {
      if (source.split(before).length !== 2) throw new Error(`Unsupported workbench hook: ${before}`)
      source = source.replace(before, after)
    }
    await writeFile(file, source)
  }
  await replace(join(output, 'workbench/index.html'), [
    ['</head>', '<link rel="stylesheet" href="/collaboration.css"><script type="module" src="/workbench-client.js"></script></head>'],
  ])
  const editorFile = join(base, 'editor-worker/dist/editorWorkerMain.js')
  await writeFile(editorFile, patchEditorSource(await readFile(editorFile, 'utf8'), '19.60.2', await readFile(new URL('../patches/editor-collaboration.js', import.meta.url), 'utf8')))
  await replace(join(base, 'renderer-process/dist/rendererProcessMain.js'), [
    ['const platform = Remote;', 'const platform = Web;'],
    ['const send = (method, uid, ...args) => {', `const send = (method, uid, ...args) => {
  if (method === 'Viewlet.executeViewletCommand' && get$b(uid)?.state?.$Viewlet?.classList.contains('Editor') && globalThis.lvceCollaboration && !['handleFocus', 'handleBlur', '__renderPending'].includes(args[0])) {
    globalThis.lvceCollaboration.localUid(uid, ...args).catch(console.error);
    return;
  }`],
    ['  preventDefault(event);\n  handleMatchingKeyBinding(identifier);', `  preventDefault(event);
  if (globalThis.lvceCollaboration && event.target instanceof Element && event.target.closest('.Editor')) {
    globalThis.lvceCollaboration.keyBinding(identifier);
    return;
  }
  handleMatchingKeyBinding(identifier);`],
    ['const commandMap = {', `const commandMap = {
  'Collaboration.local': (...args) => globalThis.lvceCollaboration.local(...args),
  'Collaboration.action': (...args) => globalThis.lvceCollaboration.action(...args),
  'Collaboration.previewNotify': (...args) => globalThis.lvceCollaboration?.preview(...args),`],
  ])
  await replace(join(base, 'renderer-worker/dist/rendererWorkerMain.js'), [
    ['const platform = Remote;', 'const platform = Web$1;'],
    ['const runEditorCommand = async (editor, fullId, restArgs, preserveFocus = false) => {', `const runEditorCommand = async (editor, fullId, restArgs, preserveFocus = false) => {
  if (editor.uri.startsWith('memfs:///collaboration/') && !['Editor.loadContent', 'Editor.updateDiagnostics', 'Editor.handleFocus', 'Editor.handleBlur', 'Editor.resize'].includes(fullId)) return state$A.rpc.invoke('Collaboration.local', editor, fullId, restArgs, preserveFocus);`],
    // A saved layout outlives its session. Restoring a shared preview from it would
    // show a stale page and resize the workbench while the session opens its editor.
    ['  const stateToRestore = restore ? savedState : undefined;', `  const stateToRestore = restore ? {
    ...savedState,
    ...(isSharedPreviewUrl(savedState?.previewUri) ? { previewUri: '', previewVisible: false } : {}),
    ...(isSharedPreviewUrl(savedState?.secondaryPreviewUri) ? { secondaryPreviewUri: '', secondaryPreviewVisible: false } : {})
  } : undefined;`],
    ['  const savedTabs = getTabsFromSavedState(savedState);', `  if (savedState?.tabs?.some(tab => isSharedPreviewUrl(tab?.iframeSrc))) {
    const tabs = savedState.tabs.filter(tab => !isSharedPreviewUrl(tab?.iframeSrc));
    savedState = tabs.length > 0 ? { ...savedState, iframeSrc: tabs[0].iframeSrc, selectedTabIndex: 0, tabs } : undefined;
  }
  const savedTabs = getTabsFromSavedState(savedState);`],
    // Like the native editor, reconcile$1 applies widget ownership declarations in
    // the worker. The renderer process rejects them, which would lose the edit.
    ['const commandMap = {', `const isSharedPreviewUrl = url => isHtmlPreviewUrl(url) && decode(url).startsWith('memfs:///collaboration/');
const commandMap = {
  'Collaboration.raw': async (editor, command, args, preserveFocus) => {
    await actualInvoke(command, editor.uid, ...args);
    const rendered = await renderPendingEditors(editor, preserveFocus);
    // Like the native editor, reconcile$1 applies widget ownership declarations in
    // the worker, and focus commands (Viewlet.setFocusContext and friends) are applied
    // by updateDynamicFocusContext. The renderer process has no handler for either,
    // so only the remaining commands are forwarded.
    const commands = reconcile$1(rendered.commands);
    updateDynamicFocusContext(commands);
    await invoke$K('Viewlet.executeCommands', commands.map(c => typeof c[0] === 'string' && c[0].startsWith('Viewlet.') ? c : ['Viewlet.send', editor.uid, ...c]));
    return { ...rendered, commands };
  },
  // Settles once an editor command was applied. Other commands may wait for the
  // user, for example in a quick pick, and must not hold back later input.
  'Collaboration.keyBinding': async (identifier) => {
    const done = handleKeyBinding$1(identifier);
    if (getKeyBinding(identifier)?.command.startsWith('Editor')) await done;
    else done.catch(error => console.error(error));
  },
  'Collaboration.state': (uid) => actualInvoke('Collaboration.state', uid),
  'Collaboration.editors': () => Object.values(getAllInstances()).filter(x => x.state?.uri?.startsWith('memfs:///collaboration/') && (x.moduleId === 'Editor' || x.moduleId === 'EditorText')).map(x => x.state),
  'Collaboration.snapshot': async (editor, text, selections) => {
    await actualInvoke('Collaboration.snapshot', editor.uid, text, selections);
    const state = await renderPendingEditors(editor, true);
    await invoke$K('Viewlet.executeCommands', reconcile$1(state.commands.map(c => typeof c[0] === 'string' && c[0].startsWith('Viewlet.') ? c : ['Viewlet.send', editor.uid, ...c])));
  },
  'Collaboration.workspace': async (files) => {
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    if (main) await execute$8('Viewlet.executeViewletCommand', main.state.uid, 'closeAllEditors');
    await invoke$N('FileSystem.mkdir', 'memfs:///collaboration');
    for (const [name, text] of Object.entries(files)) {
      const parts = name.split('/'); parts.pop();
      let path = 'memfs:///collaboration';
      for (const part of parts) { path += '/' + part; await invoke$N('FileSystem.mkdir', path); }
      await writeFile$f('memfs:///collaboration/' + name, text);
    }
    await setPath('memfs:///collaboration');
  },
  'Collaboration.openFile': async (uri) => {
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    return execute$8('Viewlet.executeViewletCommand', main.state.uid, 'openUri', uri);
  },
  'Collaboration.writeFile': (name, text) => writeFile$f('memfs:///collaboration/' + name, text),
  'Collaboration.log': async (text) => {
    await writeFile$f('memfs:///collaboration-output.txt', text);
    const output = Object.values(getAllInstances()).find(x => x.moduleId === 'Output');
    if (output) await execute$8('Viewlet.executeViewletCommand', output.state.uid, 'refresh');
  },
  'Collaboration.output': async () => {
    const layout = Object.values(getAllInstances()).find(x => x.moduleId === 'Layout');
    await execute$8('Viewlet.executeViewletCommand', layout.state.uid, 'showPanel', 'Output');
    const output = Object.values(getAllInstances()).find(x => x.moduleId === 'Output');
    if (output) await execute$8('Viewlet.executeViewletCommand', output.state.uid, 'selectChannel', 'Collaboration');
  },
  'Collaboration.closeEditors': async () => {
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    if (main) await execute$8('Viewlet.executeViewletCommand', main.state.uid, 'closeAllEditors');
  },
  'Collaboration.previewNotify': (...args) => state$A.rpc.invoke('Collaboration.previewNotify', ...args),
  'Collaboration.previewSetMode': (mode) => PreviewWorker.invoke('Collaboration.previewSetMode', mode),
  'Collaboration.previewMirror': (mirror) => PreviewWorker.invoke('Collaboration.previewMirror', mirror),
  'Collaboration.previewEvent': (method, args) => PreviewWorker.invoke('Collaboration.previewEvent', method, args),
  'Collaboration.previewRender': (uid) => executeViewletCommand(uid, 'rerender'),
  'Collaboration.previewFilesChanged': async (files) => {
    for (const [name, text] of Object.entries(files)) await writeFile$f('memfs:///collaboration/' + name, text);
    await PreviewWorker.invoke('Collaboration.previewFilesChanged', Object.keys(files));
  },
  'Collaboration.previewOpen': async (file, replace = false) => {
    const uri = 'memfs:///collaboration/' + file;
    if (Object.values(getAllInstances()).some(x => x.moduleId === 'Preview' && x.state?.uri === uri)) return;
    if (replace) await commandMap['Collaboration.previewClose']();
    await execute$8('Layout.showPreview', uri);
  },
  'Collaboration.previewClose': async () => {
    const isShared = tab => isSharedPreviewUrl(tab.iframeSrc);
    let closed = 0;
    for (const browser of Object.values(getAllInstances()).filter(x => x.moduleId === 'SimpleBrowser' && x.state?.tabs?.some(isShared))) {
      const { tabs, uid } = browser.state;
      const layout = Object.values(getAllInstances()).find(x => x.moduleId === 'Layout')?.state;
      closed += tabs.filter(isShared).length;
      if (tabs.every(isShared) && layout?.previewId === uid) await execute$8('Layout.hidePreview');
      else if (tabs.every(isShared) && layout?.secondaryPreviewId === uid) await execute$8('Layout.hideSecondaryPreview');
      else for (let i = tabs.length - 1; i >= 0; i--) if (isShared(tabs[i])) await executeViewletCommand(uid, 'closeTab', i);
    }
    return closed;
  },
  'Collaboration.pick': (items) => showQuickPick({items: items.map(item => ({...item, value: item}))}),
  'Collaboration.input': (options) => showQuickInput(options),
  'Collaboration.controls': (...args) => state$A.rpc.invoke('Collaboration.action', ...args),`],
    // Workers call the renderer worker through its command registry.
    ['Object.assign(commandMapRef, commandMap);', `Object.assign(commandMapRef, commandMap);
  for (const id of ['Collaboration.previewNotify', 'Collaboration.previewRender']) register$2(id, commandMap[id]);`],
    ['return extensions.flatMap(getCommandsFromExtension);', `return [...extensions.flatMap(getCommandsFromExtension), { id: 'Collaboration.controls', label: 'Collaboration: Session controls' }];`],
    ["const executeCommand = async (id, ...args) => {", "const executeCommand = async (id, ...args) => {\n  if (id === 'Collaboration.controls') return state$A.rpc.invoke('Collaboration.action', ...args);"],
  ])
  await replace(join(base, 'preview-worker/dist/previewWorkerMain.js'), [
    ['const existingCommandMap = {', `${await readFile(new URL('../patches/preview-collaboration.js', import.meta.url), 'utf8')}\nconst existingCommandMap = {`],
    ["  'Preview.logWarning': logWarning", `  'Preview.logWarning': logWarning,
  'Collaboration.previewSetMode': collaborationSetMode,
  'Collaboration.previewMirror': collaborationSetMirror,
  'Collaboration.previewFilesChanged': collaborationFilesChanged,
  'Collaboration.previewEvent': collaborationPreviewEvent`],
    // Guests render the published state instead of loading and executing the page.
    ['const updateContent = async (state, uri) => {', `const updateContent = async (state, uri) => {
  if (isCollaborationMirror(uri)) return { ...state, ...collaborationLoadMirror(uri) };`],
    ['const callAndUpdate = async (state, method, ...args) => {', `const callAndUpdate = async (state, method, ...args) => {
  if (isCollaborationMirror(state.uri)) {
    collaborationNotify('event', { args, method: method.slice('SandBox.'.length) });
    return state;
  }`],
    ['const render2 = (uid, diffResult) => {', 'const render2 = (uid, diffResult) => {\n  collaborationRendered(uid);'],
    ['  dispose$1(uid);', '  dispose$1(uid);\n  collaborationDisposed(uid);'],
    ["  await invoke('Preview.rerender');\n  return state;", `  if (isCollaborationUri(state.uri)) await invoke('Collaboration.previewRender', state.uid);
  else await invoke('Preview.rerender');
  return state;`],
    // Shared files refresh from the collaborative document, for local and remote edits alike.
    ['    if (!state.uri) {\n      continue;', '    if (!state.uri || isCollaborationUri(state.uri)) {\n      continue;'],
    ['    if (await updatePreviewForChangedEditor(', '    if (!isCollaborationUri(state.uri) && await updatePreviewForChangedEditor('],
    ['const getLinkedStyleSheetCss = state => {', `const getLinkedStyleSheetCss = state => {
  const collaborationCss = collaborationLinkedCss.get(state.uid);
  if (collaborationCss) return collaborationCss;`],
    ["  await sandboxRpc.invoke('SandBox.loadContent', uid, width, height, content, scripts);", `  collaborationLinkedCss.delete(uid);
  if (collaborationMode === 'host') collaborationLinkedCss.set(uid, getLinkedStyleSheetCss(state));
  await sandboxRpc.invoke('SandBox.loadContent', uid, width, height, content, scripts);`],
  ])
  await replace(join(base, 'preview-sandbox-worker/dist/previewSandBoxWorkerMain.js'), [
    // Ids are never reused, so an event for a page that has since been reloaded
    // cannot reach an unrelated element of the new page.
    ['const getOrCreateHdId = (node, context) => {', 'let collaborationNextId = 0;\nconst getOrCreateHdId = (node, context) => {'],
    ['  const hdId = String(context.nextId++);', '  const hdId = `e${++collaborationNextId}`;'],
  ])
  await replace(join(base, 'main-area-worker/dist/mainAreaWorkerMain.js'), [
    ['const getViewletModuleId$1 = async (uri, opener, applicationId) => {', "const getViewletModuleId$1 = async (uri, opener, applicationId) => {\n  if (uri.startsWith('memfs:///collaboration/')) return 'Editor';"],
  ])
  await replace(join(base, 'output-view/dist/outputViewWorkerMain.js'), [
    ['const getExtensionOptions = async () => {', "const getExtensionOptions = async () => {\n  const collaboration = { id: 'Collaboration', label: 'Collaboration', uri: 'memfs:///collaboration-output.txt' };"],
    ['return channels;', 'return [collaboration, ...channels];'],
    ["error(error$1);\n    return [];", "error(error$1);\n    return [collaboration];"],
  ])
}
