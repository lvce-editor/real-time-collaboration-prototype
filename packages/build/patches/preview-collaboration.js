// Inserted into the pinned preview-worker by workbench-patch.ts.
// The host is the only participant whose preview executes page scripts. Every
// other participant renders the DOM and CSS that the host published, and sends
// input events back. Only shared collaboration files take these paths.
const collaborationRoot = 'memfs:///collaboration/';
const collaborationContentKeys = ['content', 'css', 'errorMessage', 'parsedDom', 'parsedNodesChildNodeCount', 'scripts', 'styleSheets'];
let collaborationMode = '';
let collaborationMirror;
// Shared previews on the host, ordered by when they were opened. The last is published.
const collaborationPreviews = new Map();
const collaborationLinkedCss = new Map();
const isCollaborationUri = uri => typeof uri === 'string' && uri.startsWith(collaborationRoot);
const isCollaborationMirror = uri => isCollaborationUri(uri) && collaborationMode !== 'host';
const collaborationNotify = (kind, payload) => {
  void invoke('ExtensionHost.executeCommand', 'collaboration.preview', kind, payload).catch(console.error);
};
const collaborationMirrorContent = uri => {
  const matches = collaborationMirror && collaborationRoot + collaborationMirror.file === uri;
  const parsedDom = matches ? collaborationMirror.dom : [{
    childCount: 1,
    className: 'CollaborationPreviewWaiting',
    type: Div$1
  }, text('Waiting for the host to open this preview.')];
  return {
    content: '',
    css: matches ? collaborationMirror.css : [],
    errorMessage: '',
    parsedDom,
    parsedNodesChildNodeCount: getParsedNodesChildNodeCount(parsedDom),
    scripts: [],
    styleSheets: []
  };
};
const collaborationLoadMirror = uri => {
  const file = uri.slice(collaborationRoot.length);
  if (collaborationMode === 'guest' && collaborationMirror?.file !== file) {
    collaborationNotify('request', { file });
  }
  return collaborationMirrorContent(uri);
};
const collaborationPublish = uid => {
  const { css, parsedDom, uri } = get(uid).newState;
  collaborationNotify('publish', { css, dom: parsedDom, file: uri.slice(collaborationRoot.length), uid });
};
const collaborationRendered = uid => {
  const { newState } = get(uid);
  const { initial, uri } = newState;
  if (collaborationMode !== 'host' || initial || !isCollaborationUri(uri)) {
    return;
  }
  if (collaborationPreviews.get(uid) !== uri) {
    collaborationPreviews.delete(uid);
    collaborationPreviews.set(uid, uri);
  }
  if ([...collaborationPreviews.keys()].at(-1) === uid) {
    collaborationPublish(uid);
  }
};
const collaborationDisposed = uid => {
  collaborationLinkedCss.delete(uid);
  const wasPublished = [...collaborationPreviews.keys()].at(-1) === uid;
  collaborationPreviews.delete(uid);
  if (!wasPublished) {
    return;
  }
  const next = [...collaborationPreviews.keys()].at(-1);
  if (next === undefined) {
    collaborationNotify('close');
  } else {
    collaborationPublish(next);
  }
};
const getCollaborationPreviews = () => getKeys$1().filter(uid => isCollaborationUri(get(uid).newState.uri));
const collaborationApply = async (uid, update) => {
  if (!getKeys$1().includes(uid)) {
    return;
  }
  const { newState, oldState } = get(uid);
  const content = Object.fromEntries(collaborationContentKeys.filter(key => key in update).map(key => [key, update[key]]));
  set(uid, oldState, { ...newState, ...content });
  await invoke('Collaboration.previewRender', uid);
};
const collaborationSetMode = async mode => {
  if (mode === collaborationMode) {
    return;
  }
  collaborationMode = mode;
  collaborationMirror = undefined;
  collaborationPreviews.clear();
  collaborationLinkedCss.clear();
  for (const uid of getCollaborationPreviews()) {
    const state = get(uid).newState;
    await collaborationApply(uid, mode === 'host' ? await updateContent(state, state.uri) : collaborationMirrorContent(state.uri));
  }
};
const collaborationSetMirror = async mirror => {
  if (collaborationMode !== 'guest') {
    return;
  }
  collaborationMirror = mirror;
  for (const uid of getCollaborationPreviews()) {
    await collaborationApply(uid, collaborationMirrorContent(get(uid).newState.uri));
  }
};
// The changed files are already written to the shared memory filesystem, so all
// linked resources are read from the same version of the project.
const collaborationFilesChanged = async files => {
  if (collaborationMode !== 'host') {
    return;
  }
  const uris = files.map(file => collaborationRoot + file);
  for (const uid of getCollaborationPreviews()) {
    if (!getKeys$1().includes(uid)) {
      continue;
    }
    const state = get(uid).newState;
    const { content, css, loadExternalStyleSheets, loadStyleElements, scripts, styleSheets, uri } = state;
    const { scriptTags } = parseHtml(content, []);
    if (uris.some(changed => changed === uri || hasMatchingLinkedScript(uri, scriptTags, changed))) {
      await collaborationApply(uid, await updateContent(state, uri));
    } else if (uris.some(changed => hasMatchingLinkedStyleSheet(uri, styleSheets, changed))) {
      // A stylesheet edit keeps the running page and its state.
      if (scripts.length === 0) {
        await collaborationApply(uid, { css: await loadStyleSheets(uri, styleSheets, loadExternalStyleSheets, loadStyleElements) });
        continue;
      }
      const previous = collaborationLinkedCss.get(uid) ?? [];
      const linked = await loadStyleSheets(uri, styleSheets, loadExternalStyleSheets, false);
      collaborationLinkedCss.set(uid, linked);
      await collaborationApply(uid, { css: [...css.filter(item => !previous.includes(item)), ...linked] });
    }
  }
};
const collaborationPreviewEvent = async (method, args) => {
  const uid = [...collaborationPreviews.keys()].at(-1);
  if (collaborationMode !== 'host' || uid === undefined) {
    return;
  }
  const { sandboxRpc } = get(uid).newState;
  await sandboxRpc.invoke(`SandBox.${method}`, uid, ...args);
  if (method === 'handleInput' || method === 'handleChange') {
    // These sandbox handlers clear the element map until the next serialization.
    await sandboxRpc.invoke('SandBox.getSerializedDom', uid);
  }
};
