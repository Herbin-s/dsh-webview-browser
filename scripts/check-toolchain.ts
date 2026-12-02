const MIN_MAJOR = 1
const MIN_MINOR = 4
const MIN_PATCH = 4

function parseSemver(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const
}

const parsed = parseSemver(Bun.version)
const versionOk =
  parsed !== null &&
  (parsed[0] > MIN_MAJOR ||
    (parsed[0] === MIN_MAJOR && parsed[1] > MIN_MINOR) ||
    (parsed[0] === MIN_MAJOR && parsed[1] === MIN_MINOR && parsed[2] >= MIN_PATCH))

if (!versionOk || typeof Bun.WebView !== 'function') {
  throw new Error(
    `Expected Bun >= ${MIN_MAJOR}.${MIN_MINOR}.${MIN_PATCH} with Bun.WebView support; received ${Bun.version} (${Bun.revision}).`,
  )
}
