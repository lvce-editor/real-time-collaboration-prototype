// Inserted into the pinned editor-worker by editor-patch.ts.
//
// `TextDocument.*` is a small general API which the editor-worker does not offer
// yet: an extension can follow the text, selections and scroll position of open
// documents, apply edits for a known version, and make documents read-only. It
// knows nothing about collaboration. The hooks are at the two places every
// native edit passes: where a document change is scheduled and where the next
// editor state is stored.
const textDocuments = new Map();
const textDocumentObservers = new Map();
const readOnlyTextDocuments = new Set();
// Selections that moved because of an applied edit, not because of the user.
const movedSelections = new WeakSet();
const textDocumentKey = editor => JSON.stringify([editor.applicationId ?? null, editor.uri]);

const isTextDocumentReadOnly = editor => {
  for (const prefix of readOnlyTextDocuments) if (editor.uri?.startsWith(prefix)) return true;
  return false;
};
// One request at a time keeps the events in order. Meanwhile, later ones are collected.
const deliverTextDocumentEvents = async observer => {
  if (observer.delivering) return;
  observer.delivering = true;
  try {
    while (observer.events.length > 0 && textDocumentObservers.get(observer.prefix) === observer) {
      const events = observer.events;
      observer.events = [];
      observer.selections.clear();
      await invoke$8(observer.applicationId, 'Extensions.executeCommand', observer.command, events);
    }
  } catch (error) {
    console.error('Failed to report text document events:', error);
  } finally {
    observer.delivering = false;
  }
};
const reportTextDocumentEvent = (observer, event) => {
  if (event.type === 'selection') {
    // Only the latest position of an editor matters.
    const previous = observer.selections.get(event.uid);
    if (previous) {
      observer.events = observer.events.filter(item => item !== previous);
      event = { ...event, moved: event.moved && previous.moved };
    }
    observer.selections.set(event.uid, event);
  }
  observer.events.push(event);
  // After the command that caused it, so that one command causes one request.
  queueMicrotask(() => deliverTextDocumentEvents(observer));
};
const forEachTextDocumentObserver = (uri, callback) => {
  for (const observer of textDocumentObservers.values()) if (uri.startsWith(observer.prefix)) callback(observer);
};
const reportBlockedEdit = editor => {
  forEachTextDocumentObserver(editor.uri, observer => reportTextDocumentEvent(observer, { type: 'blocked', uri: editor.uri }));
};

const getTextDocumentOffset = (lines, rowIndex, columnIndex) => {
  let offset = columnIndex;
  for (let i = 0; i < rowIndex; i++) offset += lines[i].length + 1;
  return offset;
};
const getTextDocumentPosition = (lines, offset) => {
  let rowIndex = 0;
  while (rowIndex < lines.length - 1 && offset > lines[rowIndex].length) offset -= lines[rowIndex++].length + 1;
  return [rowIndex, Math.min(offset, lines[rowIndex].length)];
};
// The difference as one edit. Unchanged lines are shared, so this is a fast comparison.
const getTextDocumentEdit = (before, after) => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  // Include one neighbour line, so that removed and added line breaks are part of the text.
  if (start > 0) start--;
  else if (endBefore < before.length) {
    endBefore++;
    endAfter++;
  }
  const oldText = before.slice(start, endBefore).join('\n');
  const newText = after.slice(start, endAfter).join('\n');
  let prefix = 0;
  while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > prefix && newEnd > prefix && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return { offset: getTextDocumentOffset(before, start, 0) + prefix, deleted: oldEnd - prefix, inserted: newText.slice(prefix, newEnd) };
};

const getTextDocumentSelectionEvent = (document, editor) => ({
  type: 'selection',
  uri: editor.uri,
  uid: editor.uid,
  version: document.version,
  selections: [...editor.selections],
  moved: movedSelections.has(editor.selections),
  view: { deltaX: editor.deltaX, deltaY: editor.deltaY, rowHeight: editor.rowHeight, charWidth: editor.charWidth }
});
const getTextDocumentOpenEvent = document => ({ type: 'open', uri: document.uri, version: document.version, text: document.lines.join('\n') });
const closeTextDocument = editor => {
  const key = textDocumentKey(editor);
  const document = textDocuments.get(key);
  if (!document?.uids.delete(editor.uid) || document.uids.size > 0) return;
  textDocuments.delete(key);
  forEachTextDocumentObserver(document.uri, observer => reportTextDocumentEvent(observer, { type: 'close', uri: document.uri }));
};
// Called whenever an editor state was stored, also in the middle of a command.
const updateTextDocument = (previous, editor) => {
  if (!editor.uri || editor.initial) return;
  if (previous && previous.uri !== editor.uri && !previous.initial) closeTextDocument(previous);
  const key = textDocumentKey(editor);
  let document = textDocuments.get(key);
  if (!document) {
    document = { edited: undefined, lines: editor.lines, uids: new Set(), uri: editor.uri, version: 1 };
    textDocuments.set(key, document);
    forEachTextDocumentObserver(document.uri, observer => reportTextDocumentEvent(observer, getTextDocumentOpenEvent(document)));
  }
  const isNew = !document.uids.has(editor.uid);
  document.uids.add(editor.uid);
  // Editors of one document share the lines, so a second editor is not a second change.
  const changed = (isNew || previous?.lines !== editor.lines) && document.lines !== editor.lines;
  if (changed) {
    const { edited, lines } = document;
    document.lines = editor.lines;
    if (edited?.lines === editor.lines) edited.version = ++document.version;
    else {
      const edit = getTextDocumentEdit(lines, editor.lines);
      if (edit.deleted > 0 || edit.inserted) {
        document.version++;
        forEachTextDocumentObserver(document.uri, observer => reportTextDocumentEvent(observer, { type: 'change', uri: document.uri, version: document.version, edit }));
      }
    }
  }
  if (isNew || changed || previous?.deltaX !== editor.deltaX || previous?.deltaY !== editor.deltaY || previous?.rowHeight !== editor.rowHeight || previous?.charWidth !== editor.charWidth || !selectionsEqual(previous?.selections ?? [], editor.selections ?? [])) {
    forEachTextDocumentObserver(document.uri, observer => reportTextDocumentEvent(observer, getTextDocumentSelectionEvent(document, editor)));
  }
};

// The command receives arrays of events. It is called again only after it returned.
const observeTextDocuments = (prefix, command, applicationId) => {
  const observer = { applicationId, command, delivering: false, events: [], prefix, selections: new Map() };
  textDocumentObservers.set(prefix, observer);
  for (const document of textDocuments.values()) {
    if (!document.uri.startsWith(prefix)) continue;
    reportTextDocumentEvent(observer, getTextDocumentOpenEvent(document));
    for (const uid of document.uids) {
      const editor = get$a(uid)?.newState;
      if (editor) reportTextDocumentEvent(observer, getTextDocumentSelectionEvent(document, editor));
    }
  }
};
const unobserveTextDocuments = prefix => {
  textDocumentObservers.delete(prefix);
};
const setTextDocumentsReadOnly = (prefix, readOnly) => {
  if (readOnly) readOnlyTextDocuments.add(prefix);
  else readOnlyTextDocuments.delete(prefix);
};
const findTextDocument = (uri, applicationId) => textDocuments.get(textDocumentKey({ applicationId, uri }));

const moveTextDocumentSelections = (selections, before, after, edits) => {
  const result = new Uint32Array(selections.length);
  for (let i = 0; i < selections.length; i += 2) {
    const offset = getTextDocumentOffset(before, selections[i], selections[i + 1]);
    let moved = offset;
    for (const { deleted, inserted, offset: start } of edits) {
      if (offset < start) break;
      moved += offset >= start + deleted ? inserted.length - deleted : start - offset;
    }
    [result[i], result[i + 1]] = getTextDocumentPosition(after, moved);
  }
  movedSelections.add(result);
  return result;
};
// Applies edits that did not come from this editor. All edits refer to the text
// of `version`. When the user typed in the meantime, nothing is changed and the
// caller computes its edits again for the change it is about to receive.
const applyTextDocumentEdits = async (uri, version, edits, applicationId) => {
  const document = findTextDocument(uri, applicationId);
  if (!document) return { applied: false, version: 0 };
  const { lines, uids: [uid] } = document;
  // The user can type again before this returns, so the version is noted when the edit is stored.
  const edited = { lines: undefined, version: undefined };
  await wrapCommand$1(async editor => {
    if (document.version !== version) return editor;
    let text = document.lines.join('\n');
    for (const { deleted, inserted, offset } of edits.toReversed()) text = text.slice(0, offset) + inserted + text.slice(offset + deleted);
    const next = setText$1(editor, text);
    edited.lines = next.lines;
    document.edited = edited;
    return {
      ...next,
      autoClosingRanges: [],
      canCoalesceTyping: false,
      cursorUndoStack: [],
      incrementalEdits: emptyIncrementalEdits,
      invalidStartIndex: 0,
      linkedEditing: undefined,
      redoStack: [],
      selections: moveTextDocumentSelections(editor.selections, editor.lines, next.lines, edits),
      snippetTabStops: undefined,
      // Earlier local edits refer to positions that have moved.
      undoStack: []
    };
  }, false, false)(uid);
  if (document.edited === edited) document.edited = undefined;
  const applied = edited.version !== undefined;
  if (applied) {
    for (const otherUid of document.uids) {
      const instance = get$a(otherUid);
      if (otherUid === uid || !instance) continue;
      await wrapCommand$1(editor => ({ ...editor, selections: moveTextDocumentSelections(editor.selections, lines, edited.lines, edits) }), false, false)(otherUid);
    }
    await invoke$e('Editor.renderPending', uid);
  }
  return { applied, version: applied ? edited.version : document.version };
};
const getOpenTextDocuments = () => Array.from(textDocuments.values(), ({ lines, uids, uri, version }) => ({
  uri,
  version,
  text: lines.join('\n'),
  editors: Array.from(uids, uid => ({ uid, selections: [...getEditor$1(uid).selections] }))
}));
