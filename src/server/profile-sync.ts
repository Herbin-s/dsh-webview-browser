import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  ChromeProfileSourceInfo,
  ChromeSyncCategory,
  ProfileSyncDiscoveryResponse,
  ProfileSyncMetadata,
} from '../shared/protocol.js'

const SYNC_METADATA_FILENAME = '.dsh-sync-meta.json'
const PROFILE_DIR_PATTERN = /^(?:Default|Profile \d+)$/
const SQLITE_COMPANION_SUFFIXES = ['-journal', '-wal', '-shm'] as const
const SINGLETON_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const

export interface ChromeBrowserRoot {
  readonly browserId: string
  readonly browserName: string
  readonly userDataDir: string
}

export interface DiscoverChromeProfilesOptions {
  readonly targetProfileDir: string
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: Record<string, string | undefined>
  readonly browserRoots?: readonly ChromeBrowserRoot[]
}

export interface SyncChromeProfileOptions extends DiscoverChromeProfilesOptions {
  readonly browserId: string
  readonly profileDirName: string
  readonly categories: readonly ChromeSyncCategory[]
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

export function defaultChromeBrowserRoots(options?: {
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: Record<string, string | undefined>
}): readonly ChromeBrowserRoot[] {
  const platform = options?.platform ?? process.platform
  const home = options?.homeDir ?? homedir()
  const env = options?.env ?? process.env

  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    return [
      { browserId: 'chrome', browserName: 'Google Chrome', userDataDir: join(appSupport, 'Google', 'Chrome') },
      {
        browserId: 'chrome-beta',
        browserName: 'Google Chrome Beta',
        userDataDir: join(appSupport, 'Google', 'Chrome Beta'),
      },
      {
        browserId: 'chrome-canary',
        browserName: 'Google Chrome Canary',
        userDataDir: join(appSupport, 'Google', 'Chrome Canary'),
      },
      { browserId: 'chromium', browserName: 'Chromium', userDataDir: join(appSupport, 'Chromium') },
      {
        browserId: 'brave',
        browserName: 'Brave Browser',
        userDataDir: join(appSupport, 'BraveSoftware', 'Brave-Browser'),
      },
      { browserId: 'edge', browserName: 'Microsoft Edge', userDataDir: join(appSupport, 'Microsoft Edge') },
    ]
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return [
      {
        browserId: 'chrome',
        browserName: 'Google Chrome',
        userDataDir: join(localAppData, 'Google', 'Chrome', 'User Data'),
      },
      {
        browserId: 'chrome-beta',
        browserName: 'Google Chrome Beta',
        userDataDir: join(localAppData, 'Google', 'Chrome Beta', 'User Data'),
      },
      {
        browserId: 'chrome-canary',
        browserName: 'Google Chrome Canary',
        userDataDir: join(localAppData, 'Google', 'Chrome SxS', 'User Data'),
      },
      {
        browserId: 'chromium',
        browserName: 'Chromium',
        userDataDir: join(localAppData, 'Chromium', 'User Data'),
      },
      {
        browserId: 'brave',
        browserName: 'Brave Browser',
        userDataDir: join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      },
      {
        browserId: 'edge',
        browserName: 'Microsoft Edge',
        userDataDir: join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      },
    ]
  }

  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return [
    { browserId: 'chrome', browserName: 'Google Chrome', userDataDir: join(configHome, 'google-chrome') },
    { browserId: 'chrome-beta', browserName: 'Google Chrome Beta', userDataDir: join(configHome, 'google-chrome-beta') },
    {
      browserId: 'chrome-unstable',
      browserName: 'Google Chrome Unstable',
      userDataDir: join(configHome, 'google-chrome-unstable'),
    },
    { browserId: 'chromium', browserName: 'Chromium', userDataDir: join(configHome, 'chromium') },
    { browserId: 'brave', browserName: 'Brave Browser', userDataDir: join(configHome, 'BraveSoftware', 'Brave-Browser') },
    { browserId: 'edge', browserName: 'Microsoft Edge', userDataDir: join(configHome, 'microsoft-edge') },
  ]
}

function readLocalStateProfileNames(userDataDir: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  try {
    const raw = readFileSync(join(userDataDir, 'Local State'), 'utf8')
    const parsed = JSON.parse(raw) as {
      profile?: {
        info_cache?: Record<string, { name?: unknown; gaia_given_name?: unknown; user_name?: unknown }>
      }
    }
    const cache = parsed?.profile?.info_cache
    if (!cache || typeof cache !== 'object') return names
    for (const [dirName, info] of Object.entries(cache)) {
      if (!info || typeof info !== 'object') continue
      const label =
        (typeof info.name === 'string' && info.name.trim()) ||
        (typeof info.gaia_given_name === 'string' && info.gaia_given_name.trim()) ||
        ''
      if (label) {
        names.set(dirName, label)
      }
    }
  } catch {
    // Local State is optional for profile naming.
  }
  return names
}

function isReadableFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isReadableDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

export function loadLastSyncMetadata(targetProfileDir: string): ProfileSyncMetadata | null {
  try {
    const raw = readFileSync(join(targetProfileDir, SYNC_METADATA_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProfileSyncMetadata>
    if (
      typeof parsed.syncedAt === 'string' &&
      typeof parsed.browserId === 'string' &&
      typeof parsed.browserName === 'string' &&
      typeof parsed.profileDirName === 'string' &&
      typeof parsed.displayName === 'string' &&
      Array.isArray(parsed.categories) &&
      Array.isArray(parsed.copiedItems) &&
      Array.isArray(parsed.skippedItems) &&
      Array.isArray(parsed.warnings) &&
      typeof parsed.targetProfileDir === 'string'
    ) {
      return parsed as ProfileSyncMetadata
    }
    return null
  } catch {
    return null
  }
}

export function discoverChromeProfiles(options: DiscoverChromeProfilesOptions): ProfileSyncDiscoveryResponse {
  const roots =
    options.browserRoots ??
    defaultChromeBrowserRoots({
      platform: options.platform,
      homeDir: options.homeDir,
      env: options.env,
    })

  const profiles: ChromeProfileSourceInfo[] = []
  const permissionDeniedDirs: string[] = []

  for (const root of roots) {
    let entries: string[]
    try {
      entries = readdirSync(root.userDataDir)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'EPERM' || code === 'EACCES') {
        permissionDeniedDirs.push(root.userDataDir)
      }
      continue
    }

    const displayNames = readLocalStateProfileNames(root.userDataDir)
    const profileDirs = entries
      .filter((entry) => PROFILE_DIR_PATTERN.test(entry))
      .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })))

    for (const profileDirName of profileDirs) {
      const profilePath = join(root.userDataDir, profileDirName)
      if (!isReadableDir(profilePath)) continue

      const hasStorage =
        isReadableDir(join(profilePath, 'Local Storage')) || isReadableDir(join(profilePath, 'Session Storage'))
      const hasHistory = isReadableFile(join(profilePath, 'History'))
      const hasBookmarks = isReadableFile(join(profilePath, 'Bookmarks'))

      if (!hasStorage && !hasHistory && !hasBookmarks) continue

      const friendly = displayNames.get(profileDirName)
      const displayName = friendly && friendly !== profileDirName ? `${friendly} (${profileDirName})` : profileDirName

      profiles.push({
        browserId: root.browserId,
        browserName: root.browserName,
        profileDirName,
        displayName,
        hasStorage,
        hasHistory,
        hasBookmarks,
      })
    }
  }

  return {
    targetProfileDir: options.targetProfileDir,
    profiles,
    permissionDeniedDirs,
    lastSync: loadLastSyncMetadata(options.targetProfileDir),
  }
}

async function copySqliteFamily(
  sourceFile: string,
  targetFile: string,
  label: string,
  copiedItems: string[],
  warnings: string[],
): Promise<boolean> {
  if (!existsSync(sourceFile)) return false

  await mkdir(dirname(targetFile), { recursive: true })

  // Remove stale SQLite companion files in target so old WAL/journal data never mixes with the new snapshot.
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    await rm(`${targetFile}${suffix}`, { force: true }).catch(() => {})
  }

  await copyFile(sourceFile, targetFile)
  copiedItems.push(label)

  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    const companionSrc = `${sourceFile}${suffix}`
    if (!existsSync(companionSrc)) continue
    try {
      await copyFile(companionSrc, `${targetFile}${suffix}`)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'ENOENT') {
        warnings.push(`Skipped companion file ${basename(companionSrc)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return true
}

async function copyDirectorySkipLocks(
  sourceDir: string,
  targetDir: string,
  warnings: string[],
): Promise<number> {
  let copiedCount = 0
  await mkdir(targetDir, { recursive: true })
  const entries = await readdir(sourceDir, { withFileTypes: true })

  for (const entry of entries) {
    if (entry.name === 'LOCK' || entry.name.startsWith('Singleton')) continue
    const srcPath = join(sourceDir, entry.name)
    const dstPath = join(targetDir, entry.name)

    try {
      if (entry.isDirectory()) {
        copiedCount += await copyDirectorySkipLocks(srcPath, dstPath, warnings)
      } else if (entry.isFile()) {
        await copyFile(srcPath, dstPath)
        copiedCount += 1
      }
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT') {
        // Chrome may rotate LevelDB log/sst files while running; skip transient vanished files safely.
        warnings.push(`Skipped transient file during copy: ${entry.name}`)
      } else {
        warnings.push(`Failed to copy ${entry.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return copiedCount
}

export async function syncChromeProfileSnapshot(options: SyncChromeProfileOptions): Promise<ProfileSyncMetadata> {
  if (!PROFILE_DIR_PATTERN.test(options.profileDirName)) {
    throw new Error(`Invalid Chrome profile directory name: ${options.profileDirName}`)
  }
  if (options.categories.length === 0) {
    throw new Error('Select at least one data category to sync.')
  }

  const roots =
    options.browserRoots ??
    defaultChromeBrowserRoots({
      platform: options.platform,
      homeDir: options.homeDir,
      env: options.env,
    })

  const root = roots.find((candidate) => candidate.browserId === options.browserId)
  if (!root) {
    throw new Error(`Unsupported browser source: ${options.browserId}`)
  }

  const sourceProfileDir = join(root.userDataDir, options.profileDirName)
  try {
    const info = await stat(sourceProfileDir)
    if (!info.isDirectory()) {
      throw new Error(`Chrome profile not found: ${sourceProfileDir}`)
    }
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(
        `Permission denied reading Chrome profile (${sourceProfileDir}). Grant Full Disk Access to the host app on macOS and restart it.`,
      )
    }
    throw new Error(`Chrome profile not accessible: ${sourceProfileDir}`)
  }

  const targetDefaultDir = join(options.targetProfileDir, 'Default')
  await mkdir(targetDefaultDir, { recursive: true })

  // Remove any stale Chromium singleton locks from the isolated profile dir before worker restart.
  for (const lockName of SINGLETON_LOCK_FILES) {
    await rm(join(options.targetProfileDir, lockName), { force: true }).catch(() => {})
  }

  const copiedItems: string[] = []
  const skippedItems: string[] = []
  const warnings: string[] = []
  const categorySet = new Set<ChromeSyncCategory>(options.categories)

  // Never overwrite target Default/Cookies: modern macOS Chrome uses incompatible v10 vs v11
  // cookie encryption between the daily profile and custom --user-data-dir profiles.
  if (categorySet.has('storage')) {
    let copiedAnyStorage = false
    for (const dirName of ['Local Storage', 'Session Storage'] as const) {
      const srcDir = join(sourceProfileDir, dirName)
      const dstDir = join(targetDefaultDir, dirName)
      if (!isReadableDir(srcDir)) continue
      await rm(dstDir, { recursive: true, force: true })
      const fileCount = await copyDirectorySkipLocks(srcDir, dstDir, warnings)
      if (fileCount > 0) {
        copiedItems.push(dirName)
        copiedAnyStorage = true
      }
    }
    if (!copiedAnyStorage) {
      skippedItems.push('Site Storage')
    }
  }

  if (categorySet.has('history')) {
    const copiedHistory = await copySqliteFamily(
      join(sourceProfileDir, 'History'),
      join(targetDefaultDir, 'History'),
      'History',
      copiedItems,
      warnings,
    )
    if (!copiedHistory) {
      skippedItems.push('History')
    }
  }

  if (categorySet.has('bookmarks')) {
    const srcBookmarks = join(sourceProfileDir, 'Bookmarks')
    if (isReadableFile(srcBookmarks)) {
      await copyFile(srcBookmarks, join(targetDefaultDir, 'Bookmarks'))
      copiedItems.push('Bookmarks')
    } else {
      skippedItems.push('Bookmarks')
    }
  }

  const displayNames = readLocalStateProfileNames(root.userDataDir)
  const friendly = displayNames.get(options.profileDirName)
  const displayName =
    friendly && friendly !== options.profileDirName ? `${friendly} (${options.profileDirName})` : options.profileDirName

  const metadata: ProfileSyncMetadata = {
    syncedAt: new Date().toISOString(),
    browserId: root.browserId,
    browserName: root.browserName,
    profileDirName: options.profileDirName,
    displayName,
    categories: [...categorySet],
    copiedItems,
    skippedItems,
    warnings,
    targetProfileDir: options.targetProfileDir,
  }

  await writeFile(join(options.targetProfileDir, SYNC_METADATA_FILENAME), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  return metadata
}
