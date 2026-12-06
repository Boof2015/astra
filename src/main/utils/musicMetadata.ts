import type { IAudioMetadata, ICommonTagsResult, IOptions } from 'music-metadata'
import { extname } from 'path'

const FULL_OGG_METADATA_EXTENSIONS = new Set([
  '.ogg',
  '.opus'
])

export function getMusicMetadataParseOptions(filePath: string, overrides?: IOptions): IOptions | undefined {
  const extension = extname(filePath).toLowerCase()
  const requiresFullParse = FULL_OGG_METADATA_EXTENSIONS.has(extension)

  if (!requiresFullParse && !overrides) {
    return undefined
  }

  return {
    ...overrides,
    // music-metadata stops Ogg parsing early unless duration parsing is enabled,
    // which can truncate large METADATA_BLOCK_PICTURE payloads in Opus/Vorbis tags.
    duration: requiresFullParse || overrides?.duration === true
  }
}

function isValidYear(value: number): boolean {
  return Number.isInteger(value) && value >= 1000 && value <= 9999
}

const RELEASE_YEAR_TAG_IDS = new Set([
  'tdrc',
  'tdrl',
  'tyer',
  'tye',
  'date',
  'year',
  'releasedate',
  'releaseyear',
  '©day',
  '©yr',
  'icrd',
  'idit',
  'date_recorded',
  'wm/year'
])

function isReleaseYearTag(tagId: string): boolean {
  const normalized = tagId.toLowerCase()
  const suffix = normalized.slice(normalized.lastIndexOf(':') + 1)
  return RELEASE_YEAR_TAG_IDS.has(normalized) || RELEASE_YEAR_TAG_IDS.has(suffix)
}

function parseYearFromDateValue(value: string | undefined): number | null {
  const trimmed = value?.trim()
  if (!trimmed) return null

  const yearOnly = /^(\d{4})$/.exec(trimmed)
  if (yearOnly) {
    const year = Number(yearOnly[1])
    return isValidYear(year) ? year : null
  }

  // YYYY-MM-DD, also allowing YYYY-MM and an optional time suffix.
  const yearFirst = /^(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?(?:[T\s].*)?$/.exec(trimmed)
  if (yearFirst) {
    const year = Number(yearFirst[1])
    const month = Number(yearFirst[2])
    const day = yearFirst[3] === undefined ? null : Number(yearFirst[3])
    if (!isValidYear(year) || month < 1 || month > 12) return null
    if (day !== null && (day < 1 || day > 31)) return null
    return year
  }

  // MM-DD-YYYY and DD-MM-YYYY; the year is the trailing component in both.
  const yearLast = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[T\s].*)?$/.exec(trimmed)
  if (yearLast) {
    const first = Number(yearLast[1])
    const second = Number(yearLast[2])
    const year = Number(yearLast[3])
    const firstCanBeMonth = first >= 1 && first <= 12 && second >= 1 && second <= 31
    const secondCanBeMonth = second >= 1 && second <= 12 && first >= 1 && first <= 31
    if (!isValidYear(year) || (!firstCanBeMonth && !secondCanBeMonth)) return null
    return year
  }

  return null
}

export function resolveMetadataYear(
  metadata: Pick<ICommonTagsResult, 'year' | 'date' | 'releasedate'>,
  nativeTags?: IAudioMetadata['native']
): number | null {
  for (const value of [metadata.date, metadata.releasedate]) {
    const year = parseYearFromDateValue(value)
    if (year !== null) return year
  }

  if (typeof metadata.year === 'number' && isValidYear(metadata.year)) {
    return metadata.year
  }

  if (!nativeTags) return null

  for (const tags of Object.values(nativeTags)) {
    for (const tag of tags) {
      if (!isReleaseYearTag(tag.id) || typeof tag.value !== 'string') continue
      const year = parseYearFromDateValue(tag.value)
      if (year !== null) return year
    }
  }

  return null
}
