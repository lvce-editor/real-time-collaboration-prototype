// Messages for the shared HTML preview. The host publishes complete, revisioned
// DOM/CSS states; other participants send input events for elements of that DOM.
export type PreviewNode = { type: number; childCount: number; [key: string]: unknown }
export type PreviewContent = { file: string; css: string[]; dom: PreviewNode[] }
export type PreviewState = PreviewContent & { id: string; revision: number }
export type PreviewEvent = { id: string; method: string; args: (string | number)[] }

export const maxPreviewLength = 400_000
const maxNodes = 20_000
const textNode = 12
const eventMethods = new Set(['handleClick', 'handleInput', 'handleChange', 'handleKeyDown', 'handleKeyUp', 'handleMousedown', 'handleMouseup', 'handlePointerdown', 'handlePointerup'])

export const isPreviewFile = (file: string): boolean => /\.html$/i.test(file)
export const isPreviewEventMethod = (method: string): boolean => eventMethods.has(method)

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64

// Every node must own exactly the children it declares: a flat list with
// inconsistent counts would be rendered into the wrong parents.
function hasValidTree(dom: unknown[]): boolean {
  let open = 0
  const remaining: number[] = []
  for (const node of dom) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false
    const { type, childCount } = node as Partial<PreviewNode>
    if (!Number.isInteger(type) || !Number.isInteger(childCount) || childCount! < 0 || (type === textNode && childCount)) return false
    if (open) remaining[open - 1]--
    if (childCount) remaining[open++] = childCount
    while (open && remaining[open - 1] === 0) open--
  }
  return open === 0
}

export function parsePreviewState(value: any, files: readonly string[]): PreviewState {
  if (!value || !isId(value.id) || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new Error('Invalid preview')
  if (typeof value.file !== 'string' || !files.includes(value.file) || !isPreviewFile(value.file)) throw new Error('Invalid preview file')
  if (!Array.isArray(value.css) || !value.css.every((item: unknown) => typeof item === 'string')) throw new Error('Invalid preview styles')
  if (!Array.isArray(value.dom) || value.dom.length > maxNodes || !hasValidTree(value.dom)) throw new Error('Invalid preview content')
  const { id, revision, file, css, dom } = value
  const state = { id, revision, file, css, dom }
  if (JSON.stringify(state).length > maxPreviewLength + 1000) throw new Error('Preview limit reached')
  return state
}

export function parsePreviewEvent(value: any): PreviewEvent {
  if (!value || !isId(value.id) || !isPreviewEventMethod(value.method)) throw new Error('Invalid preview event')
  const { id, method, args } = value
  if (!Array.isArray(args) || !args.length || args.length > 4 || typeof args[0] !== 'string') throw new Error('Invalid preview event')
  if (!args.every(arg => (typeof arg === 'string' && arg.length <= 10_000) || (typeof arg === 'number' && Number.isFinite(arg)))) throw new Error('Invalid preview event')
  return { id, method, args }
}

// Element types of @lvce-editor/virtual-dom-worker that must not be created
// from another participant's data: embedded documents, document metadata and
// references to other parts of the workbench (also used for canvas elements).
const anchor = 53, div = 4
const blockedTypes = new Set([68, 72, 73, 74, 75, 76, 100])
const maxType = 91
const attributes = new Set([
  'id', 'title', 'tabindex', 'className', 'style', 'lang', 'dir', 'hidden', 'draggable', 'spellcheck', 'role',
  'disabled', 'name', 'inputType', 'value', 'placeholder', 'required', 'readonly', 'checked', 'multiple', 'min', 'max', 'step', 'pattern', 'maxlength', 'minlength', 'size', 'rows', 'cols', 'wrap', 'inputmode',
  'alt', 'width', 'height', 'loading', 'controls', 'loop', 'muted', 'colspan', 'rowspan', 'headers', 'scope', 'reversed', 'start', 'open', 'datetime',
  'cx', 'cy', 'd', 'fill', 'fill-opacity', 'fill-rule', 'offset', 'opacity', 'points', 'preserveAspectRatio', 'r', 'rx', 'ry', 'stroke', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity', 'stroke-width', 'transform', 'vector-effect', 'viewBox', 'x', 'x1', 'x2', 'y', 'y1', 'y2',
])
const isAttribute = (name: string): boolean => attributes.has(name) || /^(?:data|aria)-[\w-]+$/.test(name)

// The renderer assigns attributes as element properties, so only known inert
// ones may pass. Page scripts and inline handlers never reach a guest.
export function sanitizePreviewDom(dom: readonly PreviewNode[]): PreviewNode[] {
  return dom.map(node => {
    const allowed = node.type >= 0 && node.type <= maxType && !blockedTypes.has(node.type)
    const result: PreviewNode = { type: allowed ? node.type : div, childCount: node.childCount }
    if (node.type === textNode) {
      result.text = String(node.text ?? '')
      result.childCount = 0
      return result
    }
    for (const [name, value] of Object.entries(node)) {
      if (!['string', 'number', 'boolean'].includes(typeof value)) continue
      if (isAttribute(name)) result[name] = value
      else if (name === 'src' && /^(?:https?:\/\/|data:image\/)/i.test(String(value))) result.src = value
      else if (name === 'href' && node.type === anchor && /^(?:https?:\/\/|mailto:)/i.test(String(value))) {
        // Following a link must not navigate the guest's workbench away.
        Object.assign(result, { href: value, target: '_blank', rel: 'noopener noreferrer' })
      }
    }
    return result
  })
}
