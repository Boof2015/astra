import assert from 'node:assert/strict'
import test from 'node:test'
import { TrackType, type IAudioMetadata, type IFormat } from 'music-metadata'
import { parseFfprobeAudioMetadata } from '../../shared/audio/ffprobeMetadata.ts'
import { musicMetadataFromFfprobe, normalizeLocalAudioTags, verifiedLocalCodec } from './musicMetadata.ts'
import { selectEmbeddedCover } from './embeddedCover.ts'

function emptyMetadata(): IAudioMetadata {
  return {
    format: { tagTypes: [], trackInfo: [] }, native: {}, nativeTyped: {}, quality: { warnings: [] },
    common: { track: { no: null, of: null }, disk: { no: null, of: null }, movementIndex: { no: null, of: null } }
  }
}

test('explicit album artist credits retain tag order and punctuation across tag families', () => {
  for (const [family, id] of [
    ['vorbis', 'ALBUMARTISTS'], ['APEv2', 'AlbumArtists'], ['ID3v2.3', 'TXXX:ALBUMARTISTS'],
    ['iTunes', '----:com.apple.iTunes:ALBUMARTISTS'], ['asf', 'WM/AlbumArtists']
  ]) {
    const metadata = emptyMetadata()
    metadata.common.albumartist = 'An ensemble with guests'
    metadata.common.albumartists = ['An ensemble with guests']
    metadata.native[family] = ['Earth, Wind & Fire', 'The Emotions'].map(value => ({ id, value }))
    const { common } = normalizeLocalAudioTags(metadata)
    assert.equal(common.albumartist, 'An ensemble with guests')
    assert.deepEqual(common.albumartists, ['Earth, Wind & Fire', 'The Emotions'])
  }
})

test('ASF credits follow an unambiguous display credit and otherwise retain parsed order', () => {
  const metadata = emptyMetadata()
  metadata.native.asf = [{ id: 'WM/ARTISTS', value: 'B' }, { id: 'WM/ARTISTS', value: 'A' }]
  metadata.common.artists = ['B', 'A']
  metadata.common.artist = 'A feat. B'
  assert.deepEqual(normalizeLocalAudioTags(metadata).common.artists, ['A', 'B'])
  metadata.common.artist = 'Various Artists'
  metadata.common.artists = ['B', 'A']
  assert.deepEqual(normalizeLocalAudioTags(metadata).common.artists, ['B', 'A'])
})

test('Vorbis TRACK and DISC fill missing positions without replacing canonical fields', () => {
  const metadata = emptyMetadata()
  metadata.common.track.of = 12
  metadata.native.vorbis = [
    { id: 'TRACK', value: 'two' }, { id: 'track', value: '02/99' }, { id: 'DISC', value: '1 / 2' }
  ]
  normalizeLocalAudioTags(metadata)
  assert.deepEqual(metadata.common.track, { no: 2, of: 12 })
  assert.deepEqual(metadata.common.disk, { no: 1, of: 2 })
})

test('embedded covers honor APEv2 roles, skip invalid bytes and keep unlabelled file order', async () => {
  const metadata = emptyMetadata()
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000050001a29903a60000000049454e44ae426082', 'hex')
  const back = { format: 'image/png', data: png }
  const front = { format: 'image/png', data: Buffer.from(png) }
  metadata.common.picture = [back, front]
  assert.equal(await selectEmbeddedCover(metadata), back)
  metadata.native.APEv2 = [{ id: 'Cover Art (Front)', value: front }]
  assert.equal(await selectEmbeddedCover(metadata), front)
  const corrupt = { ...front, type: 'Cover (front)', data: Buffer.from('broken image') }
  metadata.common.picture = [back, corrupt]
  assert.equal(await selectEmbeddedCover(metadata), back)
  metadata.common.picture = [corrupt]
  assert.equal(await selectEmbeddedCover(metadata), undefined)
})

test('Opus and ALAC probe exemptions require matching single-stream metadata', () => {
  const track = { type: TrackType.audio, codecName: 'Opus', audio: { channels: 2, samplingFrequency: 48000 } }
  const format: IFormat = { tagTypes: [], trackInfo: [track], hasAudio: true, codec: 'Opus', container: 'Ogg', numberOfChannels: 2, sampleRate: 48000 }
  assert.equal(verifiedLocalCodec('a.OGG', format), 'opus')
  assert.equal(verifiedLocalCodec('a.opus', { ...format, trackInfo: [] }), undefined)
  assert.equal(verifiedLocalCodec('a.opus', { ...format, numberOfChannels: 6 }), undefined)
  assert.equal(verifiedLocalCodec('a.opus', { ...format, container: undefined }), undefined)
  const alac = { ...track, codecId: 'alac', codecName: 'ALAC', lossless: true }
  const mp4 = { ...format, codec: 'ALAC', container: 'M4A/isom', trackInfo: [alac] }
  assert.equal(verifiedLocalCodec('a.m4a', mp4), 'alac')
  assert.equal(verifiedLocalCodec('a.alac', { ...mp4, trackInfo: [alac, alac] }), undefined)
  assert.equal(verifiedLocalCodec('a.m4a', { ...mp4, trackInfo: [{ ...alac, codecId: 'ec-3' }] }), undefined)
})

test('ffprobe fallback recovers MP4 tags and stream properties after primary parser failure', () => {
  const probe = parseFfprobeAudioMetadata(JSON.stringify({
    streams: [{ codec_type: 'audio', codec_name: 'eac3', profile: 'Dolby Digital Plus + Dolby Atmos',
      channels: 6, sample_rate: '48000', duration: '329.577542', bit_rate: '768000', bits_per_sample: 0 }],
    format: { tags: { TITLE: 'Test song', artist: 'Test artist', album: 'Test album', album_artist: 'Album artist',
      track: '10/14', disc: '1/2', date: '1991-11-26', genre: 'Pop', replaygain_track_gain: '-4.2 dB' } }
  }))!
  const metadata = musicMetadataFromFfprobe(probe)
  assert.equal(metadata.common.title, 'Test song')
  assert.equal(metadata.common.artist, 'Test artist')
  assert.equal(metadata.common.albumartist, 'Album artist')
  assert.equal(metadata.common.year, 1991)
  assert.deepEqual(metadata.common.track, { no: 10, of: 14 })
  assert.deepEqual(metadata.common.disk, { no: 1, of: 2 })
  assert.equal(metadata.format.duration, 329.577542)
  assert.equal(metadata.format.sampleRate, 48000)
  assert.equal(metadata.format.bitrate, 768000)
  assert.equal(metadata.format.bitsPerSample, undefined)
  assert.ok(metadata.native.ffprobe.some(tag => tag.id === 'replaygain_track_gain'))
})

test('missing and malformed fallback properties stay absent instead of becoming zero or NaN', () => {
  const probe = parseFfprobeAudioMetadata('{"streams":[{"codec_name":"aac","duration":"N/A"}],"format":{"tags":{"track":"bad/0","date":"bad"}}}')!
  const metadata = musicMetadataFromFfprobe(probe)
  assert.equal(metadata.format.duration, undefined)
  assert.equal(metadata.common.year, undefined)
  assert.deepEqual(metadata.common.track, { no: null, of: null })
})
