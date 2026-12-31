import { cp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { patchEditorSource } from './editor-patch.ts'

// The Web platform reads its extension list from config/extensions.json. The static
// package does not ship that file, so the renderer loads no language contributions:
// file icons fall back to the default and editors show no syntax highlighting.
// The upstream static build writes the same manifests, each with its served path.
const getExtensionManifests = async (extensions: string, commit: string) => {
  const manifests = []
  for (const entry of await readdir(extensions, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifest = JSON.parse(await readFile(join(extensions, entry.name, 'extension.json'), 'utf8'))
    manifests.push({ ...manifest, path: `/${commit}/extensions/${entry.name}` })
  }
  return manifests
}

export async function buildWorkbench(output: string) {
  const require = createRequire(import.meta.url)
  const root = dirname(require.resolve('@lvce-editor/static-server/package.json'))
  const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
  if (config.version !== '0.131.12' || config.commit !== '6803dac') throw new Error('Unsupported LVCE workbench artifact')
  await cp(join(root, 'static'), join(output, 'workbench'), { recursive: true })
  const commitDirectory = join(output, 'workbench', config.commit)
  await writeFile(join(commitDirectory, 'config/extensions.json'), JSON.stringify(await getExtensionManifests(join(commitDirectory, 'extensions'), config.commit)))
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
  await writeFile(editorFile, patchEditorSource(await readFile(editorFile, 'utf8'), '19.89.9', await readFile(new URL('../patches/editor-collaboration.js', import.meta.url), 'utf8')))
  await replace(join(base, 'renderer-process/dist/rendererProcessMain.js'), [
    ['const platform = getPlatform();', 'const platform = Web;'],
    // After the scroll speed was applied, like events for the native editor worker.
    ['    args = apply(uid, args);', `    args = apply(uid, args);
    if (get$b(uid)?.state?.$Viewlet?.classList.contains('Editor') && globalThis.lvceCollaboration && !['handleFocus', 'handleBlur', '__renderPending'].includes(args[0])) {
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
    // The renderer worker is an esbuild bundle: modules initialize on first use and
    // declare their functions as reassigned variables.
    ['      return Remote;\n    };\n    platform = getPlatform();', '      return Web;\n    };\n    platform = getPlatform();'],
    ['  await Workbench2.startup(initData, Platform.getPlatform(), AssetDir.assetDir);', `  init_ExtensionHostQuickPick();
  init_FileSystemMemory();
  init_HtmlPreviewUrl();
  init_LayoutWidgets();
  init_PreviewWorker2();
  init_SimpleBrowserWorker();
  init_StatusBarWorker();
  init_UpdateDynamicFocusContext();
  init_WrapEditorCommands();
  collaborationStartup = Workbench2.startup(initData, Platform.getPlatform(), AssetDir.assetDir);
  await collaborationStartup;`],
    ['runEditorCommand = async (editor, fullId, restArgs, preserveFocus = false) => {', `runEditorCommand = async (editor, fullId, restArgs, preserveFocus = false) => {
  if (editor.uri.startsWith('memfs:///collaboration/') && !['Editor.loadContent', 'Editor.updateDiagnostics', 'Editor.handleFocus', 'Editor.handleBlur', 'Editor.handleSettingsChanged', 'Editor.resize', 'Editor.setLanguageId'].includes(fullId)) return state4.rpc.invoke('Collaboration.local', editor, fullId, restArgs, preserveFocus);`],
    // A saved layout outlives its session. Restoring a shared preview from it would
    // show a stale page and resize the workbench while the session opens its editor.
    ['const stateToRestore = restore2 ? savedState : void 0;', `const stateToRestore = restore2 ? {
    ...savedState,
    ...(isSharedPreviewUrl(savedState?.previewUri) ? { previewUri: '', previewVisible: false } : {}),
    ...(isSharedPreviewUrl(savedState?.secondaryPreviewUri) ? { secondaryPreviewUri: '', secondaryPreviewVisible: false } : {})
  } : undefined;`],
    // Like the native editor, reconcile applies widget ownership declarations in
    // the worker. The renderer process rejects them, which would lose the edit.
    ['var commandMap2 = {', `const isSharedPreviewUrl = url => isHtmlPreviewUrl(url) && decode(url).startsWith('memfs:///collaboration/');
// Settles when the views of the initial layout are loaded. A view that is still
// loading misses a change of the workspace: the Explorer would stay empty.
var collaborationStartup;
const workbenchStarted = () => Promise.resolve(collaborationStartup).catch(() => {});
var commandMap2 = {
  'Collaboration.raw': async (editor, command, args, preserveFocus) => {
    await actualInvoke(command, editor.uid, ...args);
    const rendered = await renderPendingEditors(editor, preserveFocus);
    // Like the native editor, reconcile applies widget ownership declarations in
    // the worker, and focus commands (Viewlet.setFocusContext and friends) are applied
    // by updateDynamicFocusContext. The renderer process has no handler for either,
    // so only the remaining commands are forwarded.
    const commands = reconcile(rendered.commands);
    // The native mouse handler of the renderer worker focuses the input as well.
    if (command === 'Editor.handleMouseDown' && !preserveFocus) commands.push(['Viewlet.focusSelector', editor.uid, '.EditorInput textarea']);
    updateDynamicFocusContext(commands);
    await invoke2('Viewlet.executeCommands', commands.map(c => typeof c[0] === 'string' && c[0].startsWith('Viewlet.') ? c : ['Viewlet.send', editor.uid, ...c]));
    return { ...rendered, commands };
  },
  // Settles once an editor command was applied. Other commands may wait for the
  // user, for example in a quick pick, and must not hold back later input.
  'Collaboration.keyBinding': async (identifier) => {
    const done = handleKeyBinding2(identifier);
    if (getKeyBinding(identifier)?.command.startsWith('Editor')) await done;
    else done.catch(error => console.error(error));
  },
  'Collaboration.state': (uid) => actualInvoke('Collaboration.state', uid),
  'Collaboration.editors': () => Object.values(getAllInstances()).filter(x => x.state?.uri?.startsWith('memfs:///collaboration/') && (x.moduleId === 'Editor' || x.moduleId === 'EditorText')).map(x => x.state),
  'Collaboration.snapshot': async (editor, text, selections) => {
    await actualInvoke('Collaboration.snapshot', editor.uid, text, selections);
    const state = await renderPendingEditors(editor, true);
    await invoke2('Viewlet.executeCommands', reconcile(state.commands.map(c => typeof c[0] === 'string' && c[0].startsWith('Viewlet.') ? c : ['Viewlet.send', editor.uid, ...c])));
  },
  'Collaboration.workspace': async (files) => {
    await workbenchStarted();
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    if (main) await execute2('Viewlet.executeViewletCommand', main.state.uid, 'closeAllEditors');
    await invoke56('FileSystem.mkdir', 'memfs:///collaboration');
    for (const [name, text] of Object.entries(files)) {
      const parts = name.split('/'); parts.pop();
      let path = 'memfs:///collaboration';
      for (const part of parts) { path += '/' + part; await invoke56('FileSystem.mkdir', path); }
      await writeFile2('memfs:///collaboration/' + name, text);
    }
    await setPath('memfs:///collaboration');
  },
  'Collaboration.openFile': async (uri) => {
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    return execute2('Viewlet.executeViewletCommand', main.state.uid, 'openUri', uri);
  },
  'Collaboration.writeFile': (name, text) => writeFile2('memfs:///collaboration/' + name, text),
  'Collaboration.readFile': (name) => readFile2('memfs:///collaboration/' + name),
  // Shows a file that another participant created. The refresh is not awaited,
  // since views can wait for the collaboration queue.
  'Collaboration.addFile': async (name, text) => {
    await writeFile2('memfs:///collaboration/' + name, text);
    execute2('Layout.handleWorkspaceRefresh', {}).catch(error => console.error(error));
  },
  'Collaboration.log': async (text) => {
    await writeFile2('memfs:///collaboration-output.txt', text);
    const output = Object.values(getAllInstances()).find(x => x.moduleId === 'Output');
    if (output) await execute2('Viewlet.executeViewletCommand', output.state.uid, 'refresh');
  },
  'Collaboration.output': async () => {
    const layout = Object.values(getAllInstances()).find(x => x.moduleId === 'Layout');
    await execute2('Viewlet.executeViewletCommand', layout.state.uid, 'showPanel', 'Output');
    const output = Object.values(getAllInstances()).find(x => x.moduleId === 'Output');
    if (output) await execute2('Viewlet.executeViewletCommand', output.state.uid, 'selectChannel', 'Collaboration');
  },
  'Collaboration.closeEditors': async () => {
    const main = Object.values(getAllInstances()).find(x => x.moduleId === 'Main');
    if (main) await execute2('Viewlet.executeViewletCommand', main.state.uid, 'closeAllEditors');
  },
  'Collaboration.previewNotify': (...args) => state4.rpc.invoke('Collaboration.previewNotify', ...args),
  'Collaboration.previewSetMode': (mode) => invoke88('Collaboration.previewSetMode', mode),
  'Collaboration.previewMirror': (mirror) => invoke88('Collaboration.previewMirror', mirror),
  'Collaboration.previewEvent': (method, args) => invoke88('Collaboration.previewEvent', method, args),
  // The rerender command of the view applies to every open preview.
  'Collaboration.previewRender': async (uid) => {
    await invoke88('Preview.rerender', uid);
    await requestRender(uid);
  },
  'Collaboration.previewFilesChanged': async (files) => {
    for (const [name, text] of Object.entries(files)) await writeFile2('memfs:///collaboration/' + name, text);
    await invoke88('Collaboration.previewFilesChanged', Object.keys(files));
  },
  'Collaboration.previewOpen': async (file, replace = false) => {
    const uri = 'memfs:///collaboration/' + file;
    if (Object.values(getAllInstances()).some(x => x.moduleId === 'Preview' && x.state?.uri === uri)) return;
    if (replace) await commandMap2['Collaboration.previewClose']();
    await execute2('Layout.showPreview', uri);
  },
  'Collaboration.previewClose': async () => {
    const isShared = tab => isSharedPreviewUrl(tab.iframeSrc);
    let closed = 0;
    for (const browser of Object.values(getAllInstances()).filter(x => x.moduleId === 'SimpleBrowser')) {
      const { uid } = browser.state;
      // The tabs are owned by the simple browser worker.
      const { tabs } = await invoke95('SimpleBrowser.saveState', uid);
      if (!tabs.some(isShared)) continue;
      const layout = Object.values(getAllInstances()).find(x => x.moduleId === 'Layout')?.state;
      closed += tabs.filter(isShared).length;
      if (tabs.every(isShared) && layout?.previewId === uid) await execute2('Layout.hidePreview');
      else if (tabs.every(isShared) && layout?.secondaryPreviewId === uid) await execute2('Layout.hideSecondaryPreview');
      else for (let i = tabs.length - 1; i >= 0; i--) if (isShared(tabs[i])) await executeViewletCommand(uid, 'closeTab', i);
    }
    return closed;
  },
  'Collaboration.status': async (item) => {
    await workbenchStarted();
    await invoke60('Collaboration.status', item);
  },
  'Collaboration.pick': (items) => showQuickPick({items: items.map(item => ({...item, value: item}))}),
  'Collaboration.input': (options) => showQuickInput(options),
  'Collaboration.controls': (...args) => state4.rpc.invoke('Collaboration.action', ...args),`],
    // Workers call the renderer worker through its command registry.
    ['Object.assign(commandMapRef, commandMap2);', `Object.assign(commandMapRef, commandMap2);
  for (const id of ['Collaboration.controls', 'Collaboration.previewNotify', 'Collaboration.previewRender']) register2(id, commandMap2[id]);`],
    // The palette caches entries by their hash, so the entry must be part of the
    // hashed list. The prefix makes it run through ExtensionHost.executeCommand.
    ['const entries = getAll5();', `const entries = [...getAll5(), { id: 'ext.Collaboration.controls', label: 'Collaboration: Session controls' }];`],
    ["executeCommand = async (id9, ...args) => {", "executeCommand = async (id9, ...args) => {\n  if (id9 === 'Collaboration.controls') return state4.rpc.invoke('Collaboration.action', ...args);"],
  ])
  await replace(join(base, 'preview-worker/dist/previewWorkerMain.js'), [
    ['const viewletCommandMap = {', `${await readFile(new URL('../patches/preview-collaboration.js', import.meta.url), 'utf8')}\nconst viewletCommandMap = {`],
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
    ['  const pendingDiffs = [...new Set([...diffResult, ...diff2(uid)])];', '  collaborationRendered(uid);\n  const pendingDiffs = [...new Set([...diffResult, ...diff2(uid)])];'],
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
    // For input events the worker evaluates inline handlers itself, with the event
    // in scope. Happy DOM would run the same handler a second time.
    ['  element.dispatchEvent(event);\n\n  // Happy DOM invokes property handlers', '  event.collaborationInput = true;\n  element.dispatchEvent(event);\n\n  // Happy DOM invokes property handlers'],
    ["      const attribute = this.getAttribute('on' + event.type);", "      const attribute = !event.collaborationInput && this.getAttribute('on' + event.type);"],
  ])
  await replace(join(base, 'simple-browser-view/dist/simpleBrowserViewWorkerMain.js'), [
    // Like the layout, saved tabs of a shared preview are not restored.
    ['const loadContent = async (state, savedState) => {', `const isSharedPreviewUrl = url => isHtmlPreviewUrl(url) && /^memfs(?::\\/)?\\/\\/collaboration\\//.test(decodeURIComponent(url.slice(prefix$1.length)));
const loadContent = async (state, savedState) => {
  if (savedState?.tabs?.some(tab => isSharedPreviewUrl(tab?.iframeSrc))) {
    const tabs = savedState.tabs.filter(tab => !isSharedPreviewUrl(tab?.iframeSrc));
    savedState = tabs.length > 0 ? { ...savedState, iframeSrc: tabs[0].iframeSrc, selectedTabIndex: 0, tabs } : undefined;
  }`],
  ])
  await replace(join(base, 'main-area-worker/dist/mainAreaWorkerMain.js'), [
    ['const getViewletModuleId$1 = async (uri, opener, applicationId) => {', "const getViewletModuleId$1 = async (uri, opener, applicationId) => {\n  if (uri.startsWith('memfs:///collaboration/')) return 'Editor';"],
    ['const resolveEditorViewlet = async (editorInput, applicationId) => {', "const resolveEditorViewlet = async (editorInput, applicationId) => {\n  if (editorInput.uri?.startsWith('memfs:///collaboration/')) return { moduleId: 'Editor' };"],
  ])
  await replace(join(base, 'status-bar-worker/dist/statusBarWorkerMain.js'), [
    // Left items are rebuilt when extensions change. This is where the status bar
    // adds back the items of its own, so the session state is kept as well.
    ['  return [...statusBarItems.filter(item => !isProgressItem(item)), ...items.values()];', `  const otherItems = statusBarItems.filter(item => !isProgressItem(item) && item.name !== 'Collaboration');
  return [...(collaborationItem ? [collaborationItem] : []), ...otherItems, ...items.values()];`],
    ["const namePrefix = 'progress:';", "const namePrefix = 'progress:';\nlet collaborationItem;"],
    ['const commandMap$1 = {', `const setCollaborationStatus = async ({ icon, text, tooltip }) => {
  collaborationItem = {
    ariaLabel: \`\${text}. \${tooltip}\`,
    command: '',
    elements: [{ type: Icon, value: icon }, { type: Text, value: text }],
    enabled: true,
    extensionId: '',
    isError: false,
    name: 'Collaboration',
    providerId: '',
    tooltip
  };
  for (const uid of getKeys()) {
    const { newState, oldState } = get$1(uid);
    // A status bar that is still loading adds the item itself.
    if (newState.initial) continue;
    set$3(uid, oldState, { ...newState, statusBarItemsLeft: withProgressItems(newState.statusBarItemsLeft) });
    await renderOutOfBand(uid);
  }
};
const commandMap$1 = {`],
    ["  'StatusBar.create': create,", "  'Collaboration.status': setCollaborationStatus,\n  'StatusBar.create': create,"],
    // The controls stay open until the user chooses, so the click does not wait.
    ['  if (item.name === Notifications) {\n    await handleClickNotification();', `  if (item.name === 'Collaboration') {
    invoke$2('Collaboration.controls').catch(error => console.error(error));
  } else if (item.name === Notifications) {
    await handleClickNotification();`],
  ])
  await replace(join(base, 'output-view/dist/outputViewWorkerMain.js'), [
    ['const getExtensionOptions = async applicationId => {', "const getExtensionOptions = async applicationId => {\n  const collaboration = { id: 'Collaboration', label: 'Collaboration', uri: 'memfs:///collaboration-output.txt' };"],
    ['return channels;', 'return [collaboration, ...channels];'],
    ["error(error$1);\n    return [];", "error(error$1);\n    return [collaboration];"],
  ])
}
