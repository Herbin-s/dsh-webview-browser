import { useEffect, useState } from 'react'
import type { SessionStateSnapshot } from '../shared/protocol.js'
import { WebViewGuideIcon } from './icons.js'

export interface TabTitleRecord {
  readonly title: string
  readonly url: string
  readonly status: SessionStateSnapshot['status']
}

export interface TabTitleStore {
  get(sessionId: string): TabTitleRecord | undefined
  set(sessionId: string, state: SessionStateSnapshot): void
  subscribe(sessionId: string, listener: () => void): () => void
}

export function createTabTitleStore(): TabTitleStore {
  const records = new Map<string, TabTitleRecord>()
  const listeners = new Map<string, Set<() => void>>()

  return {
    get(sessionId) {
      return records.get(sessionId)
    },
    set(sessionId, state) {
      const prev = records.get(sessionId)
      if (prev && prev.title === state.title && prev.url === state.url && prev.status === state.status) {
        return
      }
      records.set(sessionId, { title: state.title, url: state.url, status: state.status })
      const subs = listeners.get(sessionId)
      if (subs) {
        for (const fn of subs) fn()
      }
    },
    subscribe(sessionId, listener) {
      let subs = listeners.get(sessionId)
      if (!subs) {
        subs = new Set()
        listeners.set(sessionId, subs)
      }
      subs.add(listener)
      return () => {
        subs?.delete(listener)
        if (subs && subs.size === 0) listeners.delete(sessionId)
      }
    },
  }
}

function formatTabLabel(record: TabTitleRecord | undefined, fallback: string): string {
  if (!record) return fallback
  if (record.title.trim()) return record.title.trim()
  if (record.url.trim()) {
    try {
      const parsed = new URL(record.url)
      return parsed.host || parsed.pathname || fallback
    } catch {
      return record.url
    }
  }
  return fallback
}

export function WebViewTitle(props: {
  readonly sessionId: string
  readonly fallbackTitle: string
  readonly titleStore: TabTitleStore
}) {
  const { sessionId, fallbackTitle, titleStore } = props
  const [, setTick] = useState(0)

  useEffect(() => titleStore.subscribe(sessionId, () => setTick((n) => n + 1)), [sessionId, titleStore])

  const record = titleStore.get(sessionId)
  const label = formatTabLabel(record, fallbackTitle)

  return (
    <>
      <WebViewGuideIcon size={14} className="dsh-wv-tab-icon" />
      <span>{label}</span>
    </>
  )
}
