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

// Changes to the pinned LVCE artifact. Every one is a gap in LVCE that is listed
// with its reason in docs/architecture.md. The build fails when a hook is missing.
export async function buildWorkbench(output: string, extension: string) {
  const require = createRequire(import.meta.url)
  const root = dirname(require.resolve('@lvce-editor/static-server/package.json'))
  const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
  if (config.version !== '0.131.12' || config.commit !== '6803dac') throw new Error('Unsupported LVCE workbench artifact')
  await cp(join(root, 'static'), join(output, 'workbench'), { recursive: true })
  const commitDirectory = join(output, 'workbench', config.commit)
  await cp(extension, join(commitDirectory, 'extensions/builtin.collaboration'), { recursive: true })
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
  // Also not shipped. Without it, no editor is found for files such as Markdown.
  await writeFile(join(commitDirectory, 'config/webViews.json'), '[]')
  // LVCE runs these commands of extensions once the initial layout is loaded.
  await writeFile(join(commitDirectory, 'config/onLoadCommands.json'), JSON.stringify([{ command: 'collaboration.started' }]))
  await replace(join(commitDirectory, 'config/defaultSettings.json'), [['"application.useOnLoadJson": false', '"application.useOnLoadJson": true']])
  await replace(join(output, 'workbench/index.html'), [
    // The artifact expects a server with access to files and terminals. There is none.
    ['"platform": "remote"', '"platform": "web"'],
    ['</head>', '<link rel="stylesheet" href="/collaboration.css"><script type="module" src="/collaboration-page.js"></script></head>'],
  ])
  const editorFile = join(base, 'editor-worker/dist/editorWorkerMain.js')
  await writeFile(editorFile, patchEditorSource(await readFile(editorFile, 'utf8'), '19.89.9', await readFile(new URL('../patches/text-document.js', import.meta.url), 'utf8')))
  await replace(join(base, 'renderer-worker/dist/rendererWorkerMain.js'), [
    // The renderer worker is an esbuild bundle: modules initialize on first use and
    // declare their functions as reassigned variables. The commands below need these.
    ['  await Workbench2.startup(initData, Platform.getPlatform(), AssetDir.assetDir);', `  init_HtmlPreviewUrl();
  init_LayoutWidgets();
  init_PreviewWorker2();
  init_SimpleBrowserWorker();
  await Workbench2.startup(initData, Platform.getPlatform(), AssetDir.assetDir);`],
    // A saved layout outlives its session. Restoring a shared preview from it would
    // show a stale page and resize the workbench while the session opens its editor.
    ['const stateToRestore = restore2 ? savedState : void 0;', `const stateToRestore = restore2 ? {
    ...savedState,
    ...(isSharedPreviewUrl(savedState?.previewUri) ? { previewUri: '', previewVisible: false } : {}),
    ...(isSharedPreviewUrl(savedState?.secondaryPreviewUri) ? { secondaryPreviewUri: '', secondaryPreviewVisible: false } : {})
  } : undefined;`],
    ['var commandMap2 = {', `const isSharedPreviewUrl = url => isHtmlPreviewUrl(url) && decode(url).startsWith('memfs:///collaboration/');
const collaborationCommands = {
  // Extensions reach the editor worker only through commands of this worker.
  ...Object.fromEntries(['applyEdits', 'getOpen', 'observe', 'setReadOnly', 'unobserve'].map(name => ['TextDocument.' + name, (...args) => actualInvoke('TextDocument.' + name, ...args)])),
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
    if (replace) await collaborationCommands['Collaboration.previewClose']();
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
  }
};
var commandMap2 = {`],
    // Workers and extensions call the renderer worker through its command registry.
    ['Object.assign(commandMapRef, commandMap2);', `Object.assign(commandMapRef, commandMap2);
  for (const [id, command] of Object.entries(collaborationCommands)) register2(id, command);`],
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
}
