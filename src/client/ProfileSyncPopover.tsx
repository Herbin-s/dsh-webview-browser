import { useState } from 'react'
import {
  PROFILE_SYNC_PATH,
  parseSessionStateSnapshot,
  type ChromeProfileSourceInfo,
  type ChromeSyncCategory,
  type ProfileSyncDiscoveryResponse,
  type ProfileSyncMetadata,
  type SessionStateSnapshot,
  type WebViewProfileMode,
} from '../shared/protocol.js'
import {
  Button,
  Checkbox,
  CheckboxIndicator,
  ModeSelect,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from './controls.js'
import { CheckIcon, ImportSyncIcon } from './icons.js'
import type { MessageKey, Translate } from './messages.js'

export interface ProfileSyncPopoverProps {
  readonly sessionId: string
  readonly currentProfileMode: WebViewProfileMode
  readonly t: Translate
  readonly onSynced: (nextState: SessionStateSnapshot) => void
}

const DEFAULT_CATEGORIES: readonly ChromeSyncCategory[] = ['storage', 'history']

const CATEGORY_ITEMS: readonly {
  readonly id: ChromeSyncCategory
  readonly labelKey: MessageKey
  readonly availableIn: (profile: ChromeProfileSourceInfo) => boolean
}[] = [
  { id: 'storage', labelKey: 'syncCatStorage', availableIn: (profile) => profile.hasStorage },
  { id: 'history', labelKey: 'syncCatHistory', availableIn: (profile) => profile.hasHistory },
  { id: 'bookmarks', labelKey: 'syncCatBookmarks', availableIn: (profile) => profile.hasBookmarks },
]

function profileKeyOf(profile: Pick<ChromeProfileSourceInfo, 'browserId' | 'profileDirName'>): string {
  return `${profile.browserId}::${profile.profileDirName}`
}

function formatSyncTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function ProfileSyncPopover(props: ProfileSyncPopoverProps) {
  const { sessionId, currentProfileMode, t, onSynced } = props
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [profiles, setProfiles] = useState<readonly ChromeProfileSourceInfo[]>([])
  const [permissionDeniedDirs, setPermissionDeniedDirs] = useState<readonly string[]>([])
  const [selectedProfileKey, setSelectedProfileKey] = useState<string>('')
  const [selectedCategories, setSelectedCategories] = useState<readonly ChromeSyncCategory[]>(DEFAULT_CATEGORIES)
  const [lastSync, setLastSync] = useState<ProfileSyncMetadata | null>(null)
  const [feedback, setFeedback] = useState<{ readonly tone: 'ok' | 'error'; readonly text: string } | null>(null)

  const selectedProfile = profiles.find((profile) => profileKeyOf(profile) === selectedProfileKey) ?? profiles[0] ?? null
  const activeCategories = selectedProfile
    ? selectedCategories.filter((cat) => CATEGORY_ITEMS.find((item) => item.id === cat)?.availableIn(selectedProfile))
    : []

  async function loadDiscovery(): Promise<void> {
    setLoading(true)
    setFeedback(null)
    try {
      const response = await fetch(PROFILE_SYNC_PATH)
      if (!response.ok) {
        setFeedback({ tone: 'error', text: t('syncErrorFallback') })
        return
      }
      const data = (await response.json()) as ProfileSyncDiscoveryResponse
      setProfiles(data.profiles)
      setPermissionDeniedDirs(data.permissionDeniedDirs)
      setLastSync(data.lastSync)

      if (data.profiles.length > 0) {
        const preferred =
          data.lastSync &&
          data.profiles.find(
            (profile) =>
              profile.browserId === data.lastSync!.browserId &&
              profile.profileDirName === data.lastSync!.profileDirName,
          )
        const nextProfile = preferred ?? data.profiles[0]!
        setSelectedProfileKey(profileKeyOf(nextProfile))
      } else {
        setSelectedProfileKey('')
      }

      if (data.lastSync && data.lastSync.categories.length > 0) {
        const validCategories = data.lastSync.categories.filter(
          (cat): cat is ChromeSyncCategory => cat === 'storage' || cat === 'history' || cat === 'bookmarks',
        )
        if (validCategories.length > 0) {
          setSelectedCategories(validCategories)
        }
      }
    } catch {
      setFeedback({ tone: 'error', text: t('syncErrorFallback') })
    } finally {
      setLoading(false)
    }
  }

  function handleOpenChange(nextOpen: boolean): void {
    setOpen(nextOpen)
    if (nextOpen) {
      void loadDiscovery()
    }
  }

  function toggleCategory(category: ChromeSyncCategory, checked: boolean): void {
    setFeedback(null)
    setSelectedCategories((prev) => {
      if (checked) {
        return prev.includes(category) ? prev : [...prev, category]
      }
      return prev.filter((item) => item !== category)
    })
  }

  async function runSync(): Promise<void> {
    if (!selectedProfile || activeCategories.length === 0) return
    setSyncing(true)
    setFeedback(null)
    try {
      const response = await fetch(PROFILE_SYNC_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          browserId: selectedProfile.browserId,
          profileDirName: selectedProfile.profileDirName,
          categories: activeCategories,
          switchToPersistent: true,
          sessionId,
        }),
      })
      const payload = (await response.json().catch(() => null)) as {
        sync?: ProfileSyncMetadata
        state?: unknown
        error?: unknown
      } | null
      if (!response.ok) {
        setFeedback({
          tone: 'error',
          text: typeof payload?.error === 'string' ? payload.error : t('syncErrorFallback'),
        })
        return
      }
      if (payload?.sync) {
        setLastSync(payload.sync)
      }
      const nextState = parseSessionStateSnapshot(payload?.state)
      if (nextState) onSynced(nextState)
      setFeedback({ tone: 'ok', text: t('syncSuccess') })
    } catch {
      setFeedback({ tone: 'error', text: t('syncErrorFallback') })
    } finally {
      setSyncing(false)
    }
  }

  const profileOptions = profiles.map((profile) => ({
    value: profileKeyOf(profile),
    label: `${profile.browserName} · ${profile.displayName}`,
  }))

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger className="dsh-wv-sync-trigger" aria-label={t('syncTrigger')}>
        <ImportSyncIcon size={12} />
        <span>{t('syncTrigger')}</span>
      </PopoverTrigger>
      <PopoverContent className="dsh-wv-popover" side="bottom" align="start" sideOffset={6}>
        <PopoverTitle className="dsh-wv-popover-title">{t('syncTitle')}</PopoverTitle>
        <PopoverDescription className="dsh-wv-popover-desc">{t('syncDesc')}</PopoverDescription>

        {loading ? (
          <p className="dsh-wv-popover-muted">{t('syncLoading')}</p>
        ) : profiles.length === 0 ? (
          <p className="dsh-wv-popover-warn">
            {permissionDeniedDirs.length > 0 ? t('syncPermissionHint') : t('syncNoProfiles')}
          </p>
        ) : (
          <div className="dsh-wv-popover-body">
            <div className="dsh-wv-popover-field">
              <span className="dsh-wv-popover-label">{t('syncProfileLabel')}</span>
              <ModeSelect
                value={selectedProfile ? profileKeyOf(selectedProfile) : ''}
                label={t('syncProfileLabel')}
                disabled={syncing || profileOptions.length <= 1}
                options={profileOptions}
                onValueChange={(nextKey) => {
                  setSelectedProfileKey(nextKey)
                  setFeedback(null)
                }}
              />
            </div>

            <div className="dsh-wv-checkbox-list">
              {CATEGORY_ITEMS.map((item) => {
                const available = selectedProfile ? item.availableIn(selectedProfile) : false
                const checked = available && selectedCategories.includes(item.id)
                return (
                  <label
                    key={item.id}
                    className="dsh-wv-checkbox-row"
                    data-disabled={!available ? 'true' : undefined}
                  >
                    <Checkbox
                      className="dsh-wv-checkbox-box"
                      checked={checked}
                      disabled={syncing || !available}
                      onCheckedChange={(next) => {
                        toggleCategory(item.id, next === true)
                      }}
                    >
                      <CheckboxIndicator className="dsh-wv-checkbox-indicator">
                        <CheckIcon size={10} />
                      </CheckboxIndicator>
                    </Checkbox>
                    <span>{t(item.labelKey)}</span>
                  </label>
                )
              })}
            </div>

            {lastSync && (
              <p className="dsh-wv-popover-meta">
                {t('syncLastPrefix')}
                {lastSync.displayName} · {formatSyncTime(lastSync.syncedAt)}
              </p>
            )}

            {feedback && (
              <p className="dsh-wv-sync-feedback" data-tone={feedback.tone} role={feedback.tone === 'error' ? 'alert' : 'status'}>
                {feedback.text}
              </p>
            )}

            <div className="dsh-wv-popover-actions">
              <Button
                className="dsh-wv-sync-primary"
                disabled={syncing || !selectedProfile || activeCategories.length === 0}
                onClick={() => {
                  void runSync()
                }}
              >
                {syncing
                  ? t('syncing')
                  : currentProfileMode === 'persistent'
                    ? t('syncAction')
                    : t('syncActionAndSwitch')}
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
