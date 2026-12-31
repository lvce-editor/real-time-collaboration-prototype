/** Adds the generic `TextDocument.*` commands to the pinned editor-worker, see text-document.js. */
export function patchEditorSource(source: string, version: string, patch: string): string {
  if (version !== '19.89.9') throw new Error(`Unsupported LVCE editor-worker: ${version}`)
  const replacements: [string, string][] = [
    ['const set$b = (id, oldEditor, newEditor) => {\n  editorStates.set(id, oldEditor, newEditor);', `const set$b = (id, oldEditor, newEditor) => {
  const previousEditor = editorStates.get(id)?.newState;
  editorStates.set(id, oldEditor, newEditor);
  updateTextDocument(previousEditor, newEditor);`],
    ...['const scheduleDocumentAndCursorsSelections = async (editor, changes, {\n  options = {},\n  selectionChanges = undefined\n} = {}) => {',
      'const scheduleDocumentAndCursorsSelectionIsUndo = async (editor, changes, selectionChanges = undefined) => {',
      'const scheduleDocument = async (editor, changes) => {'].map((before): [string, string] => [before, `${before}
  if (isTextDocumentReadOnly(editor)) {
    reportBlockedEdit(editor);
    return editor;
  }`]),
    ['const disposeEditor = async editorUid => {\n  const editor = get$a(editorUid)?.newState;\n  if (!editor) {\n    return [];\n  }', `const disposeEditor = async editorUid => {
  const editor = get$a(editorUid)?.newState;
  if (!editor) {
    return [];
  }
  closeTextDocument(editor);`],
    ['const commandMap = {', `${patch}
const commandMap = {
  'TextDocument.applyEdits': applyTextDocumentEdits,
  'TextDocument.getOpen': getOpenTextDocuments,
  'TextDocument.observe': observeTextDocuments,
  'TextDocument.setReadOnly': setTextDocumentsReadOnly,
  'TextDocument.unobserve': unobserveTextDocuments,`],
  ]
  // Used by the patch.
  for (const name of ['get$a', 'getEditor$1', 'invoke$8', 'invoke$e', 'selectionsEqual', 'setText$1', 'emptyIncrementalEdits', 'wrapCommand$1']) {
    if (!source.includes(`const ${name} = `) && !source.includes(`: ${name}\n`) && !source.includes(`: ${name},`)) throw new Error(`Unsupported LVCE editor-worker: missing ${name}`)
  }
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) throw new Error(`Unsupported LVCE editor-worker: missing unique hook ${before.split('\n')[0]}`)
    source = source.replace(before, () => after)
  }
  return source
}
