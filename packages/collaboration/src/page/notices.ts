import type { Notice, NoticeAction } from '../access-view.ts'

type Options = {
  run: (action: NoticeAction) => void
  dismiss: (key: string) => void
  focusEditor: () => void
}
type Card = { element: HTMLElement; content: string; timer?: ReturnType<typeof setTimeout> }

// Shows messages with the workbench's notification styles. The workbench's own
// notifications overlap each other, are not announced to assistive technology
// and cannot be replaced when the state behind them changes.
export class Notices {
  readonly #options: Options
  readonly #cards = new Map<string, Card>()
  readonly #region = document.createElement('div')
  constructor(options: Options) {
    this.#options = options
    this.#region.className = 'collaboration-notices'
    this.#region.setAttribute('role', 'status')
    this.#region.setAttribute('aria-live', 'polite')
    this.#region.setAttribute('aria-label', 'Collaboration')
    // Clicking a message must not take the focus from the editor.
    this.#region.addEventListener('mousedown', event => {
      if (!(event.target as Element).closest('.NotificationMessage')) event.preventDefault()
    })
    // Keys belong to the message here, not to the editor that had the focus.
    this.#region.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey) return
      event.stopPropagation()
      const key = (event.target as Element).closest<HTMLElement>('[data-notice]')?.dataset.notice
      if (event.key === 'Escape' && key) { event.preventDefault(); this.#options.dismiss(key) }
    })
    document.body.append(this.#region)
  }

  update(notices: Notice[]): void {
    const focused = this.#region.contains(document.activeElement)
    const keys = new Set(notices.map(notice => notice.key))
    for (const [key, card] of this.#cards) {
      if (keys.has(key)) continue
      clearTimeout(card.timer); card.element.remove(); this.#cards.delete(key)
    }
    for (const notice of notices) {
      const content = JSON.stringify(notice), previous = this.#cards.get(notice.key)
      if (previous?.content === content) continue
      clearTimeout(previous?.timer)
      const card: Card = { content, element: this.#create(notice) }
      if (previous) previous.element.replaceWith(card.element)
      else this.#region.append(card.element)
      this.#cards.set(notice.key, card)
      this.#schedule(notice, card)
    }
    // Keyboard users continue in the editor, or with the next message. Focusing the
    // message instead of a button keeps a repeated Enter from answering it.
    if (focused && !this.#region.contains(document.activeElement)) {
      const next = this.#region.querySelector<HTMLElement>('[data-notice]')
      if (next?.querySelector('.NotificationOption')) next.focus()
      else this.#options.focusEditor()
    }
  }

  /** Moves the focus to the first button of a message, when there is one. */
  focus(key: string): boolean {
    const button = this.#cards.get(key)?.element.querySelector<HTMLElement>('.NotificationOption')
    button?.focus()
    return !!button
  }

  // Shown again for a repeated reason: keep one message, but restart its time.
  extend(notice: Notice): void {
    const card = this.#cards.get(notice.key)
    if (card) this.#schedule(notice, card)
  }

  dispose(): void {
    for (const { timer } of this.#cards.values()) clearTimeout(timer)
    this.#cards.clear(); this.#region.remove()
  }

  #schedule(notice: Notice, card: Card): void {
    clearTimeout(card.timer)
    if (!notice.timeout) return
    card.timer = setTimeout(() => {
      // Nobody loses a message while reading or using it.
      if (card.element.matches(':hover, :focus-within')) this.#schedule(notice, card)
      else this.#options.dismiss(notice.key)
    }, notice.timeout)
  }

  #create(notice: Notice): HTMLElement {
    const element = document.createElement('div')
    element.className = 'Notification collaboration-notice'
    element.dataset.notice = notice.key
    element.tabIndex = -1
    const message = document.createElement('p')
    message.className = 'NotificationMessage'
    message.textContent = notice.text
    const close = document.createElement('button')
    close.type = 'button'; close.className = 'collaboration-notice-close'
    close.title = 'Dismiss'; close.setAttribute('aria-label', 'Dismiss')
    const icon = document.createElement('span')
    icon.className = 'MaskIcon MaskIconClose'; icon.setAttribute('aria-hidden', 'true')
    close.append(icon)
    close.addEventListener('click', () => this.#options.dismiss(notice.key))
    element.append(message, close)
    if (notice.actions.length) {
      const options = document.createElement('div')
      options.className = 'NotificationOptions'
      for (const action of notice.actions) {
        const button = document.createElement('button')
        button.type = 'button'; button.className = 'NotificationOption'
        button.textContent = action.label
        // The second click of a double click could hit the next request.
        button.addEventListener('click', event => { if (event.detail < 2) this.#options.run(action) })
        options.append(button)
      }
      element.append(options)
    }
    return element
  }
}
