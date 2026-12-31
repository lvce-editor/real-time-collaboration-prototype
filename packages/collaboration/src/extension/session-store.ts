import * as Y from 'yjs'
import type { AuthorityStore, SavedSession } from '../authority.ts'

const maxAge = 24 * 60 * 60 * 1000
const compactAfter = 200
const touchAfter = 60 * 60 * 1000

const settled = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})
const completed = (transaction: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve()
  transaction.onabort = transaction.onerror = () => reject(transaction.error)
})
let database: Promise<IDBDatabase> | undefined
function open(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('lvce-collaboration', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sessions', { keyPath: 'session' })
      request.result.createObjectStore('updates', { autoIncrement: true }).createIndex('session', 'session')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
async function transact(work: (sessions: IDBObjectStore, updates: IDBObjectStore) => void | Promise<void>): Promise<void> {
  const transaction = (await open()).transaction(['sessions', 'updates'], 'readwrite')
  const done = completed(transaction)
  await work(transaction.objectStore('sessions'), transaction.objectStore('updates'))
  await done
}

/** The project of a hosted session, so that the host can reload the window without losing it. */
export class SessionStore implements AuthorityStore {
  private readonly id: string
  private updates = 0
  private touched = 0
  constructor(id: string) { this.id = id }

  static async load(id: string): Promise<SavedSession | undefined> {
    const transaction = (await open()).transaction(['sessions', 'updates'])
    const [saved, updates] = await Promise.all([
      settled(transaction.objectStore('sessions').get(id)),
      settled(transaction.objectStore('updates').index('session').getAll(id)),
    ])
    return saved && { files: saved.files, members: saved.members, updates: updates.map(({ update }) => update) }
  }
  static async delete(id: string): Promise<void> {
    await transact(async (sessions, updates) => {
      sessions.delete(id)
      for (const key of await settled(updates.index('session').getAllKeys(id))) updates.delete(key)
    })
  }
  /** Sessions of windows that were closed without leaving. */
  static async deleteOld(): Promise<void> {
    const sessions = await settled((await open()).transaction('sessions').objectStore('sessions').getAll())
    for (const { session, time } of sessions) if (Date.now() - time > maxAge) await SessionStore.delete(session)
  }

  async session({ files, members }: Omit<SavedSession, 'updates'>): Promise<void> {
    this.touched = Date.now()
    await transact(sessions => { sessions.put({ session: this.id, files, members, time: this.touched }) })
  }
  async update(update: Uint8Array): Promise<void> {
    const compact = ++this.updates > compactAfter
    if (compact) this.updates = 0
    await transact(async (sessions, updates) => {
      updates.add({ session: this.id, update })
      if (Date.now() - this.touched > touchAfter) {
        // Another window must not take a long session for an abandoned one.
        this.touched = Date.now()
        const saved = await settled(sessions.get(this.id))
        if (saved) sessions.put({ ...saved, time: this.touched })
      }
      if (!compact) return
      const index = updates.index('session')
      const [keys, items] = await Promise.all([settled(index.getAllKeys(this.id)), settled(index.getAll(this.id))])
      for (const key of keys) updates.delete(key)
      updates.add({ session: this.id, update: Y.mergeUpdates(items.map(item => item.update)) })
    })
  }
}
