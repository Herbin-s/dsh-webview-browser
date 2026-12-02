import { useEffect, useRef, useState } from 'react'
import {
  CONFIG_PATH,
  DEFAULT_VIEWPORT_HEIGHT,
  DEFAULT_VIEWPORT_WIDTH,
  EVENTS_PATH,
  HEADED_WINDOW_PATH,
  REFRESH_PATH,
  SCREENSHOT_PATH,
  STATE_PATH,
  createIdleSnapshot,
  parsePreviewStreamEvent,
  parseSessionStateSnapshot,
  presetFromConfig,
  type HeadedWindowAction,
  type RuntimeModePreset,
  type SessionStateSnapshot,
  type SessionStatus,
} from '../shared/protocol.js'
import {
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  ModeSelect,
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
  Toolbar,
  ToolbarIconAction,
  ToolbarSeparator,
} from './controls.js'
import { CheckIcon, ChevronIcon, CopyIcon, ExternalWindowIcon, RefreshIcon, WebViewGuideIcon } from './icons.js'
import type { MessageKey, Translate } from './messages.js'
import { ProfileSyncPopover } from './ProfileSyncPopover.js'

const VISIBLE_FALLBACK_POLL_MS = 2500

export interface WebViewPanelProps {
  readonly sessionId: string
  readonly visible: boolean
  readonly t: Translate
  readonly onBindRefresh?: (refresh: () => void) => () => void
  readonly onStateChange?: (state: SessionStateSnapshot) => void
}

function statusMessageKey(status: SessionStatus): MessageKey {
  switch (status) {
    case 'starting':
      return 'statusStarting'
    case 'ready':
      return 'statusReady'
    case 'navigating':
      return 'statusNavigating'
    case 'error':
      return 'statusError'
    case 'closed':
      return 'statusClosed'
    default:
      return 'statusIdle'
  }
}

function formatClockTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`
  return `${(durationMs / 1000).toFixed(1)}s`
}

function screenshotUrlFor(sessionId: string, version: number): string {
  return `${SCREENSHOT_PATH}?sessionId=${encodeURIComponent(sessionId)}&v=${version}`
}

export function WebViewPanel(props: WebViewPanelProps) {
  const { sessionId, visible, t, onBindRefresh, onStateChange } = props
  const [state, setState] = useState<SessionStateSnapshot>(() =>
    createIdleSnapshot(sessionId, {
      backendType: 'chrome',
      profileMode: 'ephemeral',
      defaultWidth: DEFAULT_VIEWPORT_WIDTH,
      defaultHeight: DEFAULT_VIEWPORT_HEIGHT,
    }),
  )
  const [streamConnected, setStreamConnected] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [headedBusy, setHeadedBusy] = useState<HeadedWindowAction | null>(null)
  const [modeError, setModeError] = useState<string | null>(null)
  const [webkitSupported, setWebkitSupported] = useState(true)
  const [copied, setCopied] = useState(false)
  const [displayedImageUrl, setDisplayedImageUrl] = useState<string | null>(null)
  const [timelineOpen, setTimelineOpen] = useState(true)

  const stateChangeRef = useRef(onStateChange)
  stateChangeRef.current = onStateChange
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function applyNextState(next: SessionStateSnapshot) {
    setState(next)
    stateChangeRef.current?.(next)
  }

  async function requestRefresh(force: boolean): Promise<void> {
    if (force) setRefreshing(true)
    try {
      const response = await fetch(REFRESH_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, force }),
      })
      if (!response.ok) return
      const parsed = parseSessionStateSnapshot(await response.json())
      if (parsed) applyNextState(parsed)
    } catch {
      // Transient network errors recover on the next SSE frame or poll.
    } finally {
      if (force) setRefreshing(false)
    }
  }

  // Query host capabilities once (e.g. whether WebKit backend is supported on this OS).
  useEffect(() => {
    const controller = new AbortController()
    void fetch(CONFIG_PATH, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { webkitSupported?: unknown } | null) => {
        if (typeof data?.webkitSupported === 'boolean') {
          setWebkitSupported(data.webkitSupported)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [])

  // Initial state fetch + live SSE subscription when visible.
  useEffect(() => {
    setDisplayedImageUrl(null)
    let cancelled = false
    const controller = new AbortController()

    void fetch(`${STATE_PATH}?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((json) => {
        if (cancelled || !json) return
        const parsed = parseSessionStateSnapshot(json)
        if (parsed) applyNextState(parsed)
      })
      .catch(() => {})

    if (!visible) {
      setStreamConnected(false)
      return () => {
        cancelled = true
        controller.abort()
      }
    }

    const source = new EventSource(`${EVENTS_PATH}?sessionId=${encodeURIComponent(sessionId)}`)
    const handleSnapshot = (event: MessageEvent<string>) => {
      if (cancelled) return
      try {
        const parsed = parsePreviewStreamEvent(JSON.parse(event.data))
        if (parsed?.type === 'snapshot') applyNextState(parsed.state)
      } catch {
        // Ignore malformed event frame.
      }
    }
    source.onopen = () => {
      if (!cancelled) setStreamConnected(true)
    }
    source.onerror = () => {
      if (!cancelled) setStreamConnected(false)
    }
    source.addEventListener('snapshot', handleSnapshot as EventListener)

    return () => {
      cancelled = true
      controller.abort()
      source.removeEventListener('snapshot', handleSnapshot as EventListener)
      source.close()
    }
  }, [sessionId, visible])

  // Low-frequency fallback refresh ONLY while visible and ready.
  useEffect(() => {
    if (!visible || state.status !== 'ready') return
    const timer = setInterval(() => {
      void requestRefresh(false)
    }, VISIBLE_FALLBACK_POLL_MS)
    return () => clearInterval(timer)
  }, [sessionId, visible, state.status])

  // Double-buffered screenshot preload so frame updates never flicker.
  useEffect(() => {
    if (state.screenshotVersion <= 0 || state.status === 'idle' || state.status === 'closed') {
      setDisplayedImageUrl(null)
      return
    }
    let active = true
    const targetUrl = screenshotUrlFor(sessionId, state.screenshotVersion)
    const loader = new Image()
    loader.decoding = 'async'
    loader.onload = () => {
      if (active) setDisplayedImageUrl(targetUrl)
    }
    loader.src = targetUrl
    return () => {
      active = false
    }
  }, [sessionId, state.screenshotVersion, state.status])

  // Bind DSH native sidebar refresh shortcut when provided.
  useEffect(() => {
    if (!onBindRefresh) return
    return onBindRefresh(() => {
      void requestRefresh(true)
    })
  }, [onBindRefresh, sessionId])

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  async function copyCurrentUrl(): Promise<void> {
    if (!state.url) return
    try {
      await navigator.clipboard.writeText(state.url)
      setCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  async function switchRuntimeMode(preset: RuntimeModePreset): Promise<void> {
    setSwitchingMode(true)
    setModeError(null)
    try {
      const response = await fetch(CONFIG_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset, sessionId }),
      })
      const payload = (await response.json().catch(() => null)) as {
        state?: unknown
        error?: unknown
      } | null
      if (!response.ok) {
        setModeError(typeof payload?.error === 'string' ? payload.error : t('modeSwitchError'))
        return
      }
      const nextState = parseSessionStateSnapshot(payload?.state)
      if (nextState) applyNextState(nextState)
    } catch {
      setModeError(t('modeSwitchError'))
    } finally {
      setSwitchingMode(false)
    }
  }

  async function runHeadedAction(action: HeadedWindowAction): Promise<void> {
    setHeadedBusy(action)
    setModeError(null)
    try {
      const response = await fetch(HEADED_WINDOW_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action,
          sessionId,
          ...(action === 'launch' && state.url ? { url: state.url } : {}),
        }),
      })
      const payload = (await response.json().catch(() => null)) as {
        state?: unknown
        error?: unknown
      } | null
      if (!response.ok) {
        setModeError(typeof payload?.error === 'string' ? payload.error : t('headedErrorFallback'))
        return
      }
      const nextState = parseSessionStateSnapshot(payload?.state)
      if (nextState) applyNextState(nextState)
    } catch {
      setModeError(t('headedErrorFallback'))
    } finally {
      setHeadedBusy(null)
    }
  }

  const headedStatus = state.headedWindowStatus ?? 'closed'
  const currentPreset = presetFromConfig(state.backendType, state.profileMode)
  const modeOptions = [
    { value: 'chrome-ephemeral' as const, label: t('modePresetChromeEphemeral') },
    { value: 'chrome-persistent' as const, label: t('modePresetChromePersistent') },
    { value: 'chrome-attach' as const, label: t('modePresetChromeAttach') },
    { value: 'webkit-ephemeral' as const, label: t('modePresetWebkit'), disabled: !webkitSupported },
  ]
  const hasActivePage = state.status !== 'idle' && state.status !== 'closed'
  const syncLabel = switchingMode ? t('modeSwitching') : !visible ? t('paused') : streamConnected ? t('live') : t('offline')
  const bannerError = modeError ?? state.error

  return (
    <section className="dsh-webview-browser" aria-label={t('tabTitle')}>
      <header className="dsh-wv-header">
        <div className="dsh-wv-address-bar" title={state.url || t('urlPlaceholder')}>
          <span className="dsh-wv-status-dot" data-status={state.status} aria-hidden="true" />
          <div className="dsh-wv-url-stack">
            <span className="dsh-wv-page-title">{state.title || state.url || t('urlPlaceholder')}</span>
            {state.url && state.title && <span className="dsh-wv-page-url">{state.url}</span>}
          </div>
        </div>

        <Toolbar className="dsh-wv-toolbar" aria-label={t('tabTitle')}>
          <ToolbarIconAction
            label={copied ? t('copied') : t('copyUrl')}
            disabled={!state.url}
            onClick={copyCurrentUrl}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </ToolbarIconAction>
          <ToolbarSeparator className="dsh-wv-toolbar-sep" />
          <ToolbarIconAction
            label={refreshing ? t('refreshing') : t('refresh')}
            disabled={!hasActivePage || refreshing}
            pending={refreshing}
            onClick={() => requestRefresh(true)}
          >
            <RefreshIcon className={refreshing ? 'dsh-wv-spin' : undefined} />
          </ToolbarIconAction>
        </Toolbar>
      </header>

      <div className="dsh-wv-meta-strip">
        <span className="dsh-wv-pill" data-status={state.status}>
          {t(statusMessageKey(state.status))}
        </span>
        <ModeSelect
          value={currentPreset}
          label={t('modeSelectLabel')}
          disabled={switchingMode}
          options={modeOptions}
          onValueChange={(nextPreset) => {
            void switchRuntimeMode(nextPreset)
          }}
        />
        <ProfileSyncPopover
          sessionId={sessionId}
          currentProfileMode={state.profileMode}
          t={t}
          onSynced={(nextState) => {
            setModeError(null)
            applyNextState(nextState)
          }}
        />
        {headedStatus === 'closed' ? (
          <Button
            className="dsh-wv-headed-trigger"
            disabled={headedBusy !== null || switchingMode}
            onClick={() => {
              void runHeadedAction('launch')
            }}
          >
            <ExternalWindowIcon size={12} />
            <span>{headedBusy === 'launch' ? t('headedOpening') : t('headedOpen')}</span>
          </Button>
        ) : (
          <span className="dsh-wv-pill dsh-wv-headed-pill" data-headed-status={headedStatus}>
            {headedStatus === 'human' ? t('headedHumanPill') : t('headedAttachedPill')}
          </span>
        )}
        <span className="dsh-wv-pill">
          {state.viewport.width}×{state.viewport.height}
        </span>
        <span className="dsh-wv-sync-state" data-live={visible && streamConnected && !switchingMode ? 'true' : 'false'}>
          {syncLabel}
        </span>
      </div>

      {headedStatus !== 'closed' && (
        <div className="dsh-wv-headed-banner" data-headed-status={headedStatus} role="status">
          <div className="dsh-wv-headed-copy">
            <strong className="dsh-wv-headed-title">
              {headedStatus === 'human' ? t('headedHumanTitle') : t('headedAttachedTitle')}
            </strong>
            <span className="dsh-wv-headed-desc">
              {headedStatus === 'human' ? t('headedHumanDesc') : t('headedAttachedDesc')}
            </span>
          </div>
          <div className="dsh-wv-headed-actions">
            {headedStatus === 'human' ? (
              <Button
                className="dsh-wv-headed-btn-primary"
                disabled={headedBusy !== null}
                onClick={() => {
                  void runHeadedAction('attach')
                }}
              >
                {headedBusy === 'attach' ? t('headedAttaching') : t('headedAttachAction')}
              </Button>
            ) : (
              <Button
                className="dsh-wv-headed-btn-secondary"
                disabled={headedBusy !== null}
                onClick={() => {
                  void runHeadedAction('pause')
                }}
              >
                {t('headedPauseAction')}
              </Button>
            )}
            <Button
              className="dsh-wv-headed-btn-secondary"
              disabled={headedBusy !== null}
              onClick={() => {
                void runHeadedAction('close')
              }}
            >
              {headedBusy === 'close' ? t('headedClosing') : t('headedCloseAction')}
            </Button>
          </div>
        </div>
      )}

      {headedStatus === 'closed' &&
        state.profileMode === 'attach' &&
        (state.status === 'idle' || state.status === 'error') && (
          <div className="dsh-wv-hint-banner" role="note">
            {t('attachHint')}
          </div>
        )}

      {bannerError && (
        <div className="dsh-wv-error-banner" role="alert">
          {bannerError}
        </div>
      )}

      <div className="dsh-wv-stage" aria-busy={state.status === 'starting' || state.status === 'navigating'}>
        {displayedImageUrl ? (
          <div className="dsh-wv-canvas-frame">
            <img
              className="dsh-wv-screenshot"
              src={displayedImageUrl}
              alt={t('screenshotAlt')}
              draggable={false}
            />
          </div>
        ) : state.status === 'starting' || state.status === 'navigating' ? (
          <div className="dsh-wv-empty" role="status">
            <WebViewGuideIcon size={28} className="dsh-wv-empty-icon" />
            <p className="dsh-wv-empty-title">{t(state.status === 'starting' ? 'starting' : 'navigating')}</p>
            {state.url && <p className="dsh-wv-empty-desc">{state.url}</p>}
          </div>
        ) : (
          <div className="dsh-wv-empty">
            <WebViewGuideIcon size={28} className="dsh-wv-empty-icon" />
            <p className="dsh-wv-empty-title">{t(state.status === 'closed' ? 'closedTitle' : 'emptyTitle')}</p>
            <p className="dsh-wv-empty-desc">{t(state.status === 'closed' ? 'closedDescription' : 'emptyDescription')}</p>
          </div>
        )}
      </div>

      <Collapsible className="dsh-wv-drawer" open={timelineOpen} onOpenChange={setTimelineOpen}>
        <CollapsibleTrigger className="dsh-wv-drawer-trigger">
          <span className="dsh-wv-drawer-title">
            <ChevronIcon className="dsh-wv-chevron" />
            <span>{t('timelineTitle')}</span>
            <span className="dsh-wv-count">{state.actions.length}</span>
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel className="dsh-wv-drawer-panel">
          {state.actions.length === 0 ? (
            <p className="dsh-wv-timeline-empty">{t('timelineEmpty')}</p>
          ) : (
            <Timeline className="dsh-wv-timeline" aria-label={t('timelineTitle')}>
              {state.actions.map((entry, index) => (
                <TimelineItem
                  key={entry.id}
                  className="dsh-wv-timeline-item"
                  data-action-status={entry.status}
                >
                  <TimelineMarker className="dsh-wv-timeline-marker" />
                  {index < state.actions.length - 1 && <TimelineConnector className="dsh-wv-timeline-connector" />}
                  <div className="dsh-wv-timeline-content">
                    <div className="dsh-wv-timeline-row">
                      <TimelineTitle className="dsh-wv-timeline-tool">{entry.tool}</TimelineTitle>
                      <TimelineTime className="dsh-wv-timeline-time" dateTime={entry.timestamp}>
                        {formatDuration(entry.durationMs)} · {formatClockTime(entry.timestamp)}
                      </TimelineTime>
                    </div>
                    <TimelineDescription className="dsh-wv-timeline-summary">
                      {entry.error ? `${entry.summary} — ${entry.error}` : entry.summary}
                    </TimelineDescription>
                  </div>
                </TimelineItem>
              ))}
            </Timeline>
          )}
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )
}
