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

export function normalizeLocalAudioTags(metadata: IAudioMetadata): IAudioMetadata {
  const { common, native } = metadata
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
  return {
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
      date: tags.date, year: number((tags.date ?? tags.year)?.slice(0, 4)) ?? undefined,
      track: position(tags.track), disk: position(tags.disc), movementIndex: position(undefined),
      bpm: number(tags.bpm ?? tags.tbpm) ?? undefined,
      key: tags.initialkey ?? tags.key
    },
    // Preserve tags for ReplayGain and other consumers of native metadata.
    native: { ffprobe: Object.entries(tags).map(([id, value]) => ({ id, value })) },
    nativeTyped: {},
    quality: { warnings: [{ message: 'Metadata recovered with ffprobe after the primary parser failed.' }] }
  }
}
