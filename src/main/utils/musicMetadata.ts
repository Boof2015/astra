import { TrackType, type IOptions, type IAudioMetadata, type IFormat } from 'music-metadata'
import type { FfprobeAudioMetadata } from '../../shared/audio/ffprobeMetadata'
import { extname } from 'path'

const FULL_DURATION_EXTENSIONS = new Set([
  '.aac',
  '.ogg',
  '.opus'
])
const ALBUM_ARTIST_TAG_FAMILIES = ['APEv2', 'vorbis', 'ID3v2.4', 'ID3v2.3', 'ID3v2.2', 'exif', 'asf', 'iTunes', 'AIFF', 'ffprobe']
const ALBUM_ARTIST_LIST_FIELDS = new Set(['ALBUMARTISTS', 'TXXX:ALBUMARTISTS', '----:COM.APPLE.ITUNES:ALBUMARTISTS', 'WM/ALBUMARTISTS'])

export function getMusicMetadataParseOptions(filePath: string, overrides?: IOptions): IOptions | undefined {
  const extension = extname(filePath).toLowerCase()
  const requiresFullParse = FULL_DURATION_EXTENSIONS.has(extension)

  if (!requiresFullParse && !overrides) {
    return undefined
  }

  return {
    ...overrides,
    // ADTS duration requires counting frames. Ogg needs a complete parse for
    // METADATA_BLOCK_PICTURE comments spanning several pages.
    duration: requiresFullParse || overrides?.duration === true
  }
}

// ASF can store the first WM/ARTISTS value in a different header object from
// the rest. Recover its order only when the display credit identifies every
// name unambiguously, preserving punctuation inside individual artist names.
function orderAsfArtists(display: string, artists: string[]): string[] {
  const names = artists.map(artist => {
    const literal = artist.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])', 'giu')
    const match = pattern.exec(display)
    const start = match?.index ?? -1
    return { artist, start, end: start + artist.length, unique: !!match && !pattern.test(display) }
  }).sort((a, b) => a.start - b.start)
  return names.every((name, i) => name.unique && (i === 0 || names[i - 1].end <= name.start))
    ? names.map(name => name.artist)
    : artists
}

function fillPosition(position: IAudioMetadata['common']['track'], value: unknown): void {
  if (typeof value !== 'string') return
  const match = /^(\d+)(?:\s*\/\s*(\d+))?$/.exec(value.trim())
  if (!match) return
  const no = Number(match[1])
  const of = Number(match[2])
  if (Number.isSafeInteger(no) && no > 0) position.no ??= no
  if (Number.isSafeInteger(of) && of > 0) position.of ??= of
}

// These fields can contain a full date even when the reader maps them to a
// number (TYER, for example). Keep the reader's tag-family precedence.
const NATIVE_YEAR_FIELDS: [string, string[]][] = [
  ['APEv2', ['YEAR']], ['vorbis', ['YEAR']],
  ['ID3v2.4', ['TYER', 'TXXX:DATE', 'TXXX:YEAR']], ['ID3v2.3', ['TYER', 'TXXX:DATE', 'TXXX:YEAR']],
  ['ID3v2.2', ['TYE']], ['exif', ['YEAR']], ['asf', ['WM/YEAR', 'DATE', 'YEAR']],
  ['iTunes', ['----:COM.APPLE.ITUNES:YEAR']], ['CAF', ['YEAR']], ['ID3v1', ['YEAR']], ['ffprobe', ['YEAR']]
]

function validMonthDay(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function yearFromTag(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1000 && value <= 9999 ? value : undefined
  if (typeof value !== 'string') return
  // Read the date as written. Applying a timestamp's offset can change the year.
  const date = value.trim()
    .replace(/[T ](?:[01]\d|2[0-3])(?::[0-5]\d(?::[0-5]\d(?:[.,]\d+)?)?)?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/i, '')
    .replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
  const yearFirst = /^(\d{4})(?:([-/.])(\d{1,2})(?:\2(\d{1,2}))?)?$/.exec(date)
  if (yearFirst) {
    const year = Number(yearFirst[1])
    if (!year) return
    const month = Number(yearFirst[3] ?? 0)
    const day = Number(yearFirst[4] ?? 0)
    // Taggers also use 00 for an unknown trailing month or day.
    if (month === 0) return day === 0 ? year : undefined
    return validMonthDay(year, month, day || 1) ? year : undefined
  }
  const yearLast = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/.exec(date)
  if (!yearLast) return
  const year = Number(yearLast[4])
  const firstPart = Number(yearLast[1])
  const secondPart = Number(yearLast[3])
  if (year && (validMonthDay(year, firstPart, secondPart) || validMonthDay(year, secondPart, firstPart))) return year
}

function resolveLocalYear({ common, native }: IAudioMetadata): number | undefined {
  const dateYear = yearFromTag(common.date)
  if (dateYear !== undefined) return dateYear

  // music-metadata derives common.year from the first four characters of a
  // date, and uses parseInt for year fields. Only trust an independent number.
  let numericYear = common.year
  if (typeof common.date === 'string' && numericYear === Number.parseInt(common.date.slice(0, 4), 10)) numericYear = undefined
  for (const [family, fields] of NATIVE_YEAR_FIELDS) {
    const tags = native[family]
    if (!tags) continue
    for (const field of fields) {
      for (let i = tags.length - 1; i >= 0; i--) {
        if (tags[i].id.toUpperCase() !== field) continue
        const year = yearFromTag(tags[i].value)
        if (year !== undefined) return year
        numericYear = undefined
      }
    }
  }
  return yearFromTag(numericYear) ?? yearFromTag(common.releasedate)
}

export function normalizeLocalAudioTags(metadata: IAudioMetadata): IAudioMetadata {
  const { common, native } = metadata
  common.year = resolveLocalYear(metadata)
  // Keep explicit plural credits separate from the singular display string.
  // Choose one tag family, so a secondary legacy tag cannot append duplicates.
  for (const family of ALBUM_ARTIST_TAG_FAMILIES) {
    const tags = native[family]
    if (!tags) continue
    const credits: string[] = []
    for (const tag of tags) {
      if (!ALBUM_ARTIST_LIST_FIELDS.has(tag.id.toUpperCase())) continue
      const values = Array.isArray(tag.value) ? tag.value : [tag.value]
      for (const value of values) {
        if (typeof value === 'string' && value.trim()) credits.push(value.trim())
      }
    }
    if (credits.length) {
      common.albumartists = credits
      break
    }
  }
  if (common.artist && common.artists && common.artists.length > 1 &&
      native.asf?.some(tag => tag.id.toUpperCase() === 'WM/ARTISTS')) {
    common.artists = orderAsfArtists(common.artist, common.artists)
  }
  for (const tag of native.vorbis ?? []) {
    switch (tag.id.toUpperCase()) {
      case 'TRACK': fillPosition(common.track, tag.value); break
      case 'DISC': fillPosition(common.disk, tag.value); break
    }
  }
  return metadata
}

// These codecs have no profile to recover. Require affirmative evidence
// from the primary parser before bypassing the normal ffprobe fallback.
export function verifiedLocalCodec(filePath: string, format?: IFormat): 'flac' | 'opus' | 'alac' | undefined {
  const channels = format?.numberOfChannels
  if (!format || !channels || !Number.isInteger(channels) || channels < 1) return
  if (!format.sampleRate || !Number.isFinite(format.sampleRate) || format.sampleRate <= 0) return
  const extension = extname(filePath).toLowerCase()
  if (extension === '.flac' && format.container === 'FLAC' && format.codec === 'FLAC' && channels <= 8) return 'flac'

  // Aggregate format fields can describe another stream in a mixed or chained file.
  const [track] = format.trackInfo
  if (!format.hasAudio || format.hasVideo || format.codecProfile || format.trackInfo.length !== 1 || track?.type !== TrackType.audio ||
      track.audio?.channels !== channels || track.audio.samplingFrequency !== format.sampleRate ||
      track.codecName !== format.codec) return
  if ((extension === '.opus' || extension === '.ogg') && format.container === 'Ogg' && track.codecName === 'Opus' && channels <= 255) return 'opus'
  if ((extension === '.m4a' || extension === '.alac') && track.codecName === 'ALAC' &&
      track.codecId === 'alac' && track.lossless && channels <= 8) return 'alac'
}

// Some playable MP4 sample descriptions are rejected by music-metadata before tags are read.
export function musicMetadataFromFfprobe(probe: FfprobeAudioMetadata): IAudioMetadata {
  const tags = probe.tags
  const number = (value: string | undefined): number | null => {
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
  }
  const position = (value: string | undefined) => {
    const [no, of] = (value ?? '').split('/')
    return { no: number(no), of: number(of) }
  }
  return normalizeLocalAudioTags({
    format: {
      trackInfo: [], tagTypes: [],
      codec: probe.codec ?? undefined, codecProfile: probe.codecProfile ?? undefined,
      numberOfChannels: probe.channels ?? undefined, duration: probe.duration ?? undefined,
      sampleRate: probe.sampleRate ?? undefined, bitsPerSample: probe.bitDepth ?? undefined,
      bitrate: probe.bitrate ?? undefined
    },
    common: {
      title: tags.title, artist: tags.artist, album: tags.album,
      albumartist: tags.album_artist ?? tags.albumartist,
      genre: tags.genre ? [tags.genre] : undefined,
      date: tags.date, releasedate: tags.releasedate,
      track: position(tags.track), disk: position(tags.disc), movementIndex: position(undefined),
      bpm: number(tags.bpm ?? tags.tbpm) ?? undefined,
      key: tags.initialkey ?? tags.key
    },
    // Preserve tags for ReplayGain and other consumers of native metadata.
    native: { ffprobe: Object.entries(tags).map(([id, value]) => ({ id, value })) },
    nativeTyped: {},
    quality: { warnings: [{ message: 'Metadata recovered with ffprobe after the primary parser failed.' }] }
  })
}
