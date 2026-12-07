import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import test from 'node:test'
import { updateFile } from 'music-metadata'
import { pathToFileURL } from 'url'
import { createRequire, syncBuiltinESMExports } from 'module'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as library from './library.ts'
import { ProviderStateSync } from './providerStateSync.ts'
import { PlexSources } from './plexSources.ts'
import { fetchPlexUserStates, writePlexRating, type PlexCredentials } from './plex.ts'
import type { ProviderSyncRef, ProviderSyncField, ProviderSyncValue, ProviderUserState } from '../../types/providerSync.ts'
import { resolveAlbumFixtureTracks, type ResolveAlbumFixtureTrack } from '../../shared/library/__fixtures__/resolveAlbums.ts'
import type { StatsTransferTrackTuple } from '../../shared/stats/statsTransfer.ts'
import {
  createDefaultDynamicPlaylistRules,
  normalizeDynamicPlaylistRules,
  serializeDynamicPlaylistRules,
  type DynamicPlaylistRulesV2,
  type DynamicPlaylistCondition,
  type DynamicPlaylistRulesV1,
  type DynamicPlaylistTextField,
  type DynamicPlaylistTextOperator
} from '../../shared/playlists/dynamicPlaylist.ts'

interface TestSqliteStatement {
  run(...params: unknown[]): void
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface TestSqliteDatabase {
  prepare(sql: string): TestSqliteStatement
  close(): void
}

type TestSqliteDatabaseConstructor = new (path: string) => TestSqliteDatabase

const require = createRequire(import.meta.url)
const TestSqliteDatabase = require('better-sqlite3') as TestSqliteDatabaseConstructor

function createRiffChunk(id: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.write(id, 0, 'ascii')
  header.writeUInt32LE(payload.length, 4)
  const padding = payload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0)
  return Buffer.concat([header, payload, padding])
}

function createInfoTextChunk(id: string, value: string): Buffer {
  return createRiffChunk(id, Buffer.from(`${value}\0`, 'ascii'))
}

function createTaggedWavFixture(title: string, artist: string, info: Record<string, string> = {}): Buffer {
  const formatPayload = Buffer.alloc(16)
  formatPayload.writeUInt16LE(1, 0)
  formatPayload.writeUInt16LE(1, 2)
  formatPayload.writeUInt32LE(8000, 4)
  formatPayload.writeUInt32LE(16000, 8)
  formatPayload.writeUInt16LE(2, 12)
  formatPayload.writeUInt16LE(16, 14)

  const infoPayload = Buffer.concat([
    Buffer.from('INFO', 'ascii'),
    createInfoTextChunk('INAM', title),
    createInfoTextChunk('IART', artist),
    ...Object.entries(info).map(([id, value]) => createInfoTextChunk(id, value))
  ])
  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    createRiffChunk('fmt ', formatPayload),
    createRiffChunk('LIST', infoPayload),
    createRiffChunk('data', Buffer.alloc(2))
  ])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

async function writeTaggedWavFixture(filePath: string, title: string, artist: string): Promise<void> {
  await writeFile(filePath, createTaggedWavFixture(title, artist))
}

const TINY_PNG_FIXTURE = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000050001a29903a60000000049454e44ae426082',
  'hex'
)

// Raw connections a test keeps open for its whole body. Windows cannot delete a
// database file that is still open, so they close before the folder is removed.
const openRawDatabases = new Set<TestSqliteDatabase>()

function openRawLibraryDb(dir: string): TestSqliteDatabase {
  const raw = new TestSqliteDatabase(join(dir, 'library.db'))
  openRawDatabases.add(raw)
  return raw
}

async function setupEmptyLibrary(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'astra-library-sqlite-'))
  process.env.ASTRA_TEST_USER_DATA = dir
  await library.initDatabase()

  t.after(async () => {
    for (const raw of openRawDatabases) raw.close()
    openRawDatabases.clear()
    library.closeDatabase()
    delete process.env.ASTRA_TEST_USER_DATA
    await rm(dir, { recursive: true, force: true })
  })

  return dir
}

function createRemoteTrack(
  overrides: Partial<library.SubsonicTrackUpsertInput> & Pick<library.SubsonicTrackUpsertInput, 'path' | 'title' | 'artist' | 'album'>
): library.SubsonicTrackUpsertInput {
  return {
    path: overrides.path,
    title: overrides.title,
    artist: overrides.artist,
    artist_names: overrides.artist_names ?? null,
    album: overrides.album,
    album_artist: overrides.album_artist ?? null,
    album_artist_names: overrides.album_artist_names ?? null,
    duration: overrides.duration ?? 180,
    track_number: overrides.track_number ?? null,
    track_total: overrides.track_total ?? null,
    disc_number: overrides.disc_number ?? null,
    disc_total: overrides.disc_total ?? null,
    year: overrides.year ?? null,
    genre: overrides.genre ?? null,
    genres: overrides.genres ?? (overrides.genre ? [overrides.genre] : []),
    artwork_hash: overrides.artwork_hash ?? null,
    format: overrides.format ?? 'flac',
    sample_rate: overrides.sample_rate ?? 44_100,
    bit_depth: overrides.bit_depth ?? 16,
    bitrate: overrides.bitrate ?? null,
    channels: overrides.channels ?? 2,
    codec: overrides.codec ?? 'flac',
    codec_profile: overrides.codec_profile ?? null,
    is_atmos_joc: overrides.is_atmos_joc ?? 0,
    replaygain_track_gain_db: overrides.replaygain_track_gain_db ?? null,
    replaygain_album_gain_db: overrides.replaygain_album_gain_db ?? null,
    bpm: overrides.bpm ?? null,
    musical_key: overrides.musical_key ?? null,
    source_track_id: overrides.source_track_id ?? overrides.path,
    source_path: overrides.source_path ?? overrides.path
  }
}

async function setupSeededLibrary(t: test.TestContext): Promise<string> {
  const dir = await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Test Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://1/split-a',
      source_track_id: 'split-a',
      title: 'Split A',
      artist: 'Artist A',
      album: 'Split Release',
      artwork_hash: 'shared-cover',
      track_number: 1,
      year: 2024
    }),
    createRemoteTrack({
      path: 'subsonic://1/split-b',
      source_track_id: 'split-b',
      title: 'Split B',
      artist: 'Artist B',
      album: 'Split Release',
      artwork_hash: 'shared-cover',
      track_number: 2,
      year: 2024
    }),
    createRemoteTrack({
      path: 'subsonic://1/teen-1',
      source_track_id: 'teen-1',
      title: 'Teen Intro',
      artist: 'Jane Remover',
      album: 'Teen Week',
      artwork_hash: 'teen-a',
      track_number: 1,
      year: 2021
    }),
    createRemoteTrack({
      path: 'subsonic://1/teen-2',
      source_track_id: 'teen-2',
      title: 'Teen Feature',
      artist: 'Jane Remover feat. Venturing',
      album: 'Teen Week',
      artwork_hash: 'teen-b',
      track_number: 2,
      year: 2021
    })
  ])

  return dir
}

test('server lyrics cache round-trips plain and synced payloads and follows connection changes', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Lyrics source', base_url: 'https://music.example', username: 'listener', secret_encrypted: 'secret', enabled: 1
  })
  const path = `subsonic://${source.id}/track/song`
  const otherPath = `subsonic://${source.id + 1}/track/song`
  const cache = async (trackPath: string, synced = false): Promise<void> => {
    await library.upsertLyricsCache({
      trackPath, metadataSignature: 'lyrics-test', status: 'hit', source: 'server', provider: null,
      plainLyrics: '夜空\n\n星の歌', syncedLyrics: synced ? '[00:01.250]夜空\n[00:02.000]\n[00:03.000]星の歌' : null,
      syncedLines: synced ? [
        { timestampMs: 1250, text: '夜空' }, { timestampMs: 2000, text: '', kind: 'silence' }, { timestampMs: 3000, text: '星の歌' }
      ] : []
    })
  }
  await cache(path)
  assert.equal(library.getLyricsCache(path, 'lyrics-test')?.source, 'server')
  assert.equal(library.getLyricsCache(path, 'lyrics-test')?.format, 'plain')
  assert.equal(library.getLyricsCache(path, 'lyrics-test')?.provider, null)
  assert.equal(library.getLyricsCache(path, 'lyrics-test')?.plainLyrics, '夜空\n\n星の歌')
  await cache(path, true)
  assert.equal(library.getLyricsCache(path, 'lyrics-test')?.format, 'lrc')
  assert.deepEqual(library.getLyricsCache(path, 'lyrics-test')?.syncedLines[1], { timestampMs: 2000, text: '', kind: 'silence' })
  await cache(otherPath)
  await library.updateSubsonicSource(source.id, { name: 'Renamed', last_status: 'ok' })
  assert.ok(library.getLyricsCache(path, 'lyrics-test'), 'name and status updates retain lyrics')
  for (const change of [{ base_url: 'https://new.example' }, { username: 'another' }, { secret_encrypted: 'new-secret' }]) {
    await library.updateSubsonicSource(source.id, change)
    assert.equal(library.getLyricsCache(path, 'lyrics-test'), null)
    assert.ok(library.getLyricsCache(otherPath, 'lyrics-test'), 'other servers are unaffected')
    await cache(path)
  }
  await library.deleteSubsonicSource(source.id, false)
  assert.equal(library.getLyricsCache(path, 'lyrics-test'), null)
  assert.ok(library.getLyricsCache(otherPath, 'lyrics-test'))
})

async function setupLegacyPlaycountLibrary(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'astra-library-playcount-migration-'))
  process.env.ASTRA_TEST_USER_DATA = dir

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    directDb.prepare(`
      CREATE TABLE tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        artist_names_json TEXT,
        album TEXT NOT NULL,
        album_artist TEXT,
        album_artist_names_json TEXT,
        duration REAL NOT NULL,
        track_number INTEGER,
        disc_number INTEGER,
        year INTEGER,
        genre TEXT,
        genre_names_json TEXT,
        artwork_hash TEXT,
        format TEXT NOT NULL,
        sample_rate INTEGER,
        bit_depth INTEGER,
        bitrate INTEGER,
        channels INTEGER,
        codec TEXT,
        codec_profile TEXT,
        is_atmos_joc INTEGER,
        replaygain_track_gain_db REAL,
        replaygain_album_gain_db REAL,
        bpm REAL,
        musical_key TEXT,
        source_type TEXT NOT NULL DEFAULT 'local',
        source_id INTEGER,
        source_track_id TEXT,
        source_path TEXT,
        is_available INTEGER NOT NULL DEFAULT 1,
        availability_reason TEXT,
        file_created_at INTEGER,
        sync_session_key TEXT,
        latest_sync_dismissed_at INTEGER,
        added_at INTEGER NOT NULL,
        modified_at INTEGER NOT NULL
      )
    `).run()
    directDb.prepare(`
      INSERT INTO tracks (
        path,
        title,
        artist,
        album,
        duration,
        format,
        source_type,
        is_available,
        added_at,
        modified_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'local', 1, ?, ?)
    `).run('/legacy/track.flac', 'Legacy Track', 'Legacy Artist', 'Legacy Album', 180, 'flac', 1_000, 1_000)
    directDb.prepare(`
      CREATE TABLE recently_played (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_path TEXT NOT NULL,
        played_at INTEGER NOT NULL
      )
    `).run()
    directDb.prepare('INSERT INTO recently_played (track_path, played_at) VALUES (?, ?)').run('/legacy/track.flac', 2_000)
  } finally {
    directDb.close()
  }

  await library.initDatabase()

  t.after(async () => {
    library.closeDatabase()
    delete process.env.ASTRA_TEST_USER_DATA
    await rm(dir, { recursive: true, force: true })
  })

  return dir
}

test('Home dashboard defaults to 30 releases with stable ordering, bounds, and exclusions', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  const albumName = (index: number) => `Home Album ${String(index).padStart(2, '0')}`
  withDirectLibraryDb(userDataDir, (directDb) => {
    const insert = directDb.prepare(`
      INSERT INTO tracks (
        path, title, artist, album, duration, format, added_at, modified_at,
        play_count, last_played_at, is_available
      ) VALUES (?, ?, 'Home Artist', ?, 180, 'flac', ?, ?, 1, ?, ?)
    `)
    for (let index = 0; index <= 80; index += 1) {
      insert.run(
        `/home/track-${index}.flac`, `Home Track ${index}`, albumName(index),
        now - (200 + index) * day, now, now - (120 + index) * day,
        index === 80 ? 0 : 1
      )
    }
  })

  const defaultDashboard = library.getHomeDashboard()
  const expectedRecentAlbums = Array.from({ length: 30 }, (_, index) => albumName(index))
  assert.deepEqual(defaultDashboard.recent_releases.map((entry) => entry.album), expectedRecentAlbums)
  assert.deepEqual(defaultDashboard.newly_added_releases.map((entry) => entry.album), expectedRecentAlbums)
  assert.equal(defaultDashboard.rediscover_releases.length, 30)

  const excludedRelease = defaultDashboard.rediscover_releases[0]!
  const query = { excludedReleaseIdentityKeys: [excludedRelease.identity_key] }
  const dashboard = library.getHomeDashboard(query)
  assert.deepEqual(library.getHomeDashboard(query), dashboard)
  assert.equal(dashboard.rediscover_releases.length, 30)
  const recentKeys = new Set(dashboard.recent_releases.map((entry) => entry.identity_key))
  for (const row of [dashboard.recent_releases, dashboard.rediscover_releases, dashboard.newly_added_releases]) {
    assert.equal(new Set(row.map((entry) => entry.identity_key)).size, 30)
    assert.ok(row.every((entry) => entry.available_track_count > 0 && entry.album !== albumName(80)))
  }
  assert.ok(dashboard.rediscover_releases.every((entry) => (
    !recentKeys.has(entry.identity_key) && entry.identity_key !== excludedRelease.identity_key
  )))
  assert.deepEqual(library.getHomeDashboard({
    ...query, jumpBackInReleaseLimit: 100, rediscoverLimit: 100, newlyAddedLimit: 100
  }), dashboard)
  assert.deepEqual(library.getHomeDashboard({
    ...query, jumpBackInReleaseLimit: NaN, rediscoverLimit: Infinity, newlyAddedLimit: NaN
  }), dashboard)
  const smaller = library.getHomeDashboard({
    jumpBackInReleaseLimit: 6.9, rediscoverLimit: 12.9, newlyAddedLimit: 12.9
  })
  assert.equal(smaller.recent_releases.length, 30)
  assert.equal(smaller.rediscover_releases.length, 12)
  assert.equal(smaller.newly_added_releases.length, 12)
  assert.ok(smaller.rediscover_releases.every((entry) => !expectedRecentAlbums.slice(0, 6).includes(entry.album)))
  const minimums = library.getHomeDashboard({
    jumpBackInReleaseLimit: -1, rediscoverLimit: -1, newlyAddedLimit: -1
  })
  assert.equal(minimums.rediscover_releases.length, 8)
  assert.equal(minimums.newly_added_releases.length, 8)
})

test('Home dashboard leaves empty and smaller eligible collections short', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const empty = library.getHomeDashboard()
  assert.deepEqual(empty.recent_releases, [])
  assert.deepEqual(empty.rediscover_releases, [])
  assert.deepEqual(empty.newly_added_releases, [])

  withDirectLibraryDb(userDataDir, (directDb) => {
    const insert = directDb.prepare(`
      INSERT INTO tracks (
        path, title, artist, album, duration, format, added_at, modified_at,
        play_count, last_played_at, is_available
      ) VALUES (?, 'Home Track', 'Home Artist', ?, 180, 'flac', 1, 1, ?, ?, ?)
    `)
    insert.run('/home/recent.flac', 'Recent', 1, 2, 1)
    insert.run('/home/unplayed.flac', 'Unplayed', 0, null, 1)
    insert.run('/home/unavailable.flac', 'Unavailable', 0, null, 0)
  })
  const dashboard = library.getHomeDashboard()
  assert.deepEqual(dashboard.recent_releases.map((entry) => entry.album), ['Recent'])
  assert.deepEqual(dashboard.rediscover_releases.map((entry) => entry.album), ['Unplayed'])
  assert.deepEqual(new Set(dashboard.newly_added_releases.map((entry) => entry.album)), new Set(['Recent', 'Unplayed']))
})

test('playcount migration adds fresh aggregate fields without backfilling recent history', async (t) => {
  await setupLegacyPlaycountLibrary(t)

  assert.equal(library.getListeningHistoryStatus().startedAt, null)

  const track = library.getTrackByPath('/legacy/track.flac')
  assert.equal(track?.play_count, 0)
  assert.equal(track?.last_played_at, null)

  const recent = library.getRecentlyPlayed(1)
  assert.equal(recent[0]?.path, '/legacy/track.flac')
  assert.equal(recent[0]?.play_count, 0)
  assert.equal(recent[0]?.last_played_at, null)
})

test('qualified play records recent history and updates track aggregates', async (t) => {
  await setupSeededLibrary(t)

  const trackPath = 'subsonic://1/split-a'
  const originalDateNow = Date.now
  let now = 1_800_000
  Date.now = () => now

  try {
    const initialTrack = library.getTrackByPath(trackPath)
    assert.equal(initialTrack?.play_count, 0)
    assert.equal(initialTrack?.last_played_at, null)

    await library.addRecentlyPlayed(trackPath)
    const firstPlayTrack = library.getTrackByPath(trackPath)
    assert.equal(firstPlayTrack?.play_count, 1)
    assert.equal(firstPlayTrack?.last_played_at, 1_800_000)

    now = 1_805_000
    await library.addRecentlyPlayed(trackPath)
    const secondPlayTrack = library.getTrackByPath(trackPath)
    assert.equal(secondPlayTrack?.play_count, 2)
    assert.equal(secondPlayTrack?.last_played_at, 1_805_000)

    const recent = library.getRecentlyPlayed(5)
    assert.equal(recent[0]?.path, trackPath)
    assert.equal(recent[0]?.play_count, 2)
    assert.equal(recent[0]?.last_played_at, 1_805_000)
    assert.equal(recent.filter((track) => track.path === trackPath).length, 2)
  } finally {
    Date.now = originalDateNow
  }
})

test('detailed listening checkpoints qualify once, stay idempotent, and reset without clearing play aggregates', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Short Track Source',
    base_url: 'https://short.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const trackPath = `subsonic://${source.id}/short`
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({
    path: trackPath,
    source_track_id: 'short',
    title: 'Five Seconds',
    artist: 'Short Artist',
    album: 'Short Album',
    duration: 5
  })])

  const initialStatus = library.getListeningHistoryStatus()
  assert.equal(initialStatus.startedAt, null)
  const playlist = await library.createPlaylist('Checkpoint Playlist')
  const first = await library.checkpointListeningSession({
    generation: initialStatus.generation,
    sessionKey: 'short-session',
    segmentKey: 'short-segment',
    trackPath,
    sourcePlaylistId: playlist.id,
    sessionStartedAt: 1_000_000,
    segmentStartedAt: 1_000_000,
    observedAt: 1_005_000,
    sessionListenedSeconds: 5,
    segmentListenedSeconds: 5,
    trackDurationSeconds: 5,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true,
    completedNaturally: true
  })
  assert.equal(first.accepted, true)
  assert.equal(first.qualifiedNow, true)
  assert.equal(first.status.startedAt, 1_000_000)

  const staleRetry = await library.checkpointListeningSession({
    generation: initialStatus.generation,
    sessionKey: 'short-session',
    segmentKey: 'short-segment',
    trackPath,
    sourcePlaylistId: null,
    sessionStartedAt: 1_000_000,
    segmentStartedAt: 1_000_000,
    observedAt: 1_003_000,
    sessionListenedSeconds: 3,
    segmentListenedSeconds: 3,
    trackDurationSeconds: 5,
    qualificationEligible: true
  })
  assert.equal(staleRetry.accepted, true)
  assert.equal(staleRetry.qualifiedNow, false)
  assert.equal(library.getTrackByPath(trackPath)?.play_count, 1)
  assert.equal(library.getRecentlyPlayed(10).filter((track) => track.path === trackPath).length, 1)
  assert.equal(library.getPlaylists().find((entry) => entry.id === playlist.id)?.last_played_at, 1_005_000)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_006_000
  })
  assert.equal(dashboard.summary.listenedSeconds, 5)
  assert.equal(dashboard.summary.qualifiedPlays, 1)
  assert.equal(dashboard.summary.tracksPlayed, 1)

  const clearedStatus = await library.clearDetailedListeningHistory()
  assert.notEqual(clearedStatus.generation, initialStatus.generation)
  assert.equal(clearedStatus.startedAt, null)
  const staleAfterReset = await library.checkpointListeningSession({
    generation: initialStatus.generation,
    sessionKey: 'short-session',
    segmentKey: 'short-segment',
    trackPath,
    sourcePlaylistId: null,
    sessionStartedAt: 1_000_000,
    segmentStartedAt: 1_000_000,
    observedAt: 1_010_000,
    sessionListenedSeconds: 10,
    segmentListenedSeconds: 10,
    trackDurationSeconds: 5,
    qualificationEligible: true
  })
  assert.equal(staleAfterReset.accepted, false)
  assert.equal(library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_011_000
  }).status.startedAt, null)
  assert.equal(library.getTrackByPath(trackPath)?.play_count, 1)
  assert.equal(library.getRecentlyPlayed(10).filter((track) => track.path === trackPath).length, 1)
})

test('short-track qualification requires natural completion and uses a bounded tolerance', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Qualification Boundary Source',
    base_url: 'https://qualification.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const trackPaths = {
    five: `subsonic://${source.id}/five-seconds`,
    one: `subsonic://${source.id}/one-second`,
    fifteen: `subsonic://${source.id}/fifteen-seconds`,
    unknown: `subsonic://${source.id}/unknown-duration`
  }
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: trackPaths.five,
      title: 'Five Seconds',
      artist: 'Boundary Artist',
      album: 'Boundary Album',
      duration: 5
    }),
    createRemoteTrack({
      path: trackPaths.one,
      title: 'One Second',
      artist: 'Boundary Artist',
      album: 'Boundary Album',
      duration: 1
    }),
    createRemoteTrack({
      path: trackPaths.fifteen,
      title: 'Fifteen Seconds',
      artist: 'Boundary Artist',
      album: 'Boundary Album',
      duration: 15
    }),
    createRemoteTrack({
      path: trackPaths.unknown,
      title: 'Unknown Duration',
      artist: 'Boundary Artist',
      album: 'Boundary Album',
      duration: 0
    })
  ])

  const status = library.getListeningHistoryStatus()
  let nextStartedAt = 2_000_000
  const checkpoint = async (options: {
    sessionKey: string
    trackPath: string
    durationSeconds: number
    listenedSeconds: number
    completedNaturally?: boolean
  }) => {
    const startedAt = nextStartedAt
    nextStartedAt += 30_000
    return library.checkpointListeningSession({
      generation: status.generation,
      sessionKey: options.sessionKey,
      segmentKey: `${options.sessionKey}-segment`,
      trackPath: options.trackPath,
      sourcePlaylistId: null,
      sessionStartedAt: startedAt,
      segmentStartedAt: startedAt,
      observedAt: startedAt + Math.round(options.listenedSeconds * 1000),
      sessionListenedSeconds: options.listenedSeconds,
      segmentListenedSeconds: options.listenedSeconds,
      trackDurationSeconds: options.durationSeconds,
      qualificationEligible: true,
      finalizeSegment: true,
      finalizeSession: true,
      completedNaturally: options.completedNaturally
    })
  }

  const belowFiveSecondMargin = await checkpoint({
    sessionKey: 'five-below-margin',
    trackPath: trackPaths.five,
    durationSeconds: 5,
    listenedSeconds: 4.499,
    completedNaturally: true
  })
  assert.equal(belowFiveSecondMargin.qualifiedNow, false)

  const atFiveSecondMargin = await checkpoint({
    sessionKey: 'five-at-margin',
    trackPath: trackPaths.five,
    durationSeconds: 5,
    listenedSeconds: 4.5,
    completedNaturally: true
  })
  assert.equal(atFiveSecondMargin.qualifiedNow, true)

  const manualFiveSecondCompletion = await checkpoint({
    sessionKey: 'five-manual',
    trackPath: trackPaths.five,
    durationSeconds: 5,
    listenedSeconds: 5
  })
  assert.equal(manualFiveSecondCompletion.qualifiedNow, false)

  const idempotentRetry = await library.checkpointListeningSession({
    generation: status.generation,
    sessionKey: 'five-at-margin',
    segmentKey: 'five-at-margin-segment',
    trackPath: trackPaths.five,
    sourcePlaylistId: null,
    sessionStartedAt: 2_030_000,
    segmentStartedAt: 2_030_000,
    observedAt: 2_035_000,
    sessionListenedSeconds: 5,
    segmentListenedSeconds: 5,
    trackDurationSeconds: 5,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true,
    completedNaturally: true
  })
  assert.equal(idempotentRetry.qualifiedNow, false)
  assert.equal(library.getTrackByPath(trackPaths.five)?.play_count, 1)

  const belowOneSecondMargin = await checkpoint({
    sessionKey: 'one-below-margin',
    trackPath: trackPaths.one,
    durationSeconds: 1,
    listenedSeconds: 0.899,
    completedNaturally: true
  })
  assert.equal(belowOneSecondMargin.qualifiedNow, false)

  const atOneSecondMargin = await checkpoint({
    sessionKey: 'one-at-margin',
    trackPath: trackPaths.one,
    durationSeconds: 1,
    listenedSeconds: 0.9,
    completedNaturally: true
  })
  assert.equal(atOneSecondMargin.qualifiedNow, true)

  const incompleteFifteenSeconds = await checkpoint({
    sessionKey: 'fifteen-incomplete',
    trackPath: trackPaths.fifteen,
    durationSeconds: 15,
    listenedSeconds: 14.999,
    completedNaturally: true
  })
  assert.equal(incompleteFifteenSeconds.qualifiedNow, false)

  const completeFifteenSeconds = await checkpoint({
    sessionKey: 'fifteen-complete',
    trackPath: trackPaths.fifteen,
    durationSeconds: 15,
    listenedSeconds: 15
  })
  assert.equal(completeFifteenSeconds.qualifiedNow, true)

  const incompleteUnknownDuration = await checkpoint({
    sessionKey: 'unknown-incomplete',
    trackPath: trackPaths.unknown,
    durationSeconds: 0,
    listenedSeconds: 14.999,
    completedNaturally: true
  })
  assert.equal(incompleteUnknownDuration.qualifiedNow, false)

  const completeUnknownDuration = await checkpoint({
    sessionKey: 'unknown-complete',
    trackPath: trackPaths.unknown,
    durationSeconds: 0,
    listenedSeconds: 15
  })
  assert.equal(completeUnknownDuration.qualifiedNow, true)
})

test('listening stats allocate overlapping segments to local buckets', async (t) => {
  await setupSeededLibrary(t)

  const status = library.getListeningHistoryStatus()
  const midnight = new Date(2026, 6, 10, 0, 0, 0, 0).getTime()
  const segmentStart = midnight - 60_000
  const segmentEnd = midnight + 60_000
  await library.checkpointListeningSession({
    generation: status.generation,
    sessionKey: 'midnight-session',
    segmentKey: 'midnight-segment',
    trackPath: 'subsonic://1/split-a',
    sourcePlaylistId: null,
    sessionStartedAt: segmentStart,
    segmentStartedAt: segmentStart,
    observedAt: segmentEnd,
    sessionListenedSeconds: 120,
    segmentListenedSeconds: 120,
    trackDurationSeconds: 180,
    qualificationEligible: false,
    finalizeSegment: true,
    finalizeSession: true
  })

  const dashboard = library.getListeningStatsDashboard({
    range: '30d',
    rankingMetric: 'time',
    artistBrowseMode: 'canonical',
    now: midnight + 120_000
  })
  const previousDay = dashboard.activity.find((bucket) => bucket.startAt === midnight - 86_400_000)
  const currentDay = dashboard.activity.find((bucket) => bucket.startAt === midnight)
  assert.ok(previousDay)
  assert.ok(currentDay)
  assert.equal(Math.round(previousDay.listenedSeconds), 60)
  assert.equal(Math.round(currentDay.listenedSeconds), 60)
  assert.equal(Math.round(dashboard.summary.listenedSeconds), 120)
  assert.equal(dashboard.summary.activeDays, 2)
  assert.equal(dashboard.summary.qualifiedPlays, 0)

  const sevenDays = library.getListeningStatsDashboard({
    range: '7d', rankingMetric: 'time', artistBrowseMode: 'canonical', now: midnight + 120_000
  })
  const oneYear = library.getListeningStatsDashboard({
    range: '1y', rankingMetric: 'time', artistBrowseMode: 'canonical', now: midnight + 120_000
  })
  const allTime = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: midnight + 120_000
  })
  assert.equal(sevenDays.granularity, 'day')
  assert.equal(sevenDays.activity.length, 7)
  assert.equal(oneYear.granularity, 'week')
  assert.equal(oneYear.activity.length, 53)
  assert.equal(allTime.granularity, 'month')
  assert.equal(allTime.activity.length, 1)
})

test('listening rankings switch between plays and time and retain snapshots for removed tracks', async (t) => {
  await setupSeededLibrary(t)

  const status = library.getListeningHistoryStatus()
  const base = new Date(2026, 6, 12, 12, 0, 0, 0).getTime()
  const checkpoint = async (
    sessionKey: string,
    trackPath: string,
    offsetSeconds: number,
    listenedSeconds: number
  ) => library.checkpointListeningSession({
    generation: status.generation,
    sessionKey,
    segmentKey: `${sessionKey}-segment`,
    trackPath,
    sourcePlaylistId: null,
    sessionStartedAt: base + offsetSeconds * 1000,
    segmentStartedAt: base + offsetSeconds * 1000,
    observedAt: base + (offsetSeconds + listenedSeconds) * 1000,
    sessionListenedSeconds: listenedSeconds,
    segmentListenedSeconds: listenedSeconds,
    trackDurationSeconds: 180,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true
  })

  await checkpoint('track-a-one', 'subsonic://1/split-a', 0, 20)
  await checkpoint('track-a-two', 'subsonic://1/split-a', 30, 20)
  await checkpoint('track-b-one', 'subsonic://1/split-b', 60, 100)

  const queryNow = base + 180_000
  const byPlays = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'plays', artistBrowseMode: 'canonical', now: queryNow
  })
  const byTime = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: queryNow
  })
  assert.equal(byPlays.topTracks[0]?.title, 'Split A')
  assert.equal(byPlays.topTracks[0]?.qualifiedPlays, 2)
  assert.equal(byTime.topTracks[0]?.title, 'Split B')
  assert.equal(Math.round(byTime.topTracks[0]?.listenedSeconds ?? 0), 100)

  await library.deleteSubsonicSource(1, true)
  const afterRemoval = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'plays', artistBrowseMode: 'canonical', now: queryNow
  })
  assert.equal(afterRemoval.topTracks[0]?.title, 'Split A')
  assert.equal(afterRemoval.topTracks[0]?.available, false)
  assert.equal(afterRemoval.topTracks[0]?.trackPath, null)
  assert.equal(afterRemoval.topArtists.some((artist) => artist.artist === 'Artist A'), true)
  assert.equal(afterRemoval.topAlbums.some((album) => album.album === 'Split Release'), true)
})

function updateStoredArtistCredits(
  userDataDir: string,
  trackPath: string,
  artistNames: readonly string[],
  albumArtistNames: readonly string[] | null = null
): void {
  const directDb = new TestSqliteDatabase(join(userDataDir, 'library.db'))
  try {
    directDb.prepare(`
      UPDATE tracks
      SET artist_names_json = ?, album_artist_names_json = ?
      WHERE path = ?
    `).run(
      JSON.stringify(artistNames),
      albumArtistNames ? JSON.stringify(albumArtistNames) : null,
      trackPath
    )
  } finally {
    directDb.close()
  }
}

test('listening stats follow strict and canonical artist grouping without inflating totals', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Stats Artist Source',
    base_url: 'https://stats-artists.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const trackPath = 'subsonic://stats-artists/collaboration'
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: trackPath,
      source_track_id: 'collaboration',
      title: 'Shared Song',
      artist: 'Primary Artist & Guest Artist',
      album: 'Shared Release',
      album_artist: 'Primary Artist feat. Guest Artist',
      duration: 180
    })
  ])
  updateStoredArtistCredits(
    userDataDir,
    trackPath,
    ['Primary Artist', 'Guest Artist'],
    ['Primary Artist', 'Guest Artist']
  )

  const status = library.getListeningHistoryStatus()
  const startedAt = 2_000_000
  await library.checkpointListeningSession({
    generation: status.generation,
    sessionKey: 'artist-grouping-session',
    segmentKey: 'artist-grouping-segment',
    trackPath,
    sourcePlaylistId: null,
    sessionStartedAt: startedAt,
    segmentStartedAt: startedAt,
    observedAt: startedAt + 30_000,
    sessionListenedSeconds: 30,
    segmentListenedSeconds: 30,
    trackDurationSeconds: 180,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true
  })

  const queryNow = startedAt + 60_000
  const strict = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'strict',
    now: queryNow
  })
  assert.deepEqual(strict.topArtists.map((artist) => artist.artist), ['Primary Artist feat. Guest Artist'])
  assert.equal(strict.topArtists[0]?.qualifiedPlays, 1)
  assert.equal(strict.topArtists[0]?.listenedSeconds, 30)

  const canonical = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: queryNow
  })
  const primaryArtist = canonical.topArtists.find((artist) => artist.artist === 'Primary Artist')
  const guestArtist = canonical.topArtists.find((artist) => artist.artist === 'Guest Artist')
  assert.ok(primaryArtist)
  assert.ok(guestArtist)
  assert.equal(primaryArtist.qualifiedPlays, 1)
  assert.equal(primaryArtist.listenedSeconds, 30)
  assert.equal(guestArtist.qualifiedPlays, 1)
  assert.equal(guestArtist.listenedSeconds, 30)
  assert.equal(canonical.summary.qualifiedPlays, 1)
  assert.equal(canonical.summary.listenedSeconds, 30)
  assert.equal(canonical.summary.tracksPlayed, 1)

  await library.deleteSubsonicSource(source.id, true)
  const afterRemoval = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: queryNow
  })
  assert.equal(afterRemoval.topTracks[0]?.title, 'Shared Song')
  assert.equal(afterRemoval.topTracks[0]?.available, false)
  assert.equal(afterRemoval.topArtists.length > 0, true)
  assert.equal(afterRemoval.topArtists.every((artist) => !artist.available), true)
})

function updateStoredGenreStorage(
  userDataDir: string,
  trackPath: string,
  genre: string | null,
  genreNames: readonly string[] | null
): void {
  const directDb = new TestSqliteDatabase(join(userDataDir, 'library.db'))
  try {
    directDb.prepare('UPDATE tracks SET genre = ?, genre_names_json = ? WHERE path = ?').run(
      genre,
      genreNames ? JSON.stringify(genreNames) : null,
      trackPath
    )
  } finally {
    directDb.close()
  }
}

test('metadata file writes rebuild core tags instead of layering changed fields', () => {
  const args = library.buildFfmpegMetadataRewriteArgs({
    title: 'One Song',
    artist: 'One Artist',
    album: 'One Album',
    albumArtist: 'Album Artist',
    genre: 'Electronic',
    year: 2026,
    trackNumber: 7,
    discNumber: 1
  })

  assert.deepEqual(args, [
    '-map_metadata', '-1',
    '-metadata', 'title=One Song',
    '-metadata', 'artist=One Artist',
    '-metadata', 'album=One Album',
    '-metadata', 'album_artist=Album Artist',
    '-metadata', 'genre=Electronic',
    '-metadata', 'date=2026',
    '-metadata', 'year=2026',
    '-metadata', 'track=7',
    '-metadata', 'disc=1'
  ])
})

test('metadata number edits preserve known track and disc totals', () => {
  const args = library.buildFfmpegMetadataRewriteArgs({
    title: 'Numbered Song',
    artist: 'Numbered Artist',
    album: 'Numbered Album',
    albumArtist: null,
    genre: null,
    year: null,
    trackNumber: 7,
    trackTotal: 12,
    discNumber: 1,
    discTotal: 2
  })

  assert.ok(args.includes('track=7/12'))
  assert.ok(args.includes('disc=1/2'))
})

test('library diagnostics opt-in metadata persists across database sessions', async (t) => {
  await setupEmptyLibrary(t)
  assert.equal(library.getAppMeta('library_diagnostics_enabled_v1'), null)

  await library.setAppMeta('library_diagnostics_enabled_v1', '1')
  library.closeDatabase()
  await library.initDatabase()

  assert.equal(library.getAppMeta('library_diagnostics_enabled_v1'), '1')
})

test('total track duration sums positive durations and returns zero for empty libraries', async (t) => {
  await setupEmptyLibrary(t)

  assert.equal(library.getTotalTrackDuration(), 0)

  const source = await library.createSubsonicSource({
    name: 'Duration Source',
    base_url: 'https://duration.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://duration/short',
      source_track_id: 'duration-short',
      title: 'Short Track',
      artist: 'Duration Artist',
      album: 'Duration Album',
      duration: 61.5
    }),
    createRemoteTrack({
      path: 'subsonic://duration/long',
      source_track_id: 'duration-long',
      title: 'Long Track',
      artist: 'Duration Artist',
      album: 'Duration Album',
      duration: 3661
    }),
    createRemoteTrack({
      path: 'subsonic://duration/unknown',
      source_track_id: 'duration-unknown',
      title: 'Unknown Duration',
      artist: 'Duration Artist',
      album: 'Duration Album',
      duration: 0
    })
  ])

  assert.equal(library.getTotalTrackDuration(), 3722.5)
})

test('library grouping queries preserve shared-cover compilation identities', async (t) => {
  await setupSeededLibrary(t)

  const splitAlbum = library.getAlbums().find((album) => album.album === 'Split Release')
  assert.ok(splitAlbum)
  assert.equal(splitAlbum.artist, 'Various Artists')
  assert.equal(splitAlbum.primary_artist, null)
  assert.equal(splitAlbum.track_count, 2)
  assert.equal(splitAlbum.identity_key, 'album:split release::ah:shared-cover')

  const byAlbum = library.getTracksByAlbum('Split Release', 'Various Artists', splitAlbum.identity_key)
  assert.deepEqual(byAlbum.map((track) => track.title), ['Split A', 'Split B'])
  assert.ok(byAlbum.every((track) => track.album_identity_key === splitAlbum.identity_key))

  const byArtist = library.getTracksByArtist('Artist A')
  assert.deepEqual(byArtist.map((track) => track.title), ['Split A'])
  assert.equal(byArtist[0].album_identity_key, splitAlbum.identity_key)
  assert.deepEqual(byArtist[0].artist_names, ['Artist A'])
  assert.deepEqual(byArtist[0].album_artist_names, [])

  const allTrack = library.getAllTracks().find((track) => track.path === 'subsonic://1/split-a')
  const pagedTrack = library.getTrackPage({ offset: 0, limit: 10 }).tracks.find(
    (track) => track.path === 'subsonic://1/split-a'
  )
  assert.deepEqual(allTrack?.artist_names, ['Artist A'])
  assert.deepEqual(pagedTrack?.artist_names, ['Artist A'])
})

test('derived identity rebuild reconciles live history and latest-sync keys atomically', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Identity Source',
    base_url: 'https://identity.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const firstPath = `subsonic://${source.id}/identity-a`
  const secondPath = `subsonic://${source.id}/identity-b`
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: firstPath,
      title: 'Identity A',
      artist: 'Artist A',
      album: 'Shared Release',
      artwork_hash: 'shared-cover'
    }),
    createRemoteTrack({
      path: secondPath,
      title: 'Identity B',
      artist: 'Artist B',
      album: 'Shared Release',
      artwork_hash: 'shared-cover'
    })
  ], { syncSessionKey: 'identity-sync' })

  const before = library.getTrackByPath(firstPath)
  assert.ok(before)
  const beforeIdentityKey = before.album_identity_key
  assert.ok(beforeIdentityKey)
  const historyStatus = library.getListeningHistoryStatus()
  await library.checkpointListeningSession({
    generation: historyStatus.generation,
    sessionKey: 'identity-live-session',
    segmentKey: 'identity-live-segment',
    trackPath: firstPath,
    sourcePlaylistId: null,
    sessionStartedAt: 1_000,
    segmentStartedAt: 1_000,
    observedAt: 31_000,
    sessionListenedSeconds: 30,
    segmentListenedSeconds: 30,
    trackDurationSeconds: 180,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true
  })
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album,
        album_identity_key, source_type, duration_seconds, started_at, listened_seconds
      ) VALUES ('orphan-generation', 'identity-orphan-session', NULL, '/missing.flac',
        'Missing', 'Missing Artist', 'Missing Album', 'orphan-key', 'local', 180, 1, 1)
    `).run()
  })
  await library.setLatestLibrarySyncSummary({
    sessionKey: 'identity-sync',
    completedAt: 50_000,
    newAlbumIdentityKeys: [beforeIdentityKey]
  })

  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({
    path: firstPath,
    title: 'Identity A',
    artist: 'Artist A',
    album: 'Different Release',
    artwork_hash: 'shared-cover'
  })], { syncSessionKey: 'identity-sync' })

  const afterFirst = library.getTrackByPath(firstPath)
  const afterSecond = library.getTrackByPath(secondPath)
  assert.ok(afterFirst)
  assert.ok(afterSecond)
  assert.notEqual(afterFirst.album_identity_key, beforeIdentityKey)
  const afterFirstIdentityKey = afterFirst.album_identity_key
  const afterSecondIdentityKey = afterSecond.album_identity_key
  assert.ok(afterFirstIdentityKey)
  assert.ok(afterSecondIdentityKey)
  const stored = withDirectLibraryDb(userDataDir, (directDb) => ({
    liveKey: (directDb.prepare(
      "SELECT album_identity_key FROM listening_sessions WHERE session_key = 'identity-live-session'"
    ).get() as { album_identity_key: string }).album_identity_key,
    orphanKey: (directDb.prepare(
      "SELECT album_identity_key FROM listening_sessions WHERE session_key = 'identity-orphan-session'"
    ).get() as { album_identity_key: string }).album_identity_key,
    cacheCount: (directDb.prepare('SELECT COUNT(*) AS count FROM track_album_identities').get() as { count: number }).count
  }))
  assert.equal(stored.liveKey, afterFirstIdentityKey)
  assert.equal(stored.orphanKey, 'orphan-key')
  assert.equal(stored.cacheCount, 2)
  assert.equal(library.getAppMeta('library_identity_algorithm_version'), '7')
  assert.deepEqual(
    library.getLatestLibrarySyncSummary()?.newAlbumIdentityKeys,
    [afterFirstIdentityKey, afterSecondIdentityKey].sort((a, b) => a.localeCompare(b))
  )
})

test('Resolve tester albums and version 6 history rebuild into complete version 7 releases', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Resolve Fixtures', base_url: 'https://resolve.example.test', username: 'tester',
    secret_encrypted: 'secret', enabled: 1, last_status: 'ok'
  })
  const fixturePath = (fixture: ResolveAlbumFixtureTrack) => `subsonic://${source.id}/${encodeURIComponent(fixture.id)}`
  await library.upsertSubsonicTracks(source.id, resolveAlbumFixtureTracks.map((fixture) => createRemoteTrack({
    ...fixture,
    path: fixturePath(fixture),
    artist_names: fixture.artist_names ? [...fixture.artist_names] : null,
    album_artist_names: fixture.album_artist_names ? [...fixture.album_artist_names] : null,
    artwork_hash: fixture.base_artwork_hash
  })), { syncSessionKey: 'resolve-sync' })

  const expectedKeys = ['album:carti leaks::aa:playboi carti', 'album:scarlet 2 claude::aa:doja cat']
  const assertCompleteReleases = () => {
    const albums = library.getAlbums()
    assert.deepEqual(albums.map((album) => [album.album, album.track_count, album.year]), [
      ['Carti Leaks', 18, 2019], ['Scarlet 2 CLAUDE', 24, 2024]
    ])
    assert.deepEqual(library.listAlbumIdentityKeys(), expectedKeys)
    assert.equal(library.getTrackCount(), 42)
    for (const album of albums) {
      const expected = resolveAlbumFixtureTracks.filter((fixture) => fixture.album === album.album)
        .sort((a, b) => (a.disc_number ?? 0) - (b.disc_number ?? 0) || (a.track_number ?? 0) - (b.track_number ?? 0))
      const detail = library.getTracksByAlbum(album.album, album.artist, album.identity_key)
      assert.deepEqual(detail.map((item) => item.path), expected.map(fixturePath))
      assert.ok(detail.every((item) => item.album_identity_key === album.identity_key))
      const artist = library.getArtists().find((item) => item.artist === album.artist)
      assert.equal(artist?.album_count, 1)
    }
    const all = library.getAllTracks()
    const paged = library.getTrackPage({ offset: 0, limit: 50 }).tracks
    assert.equal(all.length, 42)
    assert.equal(paged.length, 42)
    const keysByPath = new Map(all.map((item) => [item.path, item.album_identity_key]))
    assert.ok(paged.every((item) => item.album_identity_key === keysByPath.get(item.path)))
  }
  assertCompleteReleases()

  const generation = library.getListeningHistoryStatus().generation
  const played = [resolveAlbumFixtureTracks[9], resolveAlbumFixtureTracks[41]]
  for (const [index, fixture] of played.entries()) {
    await library.checkpointListeningSession({
      generation, sessionKey: `resolve-session-${index}`, segmentKey: `resolve-segment-${index}`,
      trackPath: fixturePath(fixture), sourcePlaylistId: null, sessionStartedAt: 1_000,
      segmentStartedAt: 1_000, observedAt: 101_000, sessionListenedSeconds: 100,
      segmentListenedSeconds: 100, trackDurationSeconds: 180, qualificationEligible: true,
      finalizeSegment: true, finalizeSession: true
    })
  }
  const metadataSnapshot = () => withDirectLibraryDb(userDataDir, (directDb) => directDb.prepare(`
    SELECT path, title, album, artist, album_artist, artist_names_json, album_artist_names_json,
           track_number, track_total, disc_number, disc_total, year, artwork_hash, play_count
    FROM tracks ORDER BY path
  `).all())
  const before = metadataSnapshot()
  library.closeDatabase()

  // Recreate the five persisted identities produced by v6, independently of
  // the new resolver, then exercise the real database startup repair.
  const legacyIdentity = (fixture: ResolveAlbumFixtureTrack): string => {
    if (fixture.album === 'Scarlet 2 CLAUDE') {
      return `album:scarlet 2 claude::aa:doja cat:rp:y2024:d2:t${fixture.track_total}`
    }
    const year = fixture.year === 2013 ? '2013' : (fixture.year ?? 0) >= 2018 ? '2018-2019' : '2015-2016'
    return `album:carti leaks::aa:playboi carti:rp:y${year}:du:t18`
  }
  const oldKeys = Array.from(new Set(resolveAlbumFixtureTracks.map(legacyIdentity))).sort()
  assert.equal(oldKeys.length, 5)
  withDirectLibraryDb(userDataDir, (directDb) => {
    for (const fixture of resolveAlbumFixtureTracks) {
      directDb.prepare('UPDATE track_album_identities SET album_identity_key = ? WHERE track_path = ?')
        .run(legacyIdentity(fixture), fixturePath(fixture))
      directDb.prepare('UPDATE listening_sessions SET album_identity_key = ? WHERE track_path = ?')
        .run(legacyIdentity(fixture), fixturePath(fixture))
    }
    directDb.prepare("UPDATE app_meta SET value = '6' WHERE key = 'library_identity_algorithm_version'").run()
    directDb.prepare('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'library_latest_sync_summary_v1',
      JSON.stringify({ sessionKey: 'resolve-sync', completedAt: 50_000, newAlbumIdentityKeys: oldKeys }), 50_000
    )
    directDb.prepare(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album,
        album_identity_key, source_type, duration_seconds, started_at, listened_seconds
      ) VALUES ('orphan-generation', 'resolve-orphan', NULL, '/missing.flac',
        'Missing', 'Missing Artist', 'Missing Album', 'orphan-key', 'local', 180, 1, 1)
    `).run()
    assert.deepEqual(directDb.prepare('SELECT COUNT(DISTINCT album_identity_key) AS count FROM track_album_identities').get(), { count: 5 })
  })

  await library.initDatabase()
  assertCompleteReleases()
  assert.equal(library.getAppMeta('library_identity_algorithm_version'), '7')
  assert.deepEqual(metadataSnapshot(), before)
  assert.deepEqual(library.getLatestLibrarySyncSummary(), {
    sessionKey: 'resolve-sync', completedAt: 50_000, newAlbumIdentityKeys: expectedKeys
  })
  assert.ok(library.getAlbums().every((album) => album.is_new))
  const stored = withDirectLibraryDb(userDataDir, (directDb) => ({
    identities: directDb.prepare('SELECT COUNT(*) AS tracks, COUNT(DISTINCT album_identity_key) AS albums FROM track_album_identities').get(),
    history: directDb.prepare("SELECT session_key, album_identity_key, listened_seconds FROM listening_sessions WHERE session_key LIKE 'resolve-%' ORDER BY session_key").all()
  }))
  assert.deepEqual(stored.identities, { tracks: 42, albums: 2 })
  assert.deepEqual(stored.history, [
    { session_key: 'resolve-orphan', album_identity_key: 'orphan-key', listened_seconds: 1 },
    { session_key: 'resolve-session-0', album_identity_key: expectedKeys[0], listened_seconds: 100 },
    { session_key: 'resolve-session-1', album_identity_key: expectedKeys[1], listened_seconds: 100 }
  ])
})

test('library artist queries preserve primary-artist album grouping', async (t) => {
  await setupSeededLibrary(t)

  const teenAlbum = library.getAlbums().find((album) => album.album === 'Teen Week')
  assert.ok(teenAlbum)
  assert.equal(teenAlbum.artist, 'Jane Remover')
  assert.equal(teenAlbum.primary_artist, 'Jane Remover')
  assert.equal(teenAlbum.track_count, 2)
  assert.equal(teenAlbum.identity_key, 'album:teen week::ta:jane remover')

  const janeTracks = library.getTracksByArtist('Jane Remover')
  assert.deepEqual(janeTracks.map((track) => track.title), ['Teen Intro', 'Teen Feature'])
  assert.ok(janeTracks.every((track) => track.album_identity_key === teenAlbum.identity_key))
})

test('library artist records distinguish primary and collaborator-only canonical artists', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Test Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://1/collab-1',
      source_track_id: 'collab-1',
      title: 'Shared Song',
      artist: 'Primary Artist & Guest Artist',
      artist_names: ['Primary Artist', 'Guest Artist'],
      album: 'Collab Release',
      track_number: 1
    }),
    createRemoteTrack({
      path: 'subsonic://1/collab-2',
      source_track_id: 'collab-2',
      title: 'Follow Up',
      artist: 'Primary Artist',
      album: 'Collab Release',
      track_number: 2
    }),
    createRemoteTrack({
      path: 'subsonic://1/single',
      source_track_id: 'single',
      title: 'Loose Single',
      artist: 'Primary Artist',
      album: 'Loose Single'
    })
  ])
  const canonicalArtists = library.getArtists('canonical')
  const primaryArtist = canonicalArtists.find((artist) => artist.artist === 'Primary Artist')
  const guestArtist = canonicalArtists.find((artist) => artist.artist === 'Guest Artist')

  assert.ok(primaryArtist)
  assert.equal(primaryArtist.track_count, 3)
  assert.equal(primaryArtist.primary_track_count, 3)
  assert.equal(primaryArtist.album_count, 1)
  assert.ok(guestArtist)
  assert.equal(guestArtist.track_count, 1)
  assert.equal(guestArtist.primary_track_count, 0)
  assert.equal(guestArtist.album_count, 1)

  const strictArtists = library.getArtists('strict')
  const strictArtist = strictArtists.find((artist) => artist.artist === 'Primary Artist & Guest Artist')
  assert.ok(strictArtist)
  assert.equal(strictArtist.track_count, 1)
  assert.equal(strictArtist.primary_track_count, strictArtist.track_count)
  assert.equal(strictArtist.album_count, 1)

  const strictPrimaryArtist = strictArtists.find((artist) => artist.artist === 'Primary Artist')
  assert.ok(strictPrimaryArtist)
  assert.equal(strictPrimaryArtist.track_count, 2)
  assert.equal(strictPrimaryArtist.primary_track_count, strictPrimaryArtist.track_count)
  assert.equal(strictPrimaryArtist.album_count, 1)
})

test('library genre queries normalize multi-genre tags and fall back to scalar genre', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Genre Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://1/genre-multi',
      source_track_id: 'genre-multi',
      title: 'Multi Genre',
      artist: 'Genre Artist',
      album: 'Album One',
      artwork_hash: 'cover-one',
      track_number: 1,
      year: 2024,
      genres: ['Electronic; Ambient', 'Jazz, Funk/ Fusion', 'Electronic']
    }),
    createRemoteTrack({
      path: 'subsonic://1/genre-electronic',
      source_track_id: 'genre-electronic',
      title: 'Electronic Two',
      artist: 'Genre Artist',
      album: 'Album Two',
      artwork_hash: 'cover-two',
      track_number: 1,
      year: 2025,
      genres: ['Electronic']
    }),
    createRemoteTrack({
      path: 'subsonic://1/genre-scalar',
      source_track_id: 'genre-scalar',
      title: 'Scalar Fallback',
      artist: 'Fallback Artist',
      album: 'Fallback Album',
      artwork_hash: 'cover-fallback',
      genre: 'Trip Hop; Downtempo'
    })
  ])
  updateStoredGenreStorage(userDataDir, 'subsonic://1/genre-scalar', 'Trip Hop; Downtempo', null)

  const genres = library.getGenres()
  const byGenre = new Map(genres.map((genre) => [genre.genre, genre]))

  assert.equal(byGenre.get('Electronic')?.track_count, 2)
  assert.equal(byGenre.get('Electronic')?.album_count, 2)
  assert.equal(byGenre.get('Electronic')?.artwork_hash, 'cover-two')
  assert.equal(byGenre.get('Ambient')?.track_count, 1)
  assert.equal(byGenre.get('Jazz, Funk/ Fusion')?.track_count, 1)
  assert.equal(byGenre.get('Trip Hop')?.track_count, 1)
  assert.equal(byGenre.get('Downtempo')?.track_count, 1)
  assert.equal(byGenre.has('Jazz'), false)
  assert.equal(byGenre.has('Funk'), false)
  assert.equal(byGenre.has('Fusion'), false)

  const multiGenreTrack = library.getTrackByPath('subsonic://1/genre-multi')
  assert.ok(multiGenreTrack)
  assert.equal(multiGenreTrack.genre, 'Electronic; Ambient; Jazz, Funk/ Fusion')
  assert.deepEqual(multiGenreTrack.genres, ['Electronic', 'Ambient', 'Jazz, Funk/ Fusion'])

  const electronicTracks = library.getTracksByGenre('electronic')
  assert.deepEqual(electronicTracks.map((track) => track.title), ['Multi Genre', 'Electronic Two'])
  assert.ok(electronicTracks.every((track) => track.genres.includes('Electronic')))

  const fallbackTracks = library.getTracksByGenre('downtempo')
  assert.deepEqual(fallbackTracks.map((track) => track.title), ['Scalar Fallback'])
  assert.equal(fallbackTracks[0].genre, 'Trip Hop; Downtempo')
  assert.deepEqual(fallbackTracks[0].genres, ['Trip Hop', 'Downtempo'])

  assert.deepEqual(library.getTracksByGenre('Jazz').map((track) => track.title), [])
  assert.deepEqual(library.getTracksByGenre('Jazz, Funk/ Fusion').map((track) => track.title), ['Multi Genre'])
})

test('library year queries return complete eligible album groups', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Year Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://1/mixed-old',
      title: 'Mixed Old',
      artist: 'Year Artist',
      album: 'Mixed Year Album',
      album_artist: 'Year Artist',
      track_number: 1,
      year: 2024
    }),
    createRemoteTrack({
      path: 'subsonic://1/mixed-new',
      title: 'Mixed New',
      artist: 'Year Artist',
      album: 'Mixed Year Album',
      album_artist: 'Year Artist',
      track_number: 2,
      year: 2025
    }),
    createRemoteTrack({
      path: 'subsonic://1/prior-one',
      title: 'Prior One',
      artist: 'Prior Artist',
      album: 'Prior Album',
      album_artist: 'Prior Artist',
      track_number: 1,
      year: 2024
    }),
    createRemoteTrack({
      path: 'subsonic://1/prior-two',
      title: 'Prior Two',
      artist: 'Prior Artist',
      album: 'Prior Album',
      album_artist: 'Prior Artist',
      track_number: 2,
      year: 2024
    }),
    createRemoteTrack({
      path: 'subsonic://1/undated-one',
      title: 'Undated One',
      artist: 'Undated Artist',
      album: 'Undated Album',
      album_artist: 'Undated Artist',
      track_number: 1
    }),
    createRemoteTrack({
      path: 'subsonic://1/undated-two',
      title: 'Undated Two',
      artist: 'Undated Artist',
      album: 'Undated Album',
      album_artist: 'Undated Artist',
      track_number: 2
    }),
    createRemoteTrack({
      path: 'subsonic://1/single',
      title: 'One Track Release',
      artist: 'Singles Artist',
      album: 'One Track Release',
      album_artist: 'Singles Artist',
      track_number: 1,
      year: 2025
    }),
    createRemoteTrack({
      path: 'subsonic://1/unknown-album-one',
      title: 'Unknown Album One',
      artist: 'Unknown Artist',
      album: 'Unknown Album',
      album_artist: 'Unknown Artist',
      track_number: 1,
      year: 2025
    }),
    createRemoteTrack({
      path: 'subsonic://1/unknown-album-two',
      title: 'Unknown Album Two',
      artist: 'Unknown Artist',
      album: 'Unknown Album',
      album_artist: 'Unknown Artist',
      track_number: 2,
      year: 2025
    })
  ])

  const tracks2025 = library.getTracksByYear(2025)
  assert.deepEqual(tracks2025.map((track) => track.title), [
    'Mixed Old',
    'Mixed New',
    'One Track Release'
  ])

  const mixedAlbum = library.getAlbums({ includeSingles: true })
    .find((album) => album.album === 'Mixed Year Album')
  assert.ok(mixedAlbum)
  assert.equal(mixedAlbum.year, 2025)
  assert.ok(
    tracks2025
      .filter((track) => track.album === 'Mixed Year Album')
      .every((track) => track.album_identity_key === mixedAlbum.identity_key)
  )

  assert.deepEqual(library.getTracksByYear(2024).map((track) => track.title), [
    'Prior One',
    'Prior Two'
  ])
  assert.deepEqual(library.getTracksByYear(null).map((track) => track.title), [
    'Undated One',
    'Undated Two'
  ])
  assert.deepEqual(library.getTracksByYear(Number.NaN), [])
})

test('library search returns public track shape with album identities', async (t) => {
  await setupSeededLibrary(t)

  const results = library.searchTracks('Split')
  assert.deepEqual(results.map((track) => track.title), ['Split A', 'Split B'])
  assert.ok(results.every((track) => track.album_identity_key === 'album:split release::ah:shared-cover'))
  assert.ok(results.every((track) => Array.isArray(track.artist_names)))
  assert.ok(results.every((track) => Array.isArray(track.album_artist_names)))
  assert.ok(results.every((track) => track.is_new === false))
})

test('library track pages preserve ordering and album identities across page boundaries', async (t) => {
  await setupSeededLibrary(t)

  const allTracks = library.getAllTracks()
  const firstPage = library.getTrackPage({ offset: 0, limit: 1 })
  const secondPage = library.getTrackPage({ offset: 1, limit: 2 })

  assert.equal(firstPage.total, allTracks.length)
  assert.equal(firstPage.limit, 1)
  assert.equal(firstPage.offset, 0)
  assert.equal(firstPage.nextOffset, 1)
  assert.equal(firstPage.hasMore, true)
  assert.deepEqual(firstPage.tracks.map((track) => track.path), allTracks.slice(0, 1).map((track) => track.path))
  assert.deepEqual(secondPage.tracks.map((track) => track.path), allTracks.slice(1, 3).map((track) => track.path))

  const splitAlbum = library.getAlbums().find((album) => album.album === 'Split Release')
  assert.ok(splitAlbum)
  assert.equal(firstPage.tracks[0].album_identity_key, splitAlbum.identity_key)
  assert.equal(secondPage.tracks[0].album_identity_key, splitAlbum.identity_key)
})

test('getTracksByPaths preserves request order, duplicates, and public metadata shape', async (t) => {
  await setupSeededLibrary(t)

  const tracks = library.getTracksByPaths([
    'subsonic://1/teen-2',
    'missing://track',
    'subsonic://1/split-a',
    'subsonic://1/teen-2'
  ])

  assert.deepEqual(tracks.map((track) => track.path), [
    'subsonic://1/teen-2',
    'subsonic://1/split-a',
    'subsonic://1/teen-2'
  ])
  assert.deepEqual(tracks.map((track) => track.title), [
    'Teen Feature',
    'Split A',
    'Teen Feature'
  ])

  const splitTrack = tracks[1]
  assert.equal(splitTrack.artist, 'Artist A')
  assert.deepEqual(splitTrack.artist_names, ['Artist A'])
  assert.equal(splitTrack.codec, 'flac')
  assert.equal(splitTrack.channels, 2)
  assert.equal(splitTrack.source_type, 'subsonic')
  assert.ok(splitTrack.album_identity_key)
  assert.equal(splitTrack.is_new, false)
})

test('subsonic metadata upsert can preserve existing artwork until lazy cover refresh', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Artwork Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const trackPath = `subsonic://${source.id}/track/artwork-track`

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: trackPath,
      source_track_id: 'artwork-track',
      title: 'Artwork Track',
      artist: 'Artwork Artist',
      album: 'Artwork Album',
      artwork_hash: 'cached-cover.jpg'
    })
  ])
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: trackPath,
      source_track_id: 'artwork-track',
      title: 'Artwork Track',
      artist: 'Artwork Artist',
      album: 'Artwork Album',
      artwork_hash: null
    })
  ], {
    preserveExistingArtwork: true
  })

  assert.equal(library.getTrackByPath(trackPath)?.artwork_hash, 'cached-cover.jpg')
})

test('subsonic sync helpers import starred tracks and server playlists', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Remote Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const firstPath = `subsonic://${source.id}/track/remote-a`
  const secondPath = `subsonic://${source.id}/track/remote-b`

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: firstPath,
      source_track_id: 'remote-a',
      title: 'Remote A',
      artist: 'Remote Artist',
      album: 'Remote Album'
    }),
    createRemoteTrack({
      path: secondPath,
      source_track_id: 'remote-b',
      title: 'Remote B',
      artist: 'Remote Artist',
      album: 'Remote Album'
    })
  ])

  const favoritesInserted = await library.syncSubsonicFavoriteTrackIds(source.id, ['remote-b', 'missing'], { persist: false })
  assert.equal(favoritesInserted, 1)
  assert.deepEqual(library.getFavoritePaths(), [secondPath])

  await library.setRemotePlaylistsEnabled({ provider: 'subsonic', sourceId: source.id }, true)
  const createdSummary = await library.syncSubsonicRemotePlaylists(source.id, [
    {
      source_playlist_id: 'playlist-1',
      name: 'Server Mix',
      tracks: [
        { path: firstPath, title: 'Remote A', artist: 'Remote Artist', album: 'Remote Album' },
        { path: secondPath, title: 'Remote B', artist: 'Remote Artist', album: 'Remote Album' },
        { path: firstPath, title: 'Remote A', artist: 'Remote Artist', album: 'Remote Album' }
      ]
    }
  ], { persist: false })
  assert.deepEqual(createdSummary, { created: 1, updated: 0, removed: 0 })

  const playlist = library.getPlaylists().find((entry) => entry.name === 'Server Mix')
  assert.ok(playlist)
  assert.equal(playlist.track_count, 3)
  assert.equal(library.getCompanionApiPlaylistTarget(playlist.id)?.remote_source_id, source.id)
  assert.equal(library.isCompanionApiPlaylistWritable(playlist.id), false)
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [firstPath, secondPath, firstPath])

  const updatedSummary = await library.syncSubsonicRemotePlaylists(source.id, [
    {
      source_playlist_id: 'playlist-1',
      name: 'Server Mix Renamed',
      tracks: [
        { path: secondPath, title: 'Remote B', artist: 'Remote Artist', album: 'Remote Album' },
        { path: secondPath, title: 'Remote B', artist: 'Remote Artist', album: 'Remote Album' }
      ]
    }
  ], { persist: false })
  assert.deepEqual(updatedSummary, { created: 0, updated: 1, removed: 0 })

  const updatedPlaylist = library.getPlaylists().find((entry) => entry.id === playlist.id)
  assert.ok(updatedPlaylist)
  assert.equal(updatedPlaylist.name, 'Server Mix Renamed')
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [secondPath, secondPath])

  const removedSummary = await library.syncSubsonicRemotePlaylists(source.id, [], { persist: false })
  assert.deepEqual(removedSummary, { created: 0, updated: 0, removed: 1 })
  assert.equal(library.getPlaylists().some((entry) => entry.id === playlist.id), false)
})

test('desktop-mobile playlist replacement preserves repeated synced occurrences', async (t) => {
  await setupSeededLibrary(t)
  const track = library.getAllTracks()[0]
  assert.ok(track)

  const result = library.replaceSyncedPlaylist({
    syncUid: 'duplicate-sync-playlist',
    name: 'Synced Repeats',
    kind: 'normal',
    dynamicRules: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    entries: [0, 1].map((position) => ({
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationSeconds: track.duration,
      position,
      addedAt: 1_000 + position,
      sourcePath: track.path
    }))
  }, library.createTrackMetadataMatcher())

  assert.deepEqual(result, { status: 'created', entriesMatched: 2, entriesFallback: 0 })
  const synced = library.getSyncPlaylistsState().playlists.find((playlist) => playlist.syncUid === 'duplicate-sync-playlist')
  assert.ok(synced)
  assert.deepEqual(synced.entries?.map((entry) => entry.sourcePath), [track.path, track.path])
  assert.deepEqual(synced.entries?.map((entry) => entry.position), [0, 1])
})

test('companion API writes accept only locally owned normal playlists', async (t) => {
  await setupSeededLibrary(t)
  const trackPaths = library.getAllTracks().slice(0, 2).map((track) => track.path)
  assert.equal(trackPaths.length, 2)

  const normal = await library.createPlaylist('Companion Normal')
  await library.addToPlaylist(normal.id, trackPaths)
  assert.equal(library.isCompanionApiPlaylistWritable(normal.id), true)
  assert.equal(await library.moveCompanionApiPlaylistTrack(normal.id, trackPaths[1], 0), true)
  assert.deepEqual(library.getPlaylistTracks(normal.id).map((track) => track.path), [trackPaths[1], trackPaths[0]])

  const dynamic = await library.createDynamicPlaylist(
    'Companion Dynamic',
    createDefaultDynamicPlaylistRules()
  )
  assert.equal(library.getCompanionApiPlaylistTarget(dynamic.id)?.kind, 'dynamic')
  assert.equal(library.isCompanionApiPlaylistWritable(dynamic.id), false)
  assert.equal(await library.moveCompanionApiPlaylistTrack(dynamic.id, trackPaths[0], 0), false)
})

test('local scans and subfolder counts ignore AppleDouble audio sidecars', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'appledouble-scan')
  const albumDir = join(musicDir, 'Album')
  const trackPath = join(albumDir, 'track.wav')
  const hiddenTrackPath = join(albumDir, '.hidden.wav')
  await mkdir(albumDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'Track', 'AppleDouble Artist')
  await writeTaggedWavFixture(hiddenTrackPath, 'Hidden Track', 'AppleDouble Artist')
  await writeFile(join(albumDir, '._track.flac'), 'AppleDouble metadata')
  await writeFile(join(albumDir, '._track.m4a'), 'AppleDouble metadata')
  await writeFile(join(albumDir, '._track.mp3'), 'AppleDouble metadata')

  const folder = await library.addLibraryFolder(musicDir)
  assert.ok(folder)

  const scan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(scan.added, 2)
  assert.equal(scan.updated, 0)
  assert.equal(scan.errors, 0)
  assert.equal(scan.diagnostics.discoveredFileCount, 2)
  assert.equal(scan.diagnostics.metadataParsedFileCount, 2)
  assert.deepEqual(getStoredTrackPaths(dir).sort(), [trackPath, hiddenTrackPath].sort())

  const subdirectories = await library.listFolderSubdirectories(musicDir)
  assert.equal(subdirectories.length, 1)
  assert.equal(subdirectories[0]?.relativePath, 'Album')
  assert.equal(subdirectories[0]?.audioFileCount, 2)
})

test('cleanup removes previously indexed AppleDouble tracks without deleting their files', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(userDataDir, 'appledouble-cleanup')
  const trackPath = join(musicDir, 'track.wav')
  const sidecarPath = join(musicDir, '._track.mp3')
  await mkdir(musicDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'Track', 'Cleanup Artist')
  await writeFile(sidecarPath, 'AppleDouble metadata')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)

  const playlist = await library.createPlaylist('Legacy AppleDouble Entry')
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(`
      INSERT INTO tracks (path, title, artist, album, duration, format, added_at, modified_at)
      VALUES (?, 'Legacy Sidecar', 'Unknown Artist', 'Unknown Album', 0, 'mp3', 1, 1)
    `).run(sidecarPath)
    directDb.prepare(`
      INSERT INTO playlist_tracks (playlist_id, track_path, position, added_at)
      VALUES (?, ?, 0, 1)
    `).run(playlist.id, sidecarPath)
  })

  const diagnostics: library.LibraryCleanupDiagnostics[] = []
  const removed = await library.cleanupMissingTracks({
    onCleanupDiagnostics: (value) => {
      diagnostics.push(value)
    }
  })

  assert.equal(removed, 1)
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]?.appleDoubleTrackDeleteCount, 1)
  assert.equal(diagnostics[0]?.filesystemMissingCount, 0)
  assert.equal(diagnostics[0]?.missingTrackDeleteCount, 0)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
  assert.equal((await stat(sidecarPath)).isFile(), true)

  const playlistEntries = library.getPlaylistTrackEntries(playlist.id)
  assert.equal(playlistEntries.length, 1)
  assert.equal(playlistEntries[0]?.track_path, sidecarPath)
  assert.equal(playlistEntries[0]?.title, 'Legacy Sidecar')
  assert.equal(playlistEntries[0]?.missing, true)
})

test('force scan rewrites unchanged local metadata that incremental scan skips', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const trackPath = join(musicDir, 'track.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Initial Title', 'Initial Artist')

  // Use a timestamp representable by utimes on every supported filesystem.
  const stamp = new Date('2020-01-01T00:00:00Z')
  await utimes(trackPath, stamp, stamp)
  const initialScan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(initialScan.added, 1)
  assert.equal(initialScan.updated, 0)
  assert.equal(initialScan.errors, 0)
  assert.equal(initialScan.diagnostics.metadataParsedFileCount, 1)
  assert.equal(initialScan.diagnostics.reparseReasonCounts.new_file, 1)
  assert.equal(library.getTrackByPath(trackPath)?.title, 'Initial Title')

  const originalStat = await stat(trackPath)
  await writeTaggedWavFixture(trackPath, 'Updated Title', 'Updated Artist')
  await utimes(trackPath, originalStat.atime, originalStat.mtime)

  const incrementalScan = await library.scanFolder(musicDir, undefined, { mode: 'incremental', diagnostics: true })
  assert.equal(incrementalScan.added, 0)
  assert.equal(incrementalScan.updated, 0)
  assert.equal(incrementalScan.errors, 0)
  assert.equal(incrementalScan.diagnostics.metadataParsedFileCount, 0)
  assert.equal(incrementalScan.diagnostics.skippedKnownFileCount, 1)
  assert.equal(library.getTrackByPath(trackPath)?.title, 'Initial Title')

  const forceScan = await library.scanFolder(musicDir, undefined, { mode: 'force', diagnostics: true })
  assert.equal(forceScan.added, 0)
  assert.equal(forceScan.updated, 1)
  assert.equal(forceScan.errors, 0)
  assert.equal(forceScan.diagnostics.metadataParsedFileCount, 1)
  assert.equal(forceScan.diagnostics.reparseReasonCounts.force_mode, 1)
  assert.equal(library.getTrackByPath(trackPath)?.title, 'Updated Title')
  assert.equal(library.getTrackByPath(trackPath)?.artist, 'Updated Artist')
})

test('scanner v2 seeds legacy observations without parsing, detects older timestamps and size-only changes, and retries failures', async t => {
  const dir = await setupEmptyLibrary(t)
  const music = join(dir, 'music')
  const path = join(music, 'test.wav')
  await mkdir(music)
  await writeTaggedWavFixture(path, 'First title', 'Artist')
  const initial = new Date('2020-01-01')
  await utimes(path, initial, initial)
  await library.scanFolder(music)
  withDirectLibraryDb(dir, db => {
    db.prepare('UPDATE tracks SET scanned_mtime_ms=NULL, scanned_size=NULL WHERE path=?').run(path)
  })
  const scan = () => library.scanFolder(music, undefined, { diagnostics: true })
  const upgrade = await scan()
  assert.equal(upgrade.diagnostics.tagReadCount, 0)
  assert.equal(upgrade.diagnostics.trackWriteCount, 1)
  assert.equal((await scan()).diagnostics.trackWriteCount, 0)

  const older = new Date('2015-01-01')
  await writeTaggedWavFixture(path, 'Other title', 'Artist')
  await utimes(path, older, older)
  assert.equal((await scan()).updated, 1)
  assert.equal(library.getTrackByPath(path)?.title, 'Other title')
  await writeTaggedWavFixture(path, 'A much longer title', 'Artist')
  await utimes(path, older, older)
  assert.equal((await scan()).updated, 1)
  // The indexed file goes away between stat and opening the tags, then returns
  // with the identical size and timestamp. Its previously good metadata must survive.
  const fs = require('node:fs/promises')
  const originalStat = fs.stat
  fs.stat = async (target: string, ...args: unknown[]) => {
    const result = await originalStat(target, ...args)
    if (target === path) await rename(path, path + '.away')
    return result
  }
  syncBuiltinESMExports()
  try {
    assert.equal((await library.scanFolder(music, undefined, { mode: 'force' })).errors, 1)
    assert.equal(library.getTrackByPath(path)?.title, 'A much longer title')
  } finally {
    fs.stat = originalStat
    syncBuiltinESMExports()
    await rename(path + '.away', path)
  }
  assert.equal((await scan()).updated, 1)
  assert.equal((await scan()).diagnostics.tagReadCount, 0)
})

test('scan cleanup verifies only missing candidates, preserves inaccessible and unscanned trees, and indexes once across roots', async t => {
  const dir = await setupEmptyLibrary(t)
  const roots = ['present', 'offline', 'unscanned'].map(name => join(dir, name))
  const blocked = join(roots[0], 'blocked')
  const kept = join(roots[0], 'keep.wav')
  const gone = join(roots[0], 'gone.wav')
  const protectedTracks = [join(blocked, 'track.wav'), join(roots[1], 'track.wav'), join(roots[2], 'track.wav')]
  for (const root of [...roots, blocked]) await mkdir(root)
  for (const path of [kept, gone, ...protectedTracks]) await writeTaggedWavFixture(path, path, 'Artist')
  for (const root of roots) {
    await library.addLibraryFolder(root)
    await library.scanFolder(root)
  }
  await rm(gone)
  await rm(protectedTracks[2])
  await rename(roots[1], roots[1] + '-unmounted')
  // Simulate permission failure even when the tests run as root.
  const fs = require('node:fs/promises')
  const realReaddir = fs.readdir
  fs.readdir = (path: string, ...args: unknown[]) => path === blocked
    ? Promise.reject(Object.assign(new Error('Access denied'), { code: 'EACCES' }))
    : realReaddir(path, ...args)
  syncBuiltinESMExports()
  try {
    const session = library.createLocalScanSession(roots.slice(0, 2))
    const opts = { session, diagnostics: true }
    const first = await library.scanFolder(roots[0], undefined, opts)
    assert.equal(first.diagnostics.fileStatCount, 1)
    assert.ok(first.skippedDirs.includes(blocked))
    const second = await library.scanFolder(roots[1], undefined, opts)
    assert.equal(second.diagnostics.existingRowsVisited, 0)
    assert.ok(second.skippedDirs.includes(roots[1]))
    const cleanup: library.LibraryCleanupDiagnostics[] = []
    assert.equal(await library.cleanupMissingTracks({ session, onCleanupDiagnostics: d => cleanup.push(d) }), 1)
    assert.equal(cleanup[0].filesystemStatCount, 1)
    assert.deepEqual(getStoredTrackPaths(dir).sort(), [kept, ...protectedTracks].sort())
    // Startup cleanup must also keep the disconnected mapped root.
    await library.cleanupMissingTracks()
    assert.ok(library.getTrackByPath(protectedTracks[1]))
  } finally {
    fs.readdir = realReaddir
    syncBuiltinESMExports()
  }
})

test('an unmounted filesystem that leaves an empty mount directory preserves its tracks', async t => {
  const dir = await setupEmptyLibrary(t)
  const root = join(dir, 'volume')
  const track = join(root, 'track.wav')
  await mkdir(root)
  await writeTaggedWavFixture(track, 'Removable', 'Artist')
  await library.addLibraryFolder(root)
  // Simulate a volume boundary during the initial scan.
  const fs = require('node:fs/promises')
  const realStat = fs.stat
  fs.stat = async (path: string, ...args: unknown[]) => {
    const result = await realStat(path, ...args)
    if (path === root || path === track) result.dev++
    return result
  }
  syncBuiltinESMExports()
  try { assert.equal((await library.scanFolder(root)).added, 1) }
  finally { fs.stat = realStat; syncBuiltinESMExports() }
  await rm(track)
  const session = library.createLocalScanSession([root])
  assert.deepEqual((await library.scanFolder(root, undefined, { session })).skippedDirs, [root])
  assert.equal(await library.cleanupMissingTracks({ session }), 0)
  assert.equal(await library.cleanupMissingTracks(), 0)
  assert.ok(library.getTrackByPath(track))
  // Upgrade while the drive is away: the legacy DB cannot yet identify its mount.
  withDirectLibraryDb(dir, db => db.prepare('UPDATE folders SET scan_mount_path=NULL').run())
  assert.equal(await library.cleanupMissingTracks(), 0)
  const upgrade = library.createLocalScanSession([root])
  await library.scanFolder(root, undefined, { session: upgrade })
  assert.equal(await library.cleanupMissingTracks({ session: upgrade }), 0)
})

test('import and force scans read native FLAC stream information without a subprocess', async t => {
  const dir = await setupEmptyLibrary(t)
  const root = join(dir, 'music')
  const path = join(root, 'track.FLAC')
  await mkdir(root)
  const fixture = await readFile(new URL('./test-fixtures/embedded-enhanced-lrc.flac.base64', import.meta.url), 'utf8')
  await writeFile(path, Buffer.from(fixture, 'base64'))
  for (const mode of ['incremental', 'force'] as const) {
    const result = await library.scanFolder(root, undefined, { mode, diagnostics: true })
    assert.equal(result.errors, 0)
    assert.equal(result.diagnostics.tagReadCount, 1)
    assert.equal(result.diagnostics.probeCount, 0)
    const track = library.getTrackByPath(path)
    assert.ok(track)
    assert.equal(track.codec, 'flac')
    assert.equal(track.codec_profile, null)
    assert.equal(track.channels, 1)
    assert.equal(track.sample_rate, 8000)
    assert.equal(track.bit_depth, 16)
    assert.equal(track.is_atmos_joc, 0)
  }
})

test('a FLAC extension alone does not suppress codec probing', async t => {
  const dir = await setupEmptyLibrary(t)
  const root = join(dir, 'music')
  const path = join(root, 'mislabeled.flac')
  await mkdir(root)
  await writeTaggedWavFixture(path, 'Mislabeled WAV', 'Artist')
  const result = await library.scanFolder(root, undefined, { diagnostics: true })
  assert.equal(result.errors, 0)
  assert.equal(result.diagnostics.probeCount, 1)
  const track = library.getTrackByPath(path)
  assert.equal(track?.title, 'Mislabeled WAV')
  assert.equal(track?.codec, 'pcm_s16le')
})

test('AAC duration and codec probing follow the streams found in each file', async t => {
  const root = join(await setupEmptyLibrary(t), 'streams')
  await mkdir(root)
  const encode = async (name: string, ...args: string[]) => {
    await promisify(execFile)(require('ffmpeg-static'), [
      '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '0.15', ...args, join(root, name)
    ])
  }
  await encode('single.opus', '-c:a', 'libopus')
  await encode('single.m4a', '-c:a', 'alac')
  await encode('two.m4a', '-map', '0:a', '-map', '0:a', '-c:a', 'alac')
  await encode('raw.aac', '-c:a', 'aac')
  await writeTaggedWavFixture(join(root, 'mislabeled.opus'), 'WAV', 'Artist')

  for (const mode of ['incremental', 'force'] as const) {
    const result = await library.scanFolder(root, undefined, { mode, diagnostics: true })
    assert.equal(result.errors, 0)
    assert.equal(result.diagnostics.metadataParsedFileCount, 5)
    assert.equal(result.diagnostics.probeCount, 3)
    const track = (name: string) => library.getTrackByPath(join(root, name))
    assert.equal(track('single.opus')?.codec, 'opus')
    assert.equal(track('single.m4a')?.codec, 'alac')
    assert.equal(track('two.m4a')?.codec, 'alac')
    assert.equal(track('mislabeled.opus')?.codec, 'pcm_s16le')
    const raw = track('raw.aac')
    assert.ok(raw && raw.duration >= 0.15 && raw.duration <= 0.2)
    assert.equal(raw.codec, 'aac')
  }
})

test('local scans index year-last dates and a force scan repairs a previously stored month', async t => {
  const dir = await setupEmptyLibrary(t)
  const root = join(dir, 'music')
  await mkdir(root)
  const dates = ['05-12-2018', '12-05-2018', '2018-05-12']
  for (const date of dates) {
    await writeFile(join(root, date + '.wav'), createTaggedWavFixture(date, 'Artist', { ICRD: date, IPRD: date }))
  }
  const titlesIn2018 = () => library.getTracksByYear(2018).map(track => track.title).sort()
  const initial = await library.scanFolder(root)
  assert.equal(initial.added, dates.length)
  assert.deepEqual(titlesIn2018(), dates)

  withDirectLibraryDb(dir, db => {
    db.prepare('UPDATE tracks SET year = 5 WHERE title = ?').run(dates[0])
  })
  assert.equal(library.getTracksByYear(5)[0]?.title, dates[0])
  const forced = await library.scanFolder(root, undefined, { mode: 'force' })
  assert.equal(forced.updated, dates.length)
  assert.deepEqual(titlesIn2018(), dates)
  assert.equal(library.getTracksByYear(5).length, 0)
})

test('a fallback read shares one subprocess probe with codec detection', async t => {
  const dir = await setupEmptyLibrary(t)
  const root = join(dir, 'music')
  const path = join(root, 'fallback.m4a')
  await mkdir(root)
  await writeFile(path, createTaggedWavFixture('Fallback title', 'Fallback artist', { ICRD: '12/31/2018' }))
  // Make the primary tag reader fail; the external probe can still open the file.
  const fs = require('node:fs/promises')
  const originalOpen = fs.open
  let primaryFailed = false
  fs.open = (file: string, ...args: unknown[]) => {
    if (file !== path) return originalOpen(file, ...args)
    primaryFailed = true
    throw new Error('Simulated parser open failure')
  }
  syncBuiltinESMExports()
  try {
    const result = await library.scanFolder(root, undefined, { diagnostics: true })
    assert.ok(primaryFailed)
    assert.equal(result.errors, 0)
    assert.equal(result.diagnostics.tagReadCount, 1)
    assert.equal(result.diagnostics.probeCount, 1)
    const track = library.getTrackByPath(path)
    assert.equal(track?.title, 'Fallback title')
    assert.equal(track?.artist, 'Fallback artist')
    assert.equal(track?.year, 2018)
    assert.equal(track?.codec, 'pcm_s16le')
  } finally {
    fs.open = originalOpen
    syncBuiltinESMExports()
  }
})

test('overlapping mapped roots read each physical path once, including when their casing differs', async t => {
  const { userDataDir, musicDir, trackPath } = await setupCasingRenameFixture(t)
  const child = join(musicDir, await isCaseInsensitiveFsDir(musicDir) ? 'ARTIST' : 'artist')
  const session = library.createLocalScanSession([musicDir, child])
  const options = { session, mode: 'force' as const, diagnostics: true }
  const parent = await library.scanFolder(musicDir, undefined, options)
  const nested = await library.scanFolder(child, undefined, options)
  assert.equal(parent.diagnostics.metadataParsedFileCount, 1)
  assert.equal(nested.diagnostics.existingRowsVisited, 0)
  assert.equal(nested.diagnostics.metadataParsedFileCount, 0)
  assert.equal(await library.cleanupMissingTracks({ session }), 0)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
})

test('cancel drains in-flight scan workers before rollback and an immediate retry', async t => {
  const dir = await setupEmptyLibrary(t)
  const music = join(dir, 'music')
  await mkdir(music)
  for (let i = 0; i < 18; i++) await writeTaggedWavFixture(join(music, i + '.wav'), 'Track ' + i, 'Artist')
  const signal = new AbortController()
  let finished = 0
  library.beginLibraryWriteTransaction()
  try {
    await assert.rejects(library.scanFolder(music, () => {
      finished++
      signal.abort()
    }, { session: library.createLocalScanSession([music], { fileWorkers: 4, probeWorkers: 1 }), signal: signal.signal, persist: false }),
    library.isLibraryScanCancelledError)
  } finally { library.rollbackLibraryWriteTransaction() }
  const atRollback = finished
  assert.ok(atRollback > 0 && atRollback <= 4)
  assert.equal(getStoredTrackPaths(dir).length, 0)
  const retry = await library.scanFolder(music)
  assert.equal(retry.added, 18)
  assert.equal(retry.errors, 0)
  assert.equal(finished, atRollback)
})

test('incremental scans check missing optional metadata once without reparsing legitimate absences forever', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const musicDir = join(userDataDir, 'diagnostic-music')
  const trackPath = join(musicDir, 'track.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Diagnostic Title', 'Diagnostic Artist')

  library.setReplayGainScanEnabled(true)
  t.after(() => library.setReplayGainScanEnabled(true))

  const initialScan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(initialScan.added, 1)
  const unchangedAfterInitialScan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(unchangedAfterInitialScan.updated, 0)
  assert.equal(unchangedAfterInitialScan.diagnostics.metadataParsedFileCount, 0)
  assert.equal(unchangedAfterInitialScan.diagnostics.skippedKnownFileCount, 1)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(`
      UPDATE tracks
      SET replaygain_track_gain_scanned = 0,
          replaygain_album_gain_scanned = 0
      WHERE path = ?
    `).run(trackPath)
  })
  const replayGainRetry = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(replayGainRetry.updated, 1)
  assert.equal(replayGainRetry.diagnostics.metadataParsedFileCount, 1)
  assert.equal(replayGainRetry.diagnostics.reparseReasonCounts.replaygain_track_missing, 1)
  assert.equal(replayGainRetry.diagnostics.reparseReasonCounts.replaygain_album_missing, 1)
  const replayGainAbsenceRecorded = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(replayGainAbsenceRecorded.updated, 0)
  assert.equal(replayGainAbsenceRecorded.diagnostics.metadataParsedFileCount, 0)

  library.setReplayGainScanEnabled(false)
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET file_created_at = NULL, file_created_at_scanned = 0 WHERE path = ?').run(trackPath)
  })
  const creationTimeRetry = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(creationTimeRetry.updated, 1)
  assert.equal(creationTimeRetry.diagnostics.reparseReasonCounts.file_created_at_missing, 1)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET file_created_at = NULL, file_created_at_scanned = 1 WHERE path = ?').run(trackPath)
  })
  const unavailableCreationTimeRecorded = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(unavailableCreationTimeRecorded.updated, 0)
  assert.equal(unavailableCreationTimeRecorded.diagnostics.metadataParsedFileCount, 0)

  const currentStat = await stat(trackPath)
  await utimes(trackPath, currentStat.atime, new Date(Date.now() + 5_000))
  const changedFileScan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(changedFileScan.updated, 1)
  assert.equal(changedFileScan.diagnostics.reparseReasonCounts.file_modified, 1)
  assert.equal(changedFileScan.diagnostics.metadataTimingByExtension['.wav']?.count, 1)
})

test('completed legacy backfills migrate null optional metadata to checked state', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const musicDir = join(userDataDir, 'legacy-checked-metadata')
  const trackPath = join(musicDir, 'track.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Legacy Title', 'Legacy Artist')

  library.setReplayGainScanEnabled(true)
  const initialScan = await library.scanFolder(musicDir)
  assert.equal(initialScan.added, 1)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(`
      UPDATE tracks
      SET replaygain_track_gain_db = NULL,
          replaygain_album_gain_db = NULL,
          replaygain_track_gain_scanned = 0,
          replaygain_album_gain_scanned = 0,
          file_created_at = NULL,
          file_created_at_scanned = 0
      WHERE path = ?
    `).run(trackPath)
    const upsertMeta = directDb.prepare(`
      INSERT OR REPLACE INTO app_meta (key, value, updated_at)
      VALUES (?, '1', 1)
    `)
    upsertMeta.run('replaygain_backfill_v3_done')
    upsertMeta.run('file_created_at_backfill_v1_done')
  })

  library.closeDatabase()
  await library.initDatabase()
  const migratedScan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(migratedScan.updated, 0)
  assert.equal(migratedScan.diagnostics.metadataParsedFileCount, 0)
  assert.equal(migratedScan.diagnostics.skippedKnownFileCount, 1)
})

test('mapped folder removal diagnostics checkpoint large synchronous deletes without deleting files', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const musicDir = join(userDataDir, 'removal-diagnostics')
  const markerPath = join(musicDir, 'keep-me.txt')
  await mkdir(musicDir)
  await writeFile(markerPath, 'still on disk', 'utf8')
  const folder = await library.addLibraryFolder(musicDir)
  assert.ok(folder)

  const trackCount = 12_000
  withDirectLibraryDb(userDataDir, (directDb) => {
    const insert = directDb.prepare(`
      INSERT INTO tracks (path, title, artist, album, duration, format, added_at, modified_at)
      VALUES (?, ?, 'Removal Artist', 'Removal Album', 180, 'flac', 1, 1)
    `)
    directDb.prepare('BEGIN').run()
    try {
      for (let index = 0; index < trackCount; index += 1) {
        insert.run(join(musicDir, `track-${index}.flac`), `Track ${index}`)
      }
      directDb.prepare('COMMIT').run()
    } catch (error) {
      directDb.prepare('ROLLBACK').run()
      throw error
    }
  })

  const checkpoints: library.LibraryFolderRemovalCheckpoint[] = []
  const diagnostics = await library.removeLibraryFolder(musicDir, {
    onCheckpoint: (checkpoint) => checkpoints.push(checkpoint)
  })

  assert.equal(diagnostics.rowsInspected, trackCount)
  assert.equal(diagnostics.rowsMatched, trackCount)
  assert.equal(checkpoints[0]?.phase, 'matching_finished')
  assert.equal(checkpoints.at(-1)?.phase, 'deleting')
  assert.equal(checkpoints.at(-1)?.deletedCount, trackCount)
  assert.equal(checkpoints.length <= 21, true)
  const deletionCounts = checkpoints
    .filter((checkpoint) => checkpoint.phase === 'deleting')
    .map((checkpoint) => checkpoint.deletedCount)
  assert.deepEqual(deletionCounts, [...deletionCounts].sort((left, right) => left - right))
  assert.deepEqual(diagnostics.lastCompletedCheckpoint, checkpoints.at(-1))
  assert.equal(diagnostics.triggerDatabaseMs >= diagnostics.deletionMs, true)
  assert.equal(library.getTrackCount(), 0)
  assert.equal(library.getLibraryFolders().length, 0)
  assert.equal(await readFile(markerPath, 'utf8'), 'still on disk')
})

test('mapped folder removal rolls back every batch when a later delete fails', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  const musicDir = join(userDataDir, 'removal-rollback')
  await mkdir(musicDir)
  const folder = await library.addLibraryFolder(musicDir)
  assert.ok(folder)

  const trackCount = 1_050
  withDirectLibraryDb(userDataDir, (directDb) => {
    const insert = directDb.prepare(`
      INSERT INTO tracks (path, title, artist, album, duration, format, added_at, modified_at)
      VALUES (?, ?, 'Rollback Artist', 'Rollback Album', 180, 'flac', 1, 1)
    `)
    directDb.prepare('BEGIN').run()
    try {
      for (let index = 0; index < trackCount; index += 1) {
        insert.run(join(musicDir, `track-${index}.flac`), `Track ${index}`)
      }
      directDb.prepare('COMMIT').run()
    } catch (error) {
      directDb.prepare('ROLLBACK').run()
      throw error
    }
    directDb.prepare(`
      CREATE TRIGGER abort_test_folder_removal
      BEFORE DELETE ON tracks
      FOR EACH ROW
      WHEN OLD.title = 'Track 1000'
      BEGIN
        SELECT RAISE(ABORT, 'test removal blocked');
      END;
    `).run()
  })

  await assert.rejects(
    library.removeLibraryFolder(musicDir),
    /test removal blocked/
  )
  assert.equal(library.getTrackCount(), trackCount)
  assert.equal(library.getLibraryFolders().length, 1)
})

test('local scan uses same-folder cover image when embedded artwork is missing', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const trackPath = join(musicDir, 'track.wav')
  const coverPath = join(musicDir, 'cover.png')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Sidecar Title', 'Sidecar Artist')
  await writeFile(coverPath, TINY_PNG_FIXTURE)

  const scan = await library.scanFolder(musicDir, undefined, { diagnostics: true })
  assert.equal(scan.added, 1)
  assert.equal(scan.updated, 0)
  assert.equal(scan.errors, 0)
  assert.equal(scan.diagnostics.cumulativeArtworkLookupMs > 0, true)

  const artworkHash = library.getTrackByPath(trackPath)?.artwork_hash
  assert.ok(artworkHash)
  assert.equal(artworkHash.endsWith('.png'), true)
  assert.deepEqual(await readFile(library.getArtworkPath(artworkHash)), TINY_PNG_FIXTURE)

  const forceScan = await library.scanFolder(musicDir, undefined, { mode: 'force', diagnostics: true })
  assert.equal(forceScan.updated, 1)
  assert.equal(forceScan.diagnostics.cumulativeArtworkLookupMs > 0, true)
})

test('local scan finds folder artwork names case-insensitively', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const trackPath = join(musicDir, 'track.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Case Title', 'Case Artist')
  await writeFile(join(musicDir, 'Folder.JPG'), TINY_PNG_FIXTURE)

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)

  const artworkHash = library.getTrackByPath(trackPath)?.artwork_hash
  assert.ok(artworkHash)
  assert.deepEqual(await readFile(library.getArtworkPath(artworkHash)), TINY_PNG_FIXTURE)
})

test('incremental local scan backfills new sidecar artwork without probing replacements', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const trackPath = join(musicDir, 'track.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(trackPath, 'Backfill Title', 'Backfill Artist')

  const initialScan = await library.scanFolder(musicDir)
  assert.equal(initialScan.added, 1)
  assert.equal(initialScan.updated, 0)
  assert.equal(initialScan.errors, 0)
  assert.equal(library.getTrackByPath(trackPath)?.artwork_hash, null)

  const coverPath = join(musicDir, 'cover.png')
  await writeFile(coverPath, TINY_PNG_FIXTURE)

  const incrementalScan = await library.scanFolder(musicDir, undefined, { mode: 'incremental', diagnostics: true })
  assert.equal(incrementalScan.added, 0)
  assert.equal(incrementalScan.updated, 1)
  assert.equal(incrementalScan.errors, 0)
  assert.equal(incrementalScan.diagnostics.reparseReasonCounts.folder_artwork_backfill, 1)

  const artworkHash = library.getTrackByPath(trackPath)?.artwork_hash
  assert.ok(artworkHash)
  assert.deepEqual(await readFile(library.getArtworkPath(artworkHash)), TINY_PNG_FIXTURE)

  const coverStat = await stat(coverPath)
  await utimes(coverPath, coverStat.atime, new Date(Date.now() + 5_000))
  const changedArtworkScan = await library.scanFolder(musicDir, undefined, { mode: 'incremental', diagnostics: true })
  assert.equal(changedArtworkScan.updated, 0)
  assert.equal(changedArtworkScan.diagnostics.metadataParsedFileCount, 0)
  assert.equal(changedArtworkScan.diagnostics.cumulativeArtworkLookupMs, 0)

  const changedArtworkForceScan = await library.scanFolder(musicDir, undefined, { mode: 'force', diagnostics: true })
  assert.equal(changedArtworkForceScan.updated, 1)
  assert.equal(changedArtworkForceScan.diagnostics.reparseReasonCounts.force_mode, 1)
})

test('playlist import matches percent-encoded local M3U paths', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const encodedTrackPath = join(musicDir, 'Encoded Name.wav')
  const literalPercentTrackPath = join(musicDir, 'Literal%20Name.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(encodedTrackPath, 'Encoded Name', 'Import Artist')
  await writeTaggedWavFixture(literalPercentTrackPath, 'Literal Percent Name', 'Import Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 2)
  assert.equal(scan.errors, 0)

  const encodedEntry = relative(dir, encodedTrackPath).replace('Encoded Name', 'Encoded%20Name')
  const encodedPlaylistPath = join(dir, 'encoded-path.m3u')
  await writeFile(encodedPlaylistPath, `#EXTM3U\n${encodedEntry}\n`, 'utf-8')

  const encodedResult = await library.importPlaylistFromFile(encodedPlaylistPath)
  assert.equal(encodedResult.detectedFormat, 'm3u')
  assert.equal(encodedResult.entriesTotal, 1)
  assert.equal(encodedResult.importedCount, 1)
  assert.equal(encodedResult.missingEntryCount, 0)
  assert.equal(encodedResult.matchedByPathCount, 1)
  assert.equal(encodedResult.unmatchedCount, 0)
  assert.equal(encodedResult.unsupportedEntryCount, 0)
  assert.ok(encodedResult.playlistId)
  assert.deepEqual(library.getPlaylistTracks(encodedResult.playlistId).map((track) => track.path), [encodedTrackPath])

  const literalPercentPlaylistPath = join(dir, 'literal-percent-path.m3u')
  await writeFile(literalPercentPlaylistPath, `#EXTM3U\n${relative(dir, literalPercentTrackPath)}\n`, 'utf-8')

  const literalPercentResult = await library.importPlaylistFromFile(literalPercentPlaylistPath)
  assert.equal(literalPercentResult.importedCount, 1)
  assert.equal(literalPercentResult.missingEntryCount, 0)
  assert.equal(literalPercentResult.matchedByPathCount, 1)
  assert.ok(literalPercentResult.playlistId)
  assert.deepEqual(library.getPlaylistTracks(literalPercentResult.playlistId).map((track) => track.path), [literalPercentTrackPath])
})

test('playlist import matches VLC-style file URI M3U paths', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const vlcMusicDir = join(musicDir, '\u25b6 Music')
  const trackPath = join(vlcMusicDir, '01 Tia Na S\u00e9.wav')
  await mkdir(vlcMusicDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'Tia Na Se', 'Rambo goyard')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)

  const playlistPath = join(dir, 'vlc-file-uri-path.m3u')
  await writeFile(
    playlistPath,
    [
      '#EXTM3U',
      '#EXTINF:165,Rambo goyard - Tia Na S\u00e9',
      pathToFileURL(trackPath).href,
      ''
    ].join('\n'),
    'utf-8'
  )

  const result = await library.importPlaylistFromFile(playlistPath)
  assert.equal(result.detectedFormat, 'm3u')
  assert.equal(result.entriesTotal, 1)
  assert.equal(result.importedCount, 1)
  assert.equal(result.missingEntryCount, 0)
  assert.equal(result.matchedByPathCount, 1)
  assert.equal(result.unmatchedCount, 0)
  assert.equal(result.unsupportedEntryCount, 0)
  assert.ok(result.playlistId)
  assert.deepEqual(library.getPlaylistTracks(result.playlistId).map((track) => track.path), [trackPath])
})

test('playlist import falls back to metadata for unsupported M3U URIs', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const matchedTrackPath = join(musicDir, 'unsupported-uri-match.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(matchedTrackPath, 'Unsupported URI Match', 'Import Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)

  const matchedPlaylistPath = join(dir, 'unsupported-uri-match.m3u')
  await writeFile(
    matchedPlaylistPath,
    '#EXTM3U\n#EXTINF:123,Import Artist - Unsupported URI Match\nspotify:track:matched\n',
    'utf-8'
  )

  const matchedResult = await library.importPlaylistFromFile(matchedPlaylistPath)
  assert.equal(matchedResult.detectedFormat, 'm3u')
  assert.equal(matchedResult.entriesTotal, 1)
  assert.equal(matchedResult.importedCount, 1)
  assert.equal(matchedResult.missingEntryCount, 0)
  assert.equal(matchedResult.matchedByPathCount, 0)
  assert.equal(matchedResult.matchedByMetadataCount, 1)
  assert.equal(matchedResult.unmatchedCount, 0)
  assert.equal(matchedResult.unsupportedEntryCount, 0)
  assert.ok(matchedResult.playlistId)
  assert.deepEqual(library.getPlaylistTracks(matchedResult.playlistId).map((track) => track.path), [matchedTrackPath])

  const unmatchedPlaylistPath = join(dir, 'unsupported-uri-unmatched.m3u')
  await writeFile(
    unmatchedPlaylistPath,
    '#EXTM3U\n#EXTINF:123,Import Artist - Missing Unsupported URI\nspotify:track:missing\n',
    'utf-8'
  )

  const unmatchedResult = await library.importPlaylistFromFile(unmatchedPlaylistPath)
  assert.equal(unmatchedResult.entriesTotal, 1)
  assert.equal(unmatchedResult.importedCount, 0)
  assert.equal(unmatchedResult.missingEntryCount, 1)
  assert.equal(unmatchedResult.matchedByMetadataCount, 0)
  assert.equal(unmatchedResult.unmatchedCount, 1)
  assert.equal(unmatchedResult.unsupportedEntryCount, 0)
  assert.ok(unmatchedResult.playlistId)
  assert.deepEqual(library.getPlaylistTracks(unmatchedResult.playlistId).map((track) => track.path), [])
  assert.deepEqual(library.getPlaylistTrackEntries(unmatchedResult.playlistId).map((entry) => ({
    path: entry.track_path,
    title: entry.title,
    artist: entry.artist,
    missing: entry.missing
  })), [{ path: 'spotify:track:missing', title: 'Missing Unsupported URI', artist: 'Import Artist', missing: true }])

  const recoveredTrackPath = join(musicDir, 'recovered-unsupported-uri.wav')
  await writeTaggedWavFixture(recoveredTrackPath, 'Missing Unsupported URI', 'Import Artist')
  const recoveryScan = await library.scanFolder(musicDir)
  assert.equal(recoveryScan.added, 1)
  assert.equal(recoveryScan.errors, 0)

  const recoveredEntries = library.getPlaylistTrackEntries(unmatchedResult.playlistId)
  assert.deepEqual(recoveredEntries.map((entry) => ({
    path: entry.track_path,
    missing: entry.missing,
    title: entry.track?.title ?? entry.title
  })), [{ path: recoveredTrackPath, missing: false, title: 'Missing Unsupported URI' }])
})

test('playlist import preserves unmatched local paths as missing playlist entries', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const availableTrackPath = join(musicDir, 'available-import.wav')
  const missingTrackPath = join(musicDir, 'missing-import.wav')
  const secondMissingTrackPath = join(musicDir, 'missing-import-two.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(availableTrackPath, 'Available Import', 'Import Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)

  const playlistPath = join(dir, 'mixed-existing-and-missing.m3u')
  await writeFile(
    playlistPath,
    [
      '#EXTM3U',
      relative(dir, availableTrackPath),
      relative(dir, missingTrackPath),
      '#EXTINF:123,Missing Artist - Missing Import Two',
      relative(dir, secondMissingTrackPath),
      ''
    ].join('\n'),
    'utf-8'
  )

  const result = await library.importPlaylistFromFile(playlistPath)
  assert.equal(result.detectedFormat, 'm3u')
  assert.equal(result.entriesTotal, 3)
  assert.equal(result.importedCount, 1)
  assert.equal(result.missingEntryCount, 2)
  assert.equal(result.matchedByPathCount, 1)
  assert.equal(result.unmatchedCount, 2)
  assert.equal(result.unsupportedEntryCount, 0)
  assert.ok(result.playlistId)

  assert.deepEqual(library.getPlaylistTracks(result.playlistId).map((track) => track.path), [availableTrackPath])

  const entries = library.getPlaylistTrackEntries(result.playlistId)
  assert.deepEqual(entries.map((entry) => entry.track_path), [
    availableTrackPath,
    missingTrackPath,
    secondMissingTrackPath
  ])
  assert.deepEqual(entries.map((entry) => entry.missing), [false, true, true])

  const playlistSummary = library.getPlaylists().find((entry) => entry.id === result.playlistId)
  assert.ok(playlistSummary)
  assert.equal(playlistSummary.track_count, 1)
  assert.equal(playlistSummary.missing_track_count, 2)
})

test('playlist import preserves repeated available and missing occurrences', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const availableTrackPath = join(musicDir, 'repeated.wav')
  const missingTrackPath = join(musicDir, 'repeated-missing.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(availableTrackPath, 'Repeated Track', 'Import Artist')
  await library.scanFolder(musicDir)

  const playlistPath = join(dir, 'repeated.m3u8')
  await writeFile(playlistPath, [
    '#EXTM3U',
    relative(dir, availableTrackPath),
    relative(dir, missingTrackPath),
    relative(dir, availableTrackPath),
    relative(dir, missingTrackPath),
    ''
  ].join('\n'), 'utf-8')

  const result = await library.importPlaylistFromFile(playlistPath)
  assert.equal(result.entriesTotal, 4)
  assert.equal(result.importedCount, 2)
  assert.equal(result.missingEntryCount, 2)
  assert.ok(result.playlistId)

  const entries = library.getPlaylistTrackEntries(result.playlistId)
  assert.equal(new Set(entries.map((entry) => entry.id)).size, 4)
  assert.deepEqual(entries.map((entry) => entry.track_path), [
    availableTrackPath,
    missingTrackPath,
    availableTrackPath,
    missingTrackPath
  ])
  assert.deepEqual(entries.map((entry) => entry.position), [0, 1, 2, 3])
  assert.deepEqual(library.getPlaylistTracks(result.playlistId).map((track) => track.path), [
    availableTrackPath,
    availableTrackPath
  ])

  const playlistSummary = library.getPlaylists().find((playlist) => playlist.id === result.playlistId)
  assert.equal(playlistSummary?.track_count, 2)
  assert.equal(playlistSummary?.missing_track_count, 2)

  const exportPath = join(dir, 'repeated-export.m3u8')
  const exportResult = await library.exportPlaylistToM3u(result.playlistId, exportPath)
  assert.equal(exportResult.exportedCount, 4)
  const exportedPaths = (await readFile(exportPath, 'utf-8'))
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith('#'))
  assert.deepEqual(exportedPaths, [
    'music/repeated.wav',
    'music/repeated-missing.wav',
    'music/repeated.wav',
    'music/repeated-missing.wav'
  ])

  await library.addToPlaylist(result.playlistId, [availableTrackPath, availableTrackPath])
  assert.equal(library.getPlaylistTrackEntries(result.playlistId).length, 4)

  await library.reorderPlaylistEntries(result.playlistId, entries.map((entry) => entry.id).reverse())
  assert.deepEqual(library.getPlaylistTrackEntries(result.playlistId).map((entry) => entry.id), entries.map((entry) => entry.id).reverse())

  await library.removePlaylistEntry(result.playlistId, entries[2].id)
  assert.equal(library.getPlaylistTracks(result.playlistId).length, 1)

  await library.removeFromPlaylist(result.playlistId, missingTrackPath)
  assert.deepEqual(library.getPlaylistTrackEntries(result.playlistId).map((entry) => entry.track_path), [availableTrackPath])
})

test('database initialization removes the legacy unique playlist membership index', async (t) => {
  const dir = await setupEmptyLibrary(t)
  const playlist = await library.createPlaylist('Legacy Membership Index')
  await library.addToPlaylist(playlist.id, ['/music/legacy.flac'])

  library.closeDatabase()
  withDirectLibraryDb(dir, (directDb) => {
    directDb.prepare(`
      CREATE UNIQUE INDEX idx_playlist_tracks_membership
      ON playlist_tracks(playlist_id, track_path)
    `).run()
  })

  await library.initDatabase()
  const indexNames = withDirectLibraryDb(dir, (directDb) => (
    directDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'playlist_tracks'").all()
      .map((row) => (row as { name: string }).name)
  ))
  assert.equal(indexNames.includes('idx_playlist_tracks_membership'), false)

  await library.addToPlaylist(playlist.id, ['/music/legacy.flac'])
  assert.equal(library.getPlaylistTrackEntries(playlist.id).length, 1)
})

test('playlist reorder preserves missing track entries after cleanup', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const missingTrackPath = join(musicDir, 'missing.wav')
  const availableTrackPath = join(musicDir, 'available.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(missingTrackPath, 'Missing Track', 'Playlist Artist')
  await writeTaggedWavFixture(availableTrackPath, 'Available Track', 'Playlist Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 2)
  assert.equal(scan.errors, 0)

  const playlist = await library.createPlaylist('Preserved Missing Entries')
  await library.addToPlaylist(playlist.id, [missingTrackPath, availableTrackPath])

  await rm(missingTrackPath)
  const removed = await library.cleanupMissingTracks()
  assert.equal(removed, 1)

  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [availableTrackPath])

  const entries = library.getPlaylistTrackEntries(playlist.id)
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map((entry) => entry.track_path), [missingTrackPath, availableTrackPath])
  assert.deepEqual(entries.map((entry) => entry.missing), [true, false])
  assert.equal(entries[0].track, null)
  assert.equal(entries[1].track?.path, availableTrackPath)

  const playlistSummary = library.getPlaylists().find((entry) => entry.id === playlist.id)
  assert.ok(playlistSummary)
  assert.equal(playlistSummary.track_count, 1)
  assert.equal(playlistSummary.missing_track_count, 1)
  assert.equal(playlistSummary.auto_cover_hash, library.getTrackByPath(availableTrackPath)?.artwork_hash ?? null)

  const entriesBeforeReorder = library.getPlaylistTrackEntries(playlist.id)
  await library.reorderPlaylistEntries(playlist.id, [entriesBeforeReorder[1].id, entriesBeforeReorder[0].id])
  const reorderedEntries = library.getPlaylistTrackEntries(playlist.id)
  assert.deepEqual(reorderedEntries.map((entry) => entry.track_path), [availableTrackPath, missingTrackPath])
  assert.deepEqual(reorderedEntries.map((entry) => entry.missing), [false, true])
})

test('playlist drag insertion is atomic, ordered, clamped, and reports duplicate skips', async (t) => {
  await setupEmptyLibrary(t)
  const playlist = await library.createPlaylist('Precise insertion')

  await library.addToPlaylist(playlist.id, ['/music/a.flac', '/music/d.flac'])
  const middle = await library.insertTracksIntoPlaylist(
    playlist.id,
    ['/music/b.flac', '/music/b.flac', '/music/c.flac', '/music/a.flac'],
    1
  )
  assert.deepEqual(middle.insertedTrackPaths, ['/music/b.flac', '/music/c.flac'])
  assert.equal(middle.insertedEntryIds.length, 2)
  assert.deepEqual(middle.skippedTrackPaths, ['/music/b.flac', '/music/a.flac'])
  assert.deepEqual(
    library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path),
    ['/music/a.flac', '/music/b.flac', '/music/c.flac', '/music/d.flac']
  )

  await library.insertTracksIntoPlaylist(playlist.id, ['/music/start.flac'], -50)
  await library.insertTracksIntoPlaylist(playlist.id, ['/music/end.flac'], 50_000)
  assert.deepEqual(
    library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path),
    ['/music/start.flac', '/music/a.flac', '/music/b.flac', '/music/c.flac', '/music/d.flac', '/music/end.flac']
  )
  assert.deepEqual(await library.insertTracksIntoPlaylist(playlist.id, ['/music/a.flac'], 'end'), {
    insertedEntryIds: [],
    insertedTrackPaths: [],
    skippedTrackPaths: ['/music/a.flac']
  })
  await assert.rejects(
    () => library.insertTracksIntoPlaylist(999_999, ['/music/nope.flac'], 0),
    /Playlist not found/
  )
})

test('playlist drag move preserves batch order and adjusts positions after removal', async (t) => {
  await setupEmptyLibrary(t)
  const playlist = await library.createPlaylist('Direct moves')
  await library.addToPlaylist(playlist.id, [
    '/music/a.flac',
    '/music/b.flac',
    '/music/c.flac',
    '/music/d.flac',
    '/music/e.flac'
  ])
  const entries = library.getPlaylistTrackEntries(playlist.id)

  assert.deepEqual(await library.movePlaylistEntries(playlist.id, [entries[1].id, entries[2].id], 5), { changed: true })
  assert.deepEqual(
    library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path),
    ['/music/a.flac', '/music/d.flac', '/music/e.flac', '/music/b.flac', '/music/c.flac']
  )

  const movedEntries = library.getPlaylistTrackEntries(playlist.id)
  assert.deepEqual(await library.movePlaylistEntries(playlist.id, [movedEntries[3].id, movedEntries[4].id], 5), { changed: false })
  await assert.rejects(
    () => library.movePlaylistEntries(playlist.id, [movedEntries[0].id, movedEntries[0].id], 2),
    /does not match current playlist content/
  )
  const otherPlaylist = await library.createPlaylist('Other playlist')
  await library.addToPlaylist(otherPlaylist.id, ['/music/other.flac'])
  const foreignEntry = library.getPlaylistTrackEntries(otherPlaylist.id)[0]
  await assert.rejects(
    () => library.movePlaylistEntries(playlist.id, [foreignEntry.id], 0),
    /does not match current playlist content/
  )
  await assert.rejects(
    () => library.movePlaylistEntries(999_999, [movedEntries[0].id], 0),
    /Playlist not found/
  )
})

test('playlist cleanup reassociates a renamed track by captured metadata', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const originalTrackPath = join(musicDir, 'before-rename.wav')
  const renamedTrackPath = join(musicDir, 'after-rename.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(originalTrackPath, 'Stable Metadata Title', 'Stable Metadata Artist')

  await library.scanFolder(musicDir)
  const playlist = await library.createPlaylist('Rename Recovery')
  await library.addToPlaylist(playlist.id, [originalTrackPath])
  const originalEntry = library.getPlaylistTrackEntries(playlist.id)[0]
  assert.ok(originalEntry)

  await rename(originalTrackPath, renamedTrackPath)
  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 1)
  assert.equal(library.getPlaylistTrackEntries(playlist.id)[0]?.track_path, originalTrackPath)

  const removed = await library.cleanupMissingTracks()
  assert.equal(removed, 1)

  const recoveredEntry = library.getPlaylistTrackEntries(playlist.id)[0]
  assert.ok(recoveredEntry)
  assert.equal(recoveredEntry.id, originalEntry.id)
  assert.equal(recoveredEntry.position, originalEntry.position)
  assert.equal(recoveredEntry.added_at, originalEntry.added_at)
  assert.equal(recoveredEntry.track_path, renamedTrackPath)
  assert.equal(recoveredEntry.missing, false)
  assert.equal(recoveredEntry.title, 'Stable Metadata Title')
  assert.equal(recoveredEntry.artist, 'Stable Metadata Artist')
  assert.equal(recoveredEntry.track?.path, renamedTrackPath)
})

test('folder move recovery preserves stats and all path-keyed track data', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))

  const musicDir = join(userDataDir, 'music')
  const originalTrackPath = join(musicDir, 'before-move.wav')
  const movedTrackPath = join(musicDir, 'after-move.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(originalTrackPath, 'Move Recovery Title', 'Move Recovery Artist')
  await library.scanFolder(musicDir)

  const generation = library.getListeningHistoryStatus().generation
  const firstStartedAt = 1_700_000_000_000
  await seedListeningSession(generation, {
    sessionKey: 'move-recovery-before',
    trackPath: originalTrackPath,
    startedAt: firstStartedAt,
    listenedSeconds: 60
  })
  await library.setTrackRatingForPaths([originalTrackPath], 4.5)
  await library.addFavorite(originalTrackPath)
  const playlist = await library.createPlaylist('Move Recovery Playlist')
  await library.addToPlaylist(playlist.id, [originalTrackPath])

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(
      "INSERT INTO track_metadata_overrides (track_path, title, album, updated_at) VALUES (?, 'Recovered Override', 'Recovered Album', 1)"
    ).run(originalTrackPath)
    directDb.prepare(
      "INSERT INTO lyrics_cache (track_path, metadata_signature, status, source, synced_lines_json, updated_at) VALUES (?, 'move-sig', 'not_found', 'embedded', '[]', 1)"
    ).run(originalTrackPath)
    directDb.prepare(
      "INSERT INTO track_loudness (track_path, loudness_lufs, method, analyzed_at) VALUES (?, -14, 'ebur128', 1)"
    ).run(originalTrackPath)
  })

  await rename(originalTrackPath, movedTrackPath)
  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 1)
  assert.equal(await library.cleanupMissingTracks(), 1)

  assert.deepEqual(getStoredTrackPaths(userDataDir), [movedTrackPath])
  assert.equal(library.getTrackByPath(movedTrackPath)?.play_count, 1)
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[movedTrackPath, 4.5]])
  assert.deepEqual(library.getFavoritePaths(), [movedTrackPath])
  assert.deepEqual(library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path), [movedTrackPath])
  assert.equal(library.getRecentlyPlayed(10)[0]?.path, movedTrackPath)

  const stored = withDirectLibraryDb(userDataDir, (directDb) => ({
    session: directDb.prepare(
      "SELECT s.track_id, s.track_path, t.path AS current_path FROM listening_sessions s LEFT JOIN tracks t ON t.id = s.track_id WHERE s.session_key = 'move-recovery-before'"
    ).get() as { track_id: number; track_path: string; current_path: string },
    origins: directDb.prepare('SELECT track_path, SUM(play_count) AS plays FROM track_play_origins GROUP BY track_path').all(),
    override: directDb.prepare('SELECT track_path, title FROM track_metadata_overrides').get(),
    lyrics: directDb.prepare('SELECT track_path FROM lyrics_cache').get(),
    loudness: directDb.prepare('SELECT track_path FROM track_loudness').get()
  }))
  assert.equal(stored.session.track_path, originalTrackPath, 'the historical path snapshot stays intact')
  assert.equal(stored.session.current_path, movedTrackPath)
  assert.deepEqual(stored.origins, [{ track_path: movedTrackPath, plays: 1 }])
  assert.deepEqual(stored.override, { track_path: movedTrackPath, title: 'Recovered Override' })
  assert.deepEqual(stored.lyrics, { track_path: movedTrackPath })
  assert.deepEqual(stored.loudness, { track_path: movedTrackPath })

  await seedListeningSession(generation, {
    sessionKey: 'move-recovery-after',
    trackPath: movedTrackPath,
    startedAt: firstStartedAt + 120_000,
    listenedSeconds: 60
  })
  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: firstStartedAt + 240_000
  })
  assert.equal(dashboard.topTracks.length, 1)
  assert.equal(dashboard.topTracks[0]?.title, 'Recovered Override')
  assert.equal(dashboard.topTracks[0]?.trackPath, movedTrackPath)
  assert.equal(dashboard.topTracks[0]?.available, true)
  assert.equal(dashboard.topTracks[0]?.qualifiedPlays, 2)
  assert.equal(dashboard.topAlbums.length, 1)
  assert.equal(dashboard.topAlbums[0]?.album, 'Recovered Album')
  assert.equal(dashboard.topAlbums[0]?.qualifiedPlays, 2)
  assert.equal(library.getTrackByPath(movedTrackPath)?.play_count, 2)
})

test('playlist cleanup keeps ambiguous renamed tracks missing with fallback metadata', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const originalTrackPath = join(musicDir, 'ambiguous-before.wav')
  const firstCandidatePath = join(musicDir, 'ambiguous-after-one.wav')
  const secondCandidatePath = join(musicDir, 'ambiguous-after-two.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(originalTrackPath, 'Ambiguous Metadata Title', 'Ambiguous Metadata Artist')

  await library.scanFolder(musicDir)
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'ambiguous-move-history',
    trackPath: originalTrackPath,
    startedAt: 1_700_000_000_000,
    listenedSeconds: 60
  })
  await library.setTrackRatingForPaths([originalTrackPath], 4)
  const playlist = await library.createPlaylist('Ambiguous Rename')
  await library.addToPlaylist(playlist.id, [originalTrackPath])

  await rename(originalTrackPath, firstCandidatePath)
  await copyFile(firstCandidatePath, secondCandidatePath)
  await library.scanFolder(musicDir)
  await library.cleanupMissingTracks()

  const entry = library.getPlaylistTrackEntries(playlist.id)[0]
  assert.ok(entry)
  assert.equal(entry.track_path, originalTrackPath)
  assert.equal(entry.missing, true)
  assert.equal(entry.title, 'Ambiguous Metadata Title')
  assert.equal(entry.artist, 'Ambiguous Metadata Artist')
  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_700_000_120_000
  })
  assert.equal(dashboard.topTracks[0]?.available, false)
  assert.equal(dashboard.topTracks[0]?.trackPath, null)
  assert.deepEqual(library.getTrackRatingEntries().map((rating) => rating.track_path), [originalTrackPath])
  const originPaths = withDirectLibraryDb(dir, (directDb) => (
    directDb.prepare('SELECT track_path FROM track_play_origins').all()
  ))
  assert.deepEqual(originPaths, [{ track_path: originalTrackPath }])
})

test('database initialization repairs already-orphaned history and path state idempotently', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))

  const musicDir = join(userDataDir, 'historical-recovery')
  const currentTrackPath = join(musicDir, 'current.wav')
  const staleTrackPath = join(musicDir, 'old-location.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(currentTrackPath, 'Historical Recovery', 'History Artist')
  await library.scanFolder(musicDir)
  const currentTrack = library.getTrackByPath(currentTrackPath)
  assert.ok(currentTrack)

  const playlist = await library.createPlaylist('Historical Recovery Playlist')
  const generation = library.getListeningHistoryStatus().generation
  const startedAt = 1_700_100_000_000
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album,
        album_identity_key, source_type, duration_seconds, started_at, ended_at,
        listened_seconds, qualified_at
      ) VALUES (?, 'historical-orphan', NULL, ?, ?, ?, ?, 'stale-album-key',
        'local', 180, ?, ?, 60, ?)
    `).run(
      generation,
      staleTrackPath,
      currentTrack.title,
      currentTrack.artist,
      currentTrack.album,
      startedAt,
      startedAt + 60_000,
      startedAt + 15_000
    )
    const session = directDb.prepare("SELECT id FROM listening_sessions WHERE session_key = 'historical-orphan'").get() as { id: number }
    directDb.prepare(`
      INSERT INTO listening_segments (
        session_id, segment_key, started_at, last_observed_at, ended_at, listened_seconds
      ) VALUES (?, 'historical-orphan-segment', ?, ?, ?, 60)
    `).run(session.id, startedAt, startedAt + 60_000, startedAt + 60_000)
    directDb.prepare(
      'INSERT INTO track_play_origins (track_path, origin_id, play_count, last_played_at) VALUES (?, ?, 3, ?)'
    ).run(staleTrackPath, 'historical-origin', startedAt + 15_000)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, 4.5, 1)').run(staleTrackPath)
    directDb.prepare('INSERT INTO favorites (track_path, added_at) VALUES (?, 1)').run(staleTrackPath)
    directDb.prepare('INSERT INTO recently_played (track_path, played_at) VALUES (?, ?)').run(staleTrackPath, startedAt)
    directDb.prepare(`
      INSERT INTO playlist_tracks (
        playlist_id, track_path, position, added_at, fallback_title, fallback_artist, fallback_album
      ) VALUES (?, ?, 0, 1, ?, ?, ?)
    `).run(playlist.id, staleTrackPath, currentTrack.title, currentTrack.artist, currentTrack.album)
    directDb.prepare(`
      INSERT INTO app_meta (key, value, updated_at)
      VALUES ('listening_history_started_at_v1', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(startedAt), startedAt)
  })

  library.closeDatabase()
  await library.initDatabase()

  const assertRecoveredState = () => {
    assert.equal(library.getTrackByPath(currentTrackPath)?.play_count, 3)
    assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[currentTrackPath, 4.5]])
    assert.deepEqual(library.getFavoritePaths(), [currentTrackPath])
    assert.equal(library.getRecentlyPlayed(10)[0]?.path, currentTrackPath)
    assert.deepEqual(library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path), [currentTrackPath])

    const stored = withDirectLibraryDb(userDataDir, (directDb) => ({
      session: directDb.prepare(
        "SELECT s.track_path, t.path AS current_path, s.album_identity_key FROM listening_sessions s LEFT JOIN tracks t ON t.id = s.track_id WHERE s.session_key = 'historical-orphan'"
      ).get() as { track_path: string; current_path: string; album_identity_key: string },
      origins: directDb.prepare('SELECT track_path, origin_id, play_count FROM track_play_origins').all()
    }))
    assert.equal(stored.session.track_path, staleTrackPath)
    assert.equal(stored.session.current_path, currentTrackPath)
    assert.notEqual(stored.session.album_identity_key, 'stale-album-key')
    assert.deepEqual(stored.origins, [{ track_path: currentTrackPath, origin_id: 'historical-origin', play_count: 3 }])

    const dashboard = library.getListeningStatsDashboard({
      range: 'all',
      rankingMetric: 'plays',
      artistBrowseMode: 'canonical',
      now: startedAt + 120_000
    })
    assert.equal(dashboard.topTracks[0]?.trackPath, currentTrackPath)
    assert.equal(dashboard.topTracks[0]?.available, true)
    assert.equal(dashboard.topTracks[0]?.qualifiedPlays, 1)
  }

  assertRecoveredState()
  library.closeDatabase()
  await library.initDatabase()
  assertRecoveredState()
})

test('conflicting orphan identities relink sessions without migrating shared path state', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))

  const musicDir = join(userDataDir, 'conflicting-history')
  const firstTrackPath = join(musicDir, 'first.wav')
  const secondTrackPath = join(musicDir, 'second.wav')
  const staleTrackPath = join(musicDir, 'reused-old-path.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(firstTrackPath, 'Conflicting First', 'First Artist')
  await writeTaggedWavFixture(secondTrackPath, 'Conflicting Second', 'Second Artist')
  await library.scanFolder(musicDir)
  const firstTrack = library.getTrackByPath(firstTrackPath)
  const secondTrack = library.getTrackByPath(secondTrackPath)
  assert.ok(firstTrack)
  assert.ok(secondTrack)

  const generation = library.getListeningHistoryStatus().generation
  const startedAt = 1_700_200_000_000
  withDirectLibraryDb(userDataDir, (directDb) => {
    const insertSession = directDb.prepare(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album,
        album_identity_key, source_type, duration_seconds, started_at, ended_at,
        listened_seconds, qualified_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'stale-key', 'local', 180, ?, ?, 60, ?)
    `)
    insertSession.run(
      generation, 'conflict-first', staleTrackPath, firstTrack.title, firstTrack.artist,
      firstTrack.album, startedAt, startedAt + 60_000, startedAt + 15_000
    )
    insertSession.run(
      generation, 'conflict-second', staleTrackPath, secondTrack.title, secondTrack.artist,
      secondTrack.album, startedAt + 120_000, startedAt + 180_000, startedAt + 135_000
    )
    directDb.prepare(
      'INSERT INTO track_play_origins (track_path, origin_id, play_count, last_played_at) VALUES (?, ?, 5, ?)'
    ).run(staleTrackPath, 'conflicting-origin', startedAt)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, 5, 1)').run(staleTrackPath)
    directDb.prepare(`
      INSERT INTO app_meta (key, value, updated_at)
      VALUES ('listening_history_started_at_v1', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(startedAt), startedAt)
  })

  library.closeDatabase()
  await library.initDatabase()

  const stored = withDirectLibraryDb(userDataDir, (directDb) => ({
    sessions: directDb.prepare(`
      SELECT s.session_key, s.track_path, t.path AS current_path
      FROM listening_sessions s
      LEFT JOIN tracks t ON t.id = s.track_id
      WHERE s.session_key LIKE 'conflict-%'
      ORDER BY s.session_key
    `).all(),
    origins: directDb.prepare('SELECT track_path, origin_id, play_count FROM track_play_origins').all()
  }))
  assert.deepEqual(stored.sessions, [
    { session_key: 'conflict-first', track_path: staleTrackPath, current_path: firstTrackPath },
    { session_key: 'conflict-second', track_path: staleTrackPath, current_path: secondTrackPath }
  ])
  assert.deepEqual(stored.origins, [{ track_path: staleTrackPath, origin_id: 'conflicting-origin', play_count: 5 }])
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => entry.track_path), [staleTrackPath])
  assert.equal(library.getTrackByPath(firstTrackPath)?.play_count, 0)
  assert.equal(library.getTrackByPath(secondTrackPath)?.play_count, 0)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: startedAt + 240_000
  })
  assert.deepEqual(
    dashboard.topTracks.map((entry) => [entry.trackPath, entry.available]).sort(),
    [[firstTrackPath, true], [secondTrackPath, true]].sort()
  )
})

test('playlist cleanup preserves a repeated occurrence when it matches an existing playlist entry', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const missingTrackPath = join(musicDir, 'duplicate-before.wav')
  const existingTargetPath = join(musicDir, 'duplicate-target.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(missingTrackPath, 'Duplicate Metadata Title', 'Duplicate Metadata Artist')
  await writeTaggedWavFixture(existingTargetPath, 'Duplicate Metadata Title', 'Duplicate Metadata Artist')

  await library.scanFolder(musicDir)
  const playlist = await library.createPlaylist('Duplicate Target')
  await library.addToPlaylist(playlist.id, [missingTrackPath, existingTargetPath])

  await rm(missingTrackPath)
  await library.cleanupMissingTracks()

  const entries = library.getPlaylistTrackEntries(playlist.id)
  assert.deepEqual(entries.map((entry) => entry.track_path), [existingTargetPath, existingTargetPath])
  assert.deepEqual(entries.map((entry) => entry.missing), [false, false])
})

test('manual playlist reassociation replaces a missing entry and preserves its ordering metadata', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const anchorTrackPath = join(musicDir, 'manual-anchor.wav')
  const missingTrackPath = join(musicDir, 'manual-missing.wav')
  const targetTrackPath = join(musicDir, 'manual-target.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(anchorTrackPath, 'Manual Anchor', 'Manual Artist')
  await writeTaggedWavFixture(missingTrackPath, 'Manual Missing', 'Manual Artist')
  await writeTaggedWavFixture(targetTrackPath, 'Manual Target', 'Replacement Artist')

  await library.scanFolder(musicDir)
  const playlist = await library.createPlaylist('Manual Reassociation')
  await library.addToPlaylist(playlist.id, [anchorTrackPath, missingTrackPath])
  const originalEntry = library.getPlaylistTrackEntries(playlist.id)[1]
  assert.ok(originalEntry)

  await rm(missingTrackPath)
  await library.cleanupMissingTracks()
  await library.reassociatePlaylistEntry(playlist.id, originalEntry.id, targetTrackPath)

  const reassociatedEntry = library.getPlaylistTrackEntries(playlist.id)[1]
  assert.ok(reassociatedEntry)
  assert.equal(reassociatedEntry.id, originalEntry.id)
  assert.equal(reassociatedEntry.position, originalEntry.position)
  assert.equal(reassociatedEntry.added_at, originalEntry.added_at)
  assert.equal(reassociatedEntry.track_path, targetTrackPath)
  assert.equal(reassociatedEntry.title, 'Manual Target')
  assert.equal(reassociatedEntry.artist, 'Replacement Artist')
  assert.equal(reassociatedEntry.missing, false)
})

test('manual playlist reassociation rejects invalid inputs but permits repeated target occurrences', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const availableTrackPath = join(musicDir, 'guard-available.wav')
  const missingTrackPath = join(musicDir, 'guard-missing.wav')
  const duplicateTargetPath = join(musicDir, 'guard-target.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(availableTrackPath, 'Guard Available', 'Guard Artist')
  await writeTaggedWavFixture(missingTrackPath, 'Guard Missing', 'Guard Artist')
  await writeTaggedWavFixture(duplicateTargetPath, 'Guard Target', 'Guard Artist')

  await library.scanFolder(musicDir)
  const playlist = await library.createPlaylist('Reassociation Guards')
  await library.addToPlaylist(playlist.id, [availableTrackPath, missingTrackPath, duplicateTargetPath])
  const initialEntries = library.getPlaylistTrackEntries(playlist.id)
  const availableEntry = initialEntries[0]
  const missingEntry = initialEntries[1]
  assert.ok(availableEntry)
  assert.ok(missingEntry)

  await assert.rejects(
    () => library.reassociatePlaylistEntry(playlist.id, availableEntry.id, duplicateTargetPath),
    /Only missing playlist entries/
  )

  await rm(missingTrackPath)
  await library.cleanupMissingTracks()

  await assert.rejects(
    () => library.reassociatePlaylistEntry(playlist.id, missingEntry.id, join(musicDir, 'not-indexed.wav')),
    /isn't in your Astra library/
  )
  await assert.rejects(
    () => library.reassociatePlaylistEntry(playlist.id + 999, missingEntry.id, duplicateTargetPath),
    /Playlist not found/
  )
  await library.reassociatePlaylistEntry(playlist.id, missingEntry.id, duplicateTargetPath)
  assert.deepEqual(library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path), [
    availableTrackPath,
    duplicateTargetPath,
    duplicateTargetPath
  ])
})

test('playlist export writes extended M3U with relative local paths', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const nestedDir = join(musicDir, 'Export Artist')
  const firstTrackPath = join(nestedDir, 'First Track.wav')
  const secondTrackPath = join(musicDir, 'Second Track.wav')
  await mkdir(nestedDir, { recursive: true })
  await writeTaggedWavFixture(firstTrackPath, 'First Track', 'Export Artist')
  await writeTaggedWavFixture(secondTrackPath, 'Second Track', 'Export Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 2)
  assert.equal(scan.errors, 0)

  const playlist = await library.createPlaylist('Export Set')
  await library.addToPlaylist(playlist.id, [firstTrackPath, secondTrackPath])

  const exportDir = join(dir, 'exports')
  await mkdir(exportDir)
  const exportPath = join(exportDir, 'Export Set.m3u8')
  const result = await library.exportPlaylistToM3u(playlist.id, exportPath)

  assert.equal(result.format, 'm3u8')
  assert.equal(result.exportedCount, 2)
  assert.deepEqual(result.warnings, [])

  const lines = (await readFile(exportPath, 'utf-8')).trimEnd().split('\n')
  assert.equal(lines[0], '#EXTM3U')
  assert.match(lines[1], /^#EXTINF:-?\d+,Export Artist - First Track$/)
  assert.equal(lines[2], relative(exportDir, firstTrackPath).replace(/\\/g, '/'))
  assert.match(lines[3], /^#EXTINF:-?\d+,Export Artist - Second Track$/)
  assert.equal(lines[4], relative(exportDir, secondTrackPath).replace(/\\/g, '/'))
})

test('playlist export preserves missing imported entries', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const missingTrackPath = join(musicDir, 'missing-export.wav')
  await mkdir(musicDir)

  const playlistPath = join(dir, 'missing-export-source.m3u')
  await writeFile(
    playlistPath,
    [
      '#EXTM3U',
      '#EXTINF:123,Missing Artist - Missing Export',
      relative(dir, missingTrackPath),
      ''
    ].join('\n'),
    'utf-8'
  )

  const importResult = await library.importPlaylistFromFile(playlistPath)
  assert.equal(importResult.importedCount, 0)
  assert.equal(importResult.missingEntryCount, 1)
  assert.ok(importResult.playlistId)

  const exportDir = join(dir, 'exports')
  await mkdir(exportDir)
  const exportPath = join(exportDir, 'missing-export.m3u8')
  const exportResult = await library.exportPlaylistToM3u(importResult.playlistId, exportPath)

  assert.equal(exportResult.exportedCount, 1)
  const lines = (await readFile(exportPath, 'utf-8')).trimEnd().split('\n')
  assert.deepEqual(lines, [
    '#EXTM3U',
    '#EXTINF:-1,Missing Artist - Missing Export',
    relative(exportDir, missingTrackPath).replace(/\\/g, '/')
  ])
})

test('playlist export supports Favorites as an M3U playlist', async (t) => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
  })

  const musicDir = join(dir, 'music')
  const favoriteTrackPath = join(musicDir, 'favorite-export.wav')
  await mkdir(musicDir)
  await writeTaggedWavFixture(favoriteTrackPath, 'Favorite Export', 'Favorite Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 1)
  assert.equal(scan.errors, 0)
  await library.addFavorite(favoriteTrackPath)

  const exportDir = join(dir, 'exports')
  await mkdir(exportDir)
  const exportPath = join(exportDir, 'Favorites.m3u8')
  const result = await library.exportPlaylistToM3u(-1, exportPath)

  assert.equal(result.playlistId, -1)
  assert.equal(result.exportedCount, 1)
  const lines = (await readFile(exportPath, 'utf-8')).trimEnd().split('\n')
  assert.equal(lines[0], '#EXTM3U')
  assert.match(lines[1], /^#EXTINF:-?\d+,Favorite Artist - Favorite Export$/)
  assert.equal(lines[2], relative(exportDir, favoriteTrackPath).replace(/\\/g, '/'))
})

test('playlist export rejects unsupported file extensions', async (t) => {
  const dir = await setupEmptyLibrary(t)
  const playlist = await library.createPlaylist('Invalid Export')

  await assert.rejects(
    () => library.exportPlaylistToM3u(playlist.id, join(dir, 'invalid-export.txt')),
    /Unsupported playlist export format/
  )
})

test('normal playlists default to normal kind', async (t) => {
  await setupSeededLibrary(t)

  const playlist = await library.createPlaylist('Normal Kind')
  assert.equal(playlist.kind, 'normal')

  const summary = library.getPlaylists().find((entry) => entry.id === playlist.id)
  assert.ok(summary)
  assert.equal(summary.kind, 'normal')
})

test('dynamic playlists evaluate metadata rules without stored membership', async (t) => {
  await setupSeededLibrary(t)

  const playlist = await library.createDynamicPlaylist('Jane Dynamic', {
    version: 1,
    conditions: [
      { kind: 'text', field: 'artist', operator: 'contains', value: 'Jane' }
    ],
    sort: { field: 'title', direction: 'asc' },
    limit: null
  })

  assert.equal(playlist.kind, 'dynamic')
  assert.equal(playlist.track_count, 2)

  const tracks = library.getPlaylistTracks(playlist.id)
  assert.deepEqual(tracks.map((track) => track.title), ['Teen Feature', 'Teen Intro'])

  const entries = library.getPlaylistTrackEntries(playlist.id)
  assert.deepEqual(entries.map((entry) => entry.track_path), tracks.map((track) => track.path))
  assert.deepEqual(entries.map((entry) => entry.missing), [false, false])
  assert.ok(entries.every((entry) => entry.id < 0))

  const summary = library.getPlaylists().find((entry) => entry.id === playlist.id)
  assert.ok(summary)
  assert.equal(summary.kind, 'dynamic')
  assert.equal(summary.track_count, 2)
  assert.equal(summary.missing_track_count, 0)
})

async function setupDynamicPlaylistTextLibrary(t: test.TestContext, tracks: library.SubsonicTrackUpsertInput[]) {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Unicode Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  await library.upsertSubsonicTracks(source.id, tracks)
  return source.id
}

test('dynamic playlist text rules match Unicode while preserving accent distinctions', async (t) => {
  const cases: Array<{ field: DynamicPlaylistTextField; stored: string; query: string; fragment: string; other: string }> = [
    { field: 'title', stored: 'МОСКВА', query: 'москва', fragment: 'СКВ', other: 'МОСКОВСКИЙ' },
    { field: 'title', stored: 'москва', query: 'МОСКВА', fragment: 'СКВ', other: 'МОСКОВСКИЙ' },
    { field: 'artist', stored: 'ΑΘΗΝΑ', query: 'αθηνα', fragment: 'ΘΗΝ', other: 'ΟΛΥΜΠΙΑ' },
    { field: 'album', stored: 'ΟΣ', query: 'οσ', fragment: 'Σ', other: 'Ο' },
    { field: 'artist', stored: 'BJÖRK', query: 'Björk', fragment: 'JÖ', other: 'Bjork' },
    { field: 'album_artist', stored: 'ガール', query: 'カ\u3099ール', fragment: 'カ\u3099', other: 'カール' },
    { field: 'title', stored: 'Cafe\u0301', query: 'CAFÉ', fragment: 'FÉ', other: 'Cafe' },
    { field: 'genre', stored: '서울', query: '\u1109\u1165\u110b\u116e\u11af', fragment: '\u1109\u1165', other: '부산' },
    { field: 'album', stored: '東京', query: '東京', fragment: '京', other: '東亰' },
    { field: 'artist', stored: 'مرحبا', query: 'مرحبا', fragment: 'رحب', other: 'سلام' },
    { field: 'format', stored: 'FLAC', query: 'flac', fragment: 'LA', other: 'WAV' },
    { field: 'musical_key', stored: 'C♯MINOR', query: 'c♯minor', fragment: '♯MIN', other: 'C♭MINOR' },
    { field: 'title', stored: 'ＡＳＴＲＡ', query: 'ａｓｔｒａ', fragment: 'ＳＴ', other: 'ASTRA' }
  ]

  for (const sample of cases) {
    await t.test(`${sample.field}: ${sample.stored} / ${sample.query}`, async (t) => {
      const matchPath = 'subsonic://unicode/match'
      const otherPath = 'subsonic://unicode/other'
      await setupDynamicPlaylistTextLibrary(t, [
        createRemoteTrack({ path: matchPath, title: 'Match', artist: 'Artist', album: 'Album', [sample.field]: sample.stored }),
        createRemoteTrack({ path: otherPath, title: 'Other', artist: 'Artist', album: 'Album', [sample.field]: sample.other })
      ])

      const assertMatches = (operator: DynamicPlaylistTextOperator, value: string, expectedPaths: string[]) => {
        const preview = library.previewDynamicPlaylist({
          ...createDefaultDynamicPlaylistRules(),
          version: 1,
          conditions: [{ kind: 'text', field: sample.field, operator, value }]
        })
        assert.deepEqual(preview.tracks.map((track) => track.path).sort(), [...expectedPaths].sort(), `${operator}: ${value}`)
        assert.equal(preview.track_count, expectedPaths.length)
      }

      for (const value of [sample.stored, sample.query]) {
        assertMatches('is', value, [matchPath])
        assertMatches('contains', value, [matchPath])
        assertMatches('is_not', value, [otherPath])
      }
      assertMatches('contains', sample.fragment, [matchPath])
      assertMatches('is', sample.fragment, [])
      assertMatches('is_not', sample.fragment, [matchPath, otherPath])
      assertMatches('is', sample.other, [otherPath])
      assertMatches('contains', 'unrelated value', [])
      assert.equal(library.getTrackByPath(matchPath)?.[sample.field], sample.stored)
    })
  }
})

test('dynamic playlist Unicode matching uses overrides and preserves null and wildcard behavior', async (t) => {
  const matchPath = 'subsonic://unicode/match'
  const otherPath = 'subsonic://unicode/other'
  await setupDynamicPlaylistTextLibrary(t, [
    createRemoteTrack({
      path: matchPath, title: 'Base Title', artist: 'Base Artist', album: 'Base Album',
      album_artist: 'Base Album Artist', genre: 'Base Genre', musical_key: 'C♯MINOR'
    }),
    createRemoteTrack({ path: otherPath, title: 'Other', artist: 'Other Artist', album: 'Other Album' })
  ])
  await library.restoreTrackOverrides({
    [matchPath]: {
      title: 'МОСКВА', artist: 'BJÖRK', album: 'Café', album_artist: 'ガ', genre: 'ΑΘΗΝΑ',
      year: null, track_number: null, disc_number: null, artwork_hash: null, artwork_cleared: null
    }
  })

  const previewPaths = (field: DynamicPlaylistTextField, operator: DynamicPlaylistTextOperator, value: string) => (
    library.previewDynamicPlaylist({
      ...createDefaultDynamicPlaylistRules(),
      version: 1,
      conditions: [{ kind: 'text', field, operator, value }]
    }).tracks.map((track) => track.path).sort()
  )
  const overrides: Array<{ field: DynamicPlaylistTextField; query: string; base: string }> = [
    { field: 'title', query: 'москва', base: 'Base Title' },
    { field: 'artist', query: 'björk', base: 'Base Artist' },
    { field: 'album', query: 'CAFE\u0301', base: 'Base Album' },
    { field: 'album_artist', query: 'カ\u3099', base: 'Base Album Artist' },
    { field: 'genre', query: 'αθηνα', base: 'Base Genre' }
  ]
  for (const { field, query, base } of overrides) {
    assert.deepEqual(previewPaths(field, 'is', query), [matchPath], field)
    assert.deepEqual(previewPaths(field, 'contains', query), [matchPath], field)
    assert.deepEqual(previewPaths(field, 'is_not', query), [otherPath], field)
    assert.deepEqual(previewPaths(field, 'is', base), [], field)
  }
  assert.deepEqual(previewPaths('musical_key', 'is', 'c♯minor'), [matchPath])
  assert.deepEqual(previewPaths('musical_key', 'contains', '♯MIN'), [matchPath])
  assert.deepEqual(previewPaths('musical_key', 'is_not', 'c♯minor'), [otherPath])
  for (const field of ['album_artist', 'genre', 'musical_key'] as const) {
    assert.equal(library.getTrackByPath(otherPath)?.[field], null)
    assert.deepEqual(previewPaths(field, 'contains', '%'), [matchPath, otherPath], field)
    assert.deepEqual(previewPaths(field, 'is', '%'), [], field)
  }
  assert.deepEqual(previewPaths('title', 'contains', 'МО_КВА'), [matchPath])
  assert.deepEqual(previewPaths('title', 'contains', 'МО%ВА'), [matchPath])
  assert.deepEqual(previewPaths('title', 'is', 'МО%ВА'), [])
})

test('dynamic playlist Unicode previews and saved results agree after filtering, limits, and reopening', async (t) => {
  const otherPath = 'subsonic://unicode/other'
  const firstPath = 'subsonic://unicode/first'
  const secondPath = 'subsonic://unicode/second'
  const unavailablePath = 'subsonic://unicode/unavailable'
  const sourceId = await setupDynamicPlaylistTextLibrary(t, [
    createRemoteTrack({ path: otherPath, title: 'A', artist: 'Bjork', album: 'Album' }),
    createRemoteTrack({ path: firstPath, title: 'B', artist: 'BJÖRK', album: 'Album' }),
    createRemoteTrack({ path: secondPath, title: 'C', artist: 'Björk', album: 'Album' }),
    createRemoteTrack({ path: unavailablePath, title: '0', artist: 'BJÖRK', album: 'Album' })
  ])
  assert.equal(await library.markMissingSubsonicTracksUnavailable(sourceId, new Set([otherPath, firstPath, secondPath])), 1)

  const rules: DynamicPlaylistRulesV1 = {
    version: 1,
    conditions: [{ kind: 'text', field: 'artist', operator: 'is', value: 'BJO\u0308RK' }],
    sort: { field: 'title', direction: 'asc' },
    limit: 1
  }
  const playlist = await library.createDynamicPlaylist('音楽', rules)
  assert.equal(playlist.track_count, 1)

  const assertResults = (expectedRules: DynamicPlaylistRulesV1, expectedPaths: string[]) => {
    const preview = library.previewDynamicPlaylist(expectedRules)
    assert.deepEqual(preview.tracks.map((track) => track.path), expectedPaths)
    assert.equal(preview.track_count, expectedPaths.length)
    assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), expectedPaths)
    assert.deepEqual(library.getPlaylistTrackEntries(playlist.id).map((entry) => entry.track_path), expectedPaths)
    const summary = library.getPlaylists().find((entry) => entry.id === playlist.id)
    assert.equal(summary?.track_count, expectedPaths.length)
    assert.equal(summary?.name, '音楽')
    assert.deepEqual(library.getDynamicPlaylistRules(playlist.id), normalizeDynamicPlaylistRules(expectedRules))
    assert.equal(library.getTrackByPath(firstPath)?.artist, 'BJÖRK')
  }

  assertResults(rules, [firstPath])
  library.closeDatabase()
  await library.initDatabase()
  assertResults(rules, [firstPath])

  const expandedRules = { ...rules, limit: 2 }
  await library.updateDynamicPlaylistRules(playlist.id, expandedRules)
  assertResults(expandedRules, [firstPath, secondPath])
  library.closeDatabase()
  await library.initDatabase()
  assertResults(expandedRules, [firstPath, secondPath])
})

test('dynamic playlist filters favorites, play counts, last played, sorting, and limits', async (t) => {
  await setupSeededLibrary(t)

  const playedFavoritePath = 'subsonic://1/teen-1'
  const unplayedFavoritePath = 'subsonic://1/split-a'
  await library.addFavorite(playedFavoritePath)
  await library.addFavorite(unplayedFavoritePath)
  await library.addRecentlyPlayed(playedFavoritePath)

  const playlist = await library.createDynamicPlaylist('Played Favorites', {
    version: 1,
    conditions: [
      { kind: 'exact', field: 'favorite', operator: 'is', value: true },
      { kind: 'numeric', field: 'play_count', operator: 'gte', value: 1 },
      { kind: 'date', field: 'last_played_at', operator: 'within_days', value: 1 }
    ],
    sort: { field: 'play_count', direction: 'desc' },
    limit: 1
  })

  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [playedFavoritePath])

  const preview = library.previewDynamicPlaylist({
    version: 1,
    conditions: [
      { kind: 'exact', field: 'favorite', operator: 'is', value: true },
      { kind: 'date', field: 'last_played_at', operator: 'not_within_days', value: 1 }
    ],
    sort: { field: 'title', direction: 'asc' },
    limit: null
  })
  assert.deepEqual(preview.tracks.map((track) => track.path), [unplayedFavoritePath])
  assert.equal(preview.track_count, 1)
})

test('dynamic playlist date filters evaluate fractional-day rolling cutoffs', async (t) => {
  const userDataDir = await setupSeededLibrary(t)
  const originalDateNow = Date.now
  const now = 2_000_000_000_000
  const sixHours = 6 * 60 * 60 * 1000
  const twelveHours = 12 * 60 * 60 * 1000
  const eighteenHours = 18 * 60 * 60 * 1000

  withDirectLibraryDb(userDataDir, (directDb) => {
    const updateDates = directDb.prepare(
      'UPDATE tracks SET added_at = ?, last_played_at = ? WHERE path = ?'
    )
    updateDates.run(now - sixHours, now - sixHours, 'subsonic://1/split-a')
    updateDates.run(now - twelveHours, now - twelveHours, 'subsonic://1/split-b')
    updateDates.run(now - eighteenHours, now - eighteenHours, 'subsonic://1/teen-1')
    updateDates.run(now - eighteenHours, null, 'subsonic://1/teen-2')
  })

  Date.now = () => now
  try {
    const previewPaths = (condition: DynamicPlaylistCondition) => library.previewDynamicPlaylist({
      version: 1,
      conditions: [condition],
      sort: { field: 'title', direction: 'asc' },
      limit: null
    }).tracks.map((track) => track.path)

    assert.deepEqual(previewPaths({
      kind: 'date',
      field: 'added_at',
      operator: 'within_days',
      value: 0.5
    }), [
      'subsonic://1/split-a',
      'subsonic://1/split-b'
    ])
    assert.deepEqual(previewPaths({
      kind: 'date',
      field: 'added_at',
      operator: 'older_than_days',
      value: 0.5
    }), [
      'subsonic://1/teen-2',
      'subsonic://1/teen-1'
    ])
    assert.deepEqual(previewPaths({
      kind: 'date',
      field: 'last_played_at',
      operator: 'within_days',
      value: 0.5
    }), [
      'subsonic://1/split-a',
      'subsonic://1/split-b'
    ])
    assert.deepEqual(previewPaths({
      kind: 'date',
      field: 'last_played_at',
      operator: 'not_within_days',
      value: 0.5
    }), [
      'subsonic://1/teen-2',
      'subsonic://1/teen-1'
    ])
  } finally {
    Date.now = originalDateNow
  }
})

test('rating import never invalidates incremental skips, even immediately after enabling', async t => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))
  const music = join(dir, 'music')
  await mkdir(music)
  const path = join(music, 'rated.wav')
  const unrated = join(music, 'unrated.wav')
  await writeTaggedWavFixture(path, 'Rated', 'Artist')
  await writeTaggedWavFixture(unrated, 'Unrated', 'Artist')
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.9' } })
  const original = await readFile(path)
  await library.scanFolder(music)
  assert.deepEqual(library.getTrackRatingEntries(), [])
  await library.setRatingPreferences({ enabled: true, writeToFiles: true })
  for (let i = 0; i < 3; i++) {
    const scan = await library.scanFolder(music, undefined, { diagnostics: true })
    assert.equal(scan.diagnostics.metadataParsedFileCount, 0)
    assert.equal(scan.diagnostics.skippedKnownFileCount, 2)
  }
  assert.deepEqual(library.getTrackRatingEntries(), [])
  const force = await library.scanFolder(music, undefined, { mode: 'force', diagnostics: true })
  assert.equal(force.diagnostics.metadataParsedFileCount, 2)
  assert.equal(library.getTrackRatingEntries()[0].rating, 4.5)
  const changedAt = library.getTrackRatingEntries()[0].updated_at
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.equal(library.getTrackRatingEntries()[0].updated_at, changedAt)
  assert.deepEqual(await readFile(path), original, 'even with writing enabled, scanning never edits files')
  const playlist = library.previewDynamicPlaylist({
    version: 1, conditions: [{ kind: 'numeric', field: 'rating', operator: 'gte', value: 4 }],
    sort: { field: 'rating', direction: 'desc' }, limit: null
  })
  assert.equal(playlist.tracks.length, 1)
})

test('tag ratings follow scanned changes while Astra edits and clears survive rescans and restarts', async t => {
  const dir = await setupEmptyLibrary(t)
  const music = join(dir, 'music')
  await mkdir(music)
  const path = join(music, 'rated.wav')
  await writeTaggedWavFixture(path, 'Rated', 'Artist')
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.8' } })
  await library.setRatingPreferences({ enabled: true, writeToFiles: false })
  await library.scanFolder(music)
  assert.equal(library.getTrackRatingEntries()[0].rating, 4)
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.4' } })
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.equal(library.getTrackRatingEntries()[0].rating, 2)
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': null } })
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.deepEqual(library.getTrackRatingEntries(), [])
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.4' } })
  await library.setTrackRatingForPaths([path], 5)
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.equal(library.getTrackRatingEntries()[0].rating, 5)
  await library.setTrackRatingForPaths([path], null)
  library.closeDatabase()
  await library.initDatabase()
  assert.deepEqual(library.getRatingPreferences(), { enabled: true, writeToFiles: false })
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.deepEqual(library.getTrackRatingEntries(), [])
})

test('rating reset retains clear markers and never invokes file writes', async t => {
  const dir = await setupEmptyLibrary(t)
  const music = join(dir, 'music')
  await mkdir(music)
  const path = join(music, 'rated.wav')
  await writeTaggedWavFixture(path, 'Rated', 'Artist')
  await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.8' } })
  const original = await readFile(path)
  await library.setRatingPreferences({ enabled: true, writeToFiles: true })
  await library.scanFolder(music)
  assert.equal(await library.resetAllTrackRatings(), 1)
  await library.scanFolder(music, undefined, { mode: 'force' })
  assert.deepEqual(library.getTrackRatingEntries(), [])
  assert.deepEqual(await readFile(path), original)
  const result = await library.editTrackRatings([path, 'subsonic://test/one'], 3)
  assert.equal(result.fileFailures.length, 1, 'only the local unsupported WAV should attempt a write')
  assert.equal(result.fileFailures[0].path, path)
  assert.equal(library.getTrackRatingEntries().find(row => row.track_path === path)?.rating, 3)
})

test('rating preferences migrate the legacy UI flag once without granting write permission', async t => {
  await setupEmptyLibrary(t)
  assert.deepEqual(await library.initializeRatingPreferences(true), { enabled: true, writeToFiles: false })
  assert.deepEqual(await library.initializeRatingPreferences(false), { enabled: true, writeToFiles: false })
  await assert.rejects(library.setRatingPreferences({ enabled: true, writeToFiles: 'true' } as never))
})

test('rating import adds no filesystem operations to unchanged or forced scans', async t => {
  const dir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))
  const music = join(dir, 'music')
  await mkdir(music)
  const path = join(music, 'unrated.wav')
  await writeTaggedWavFixture(path, 'Unrated', 'Artist')
  await library.scanFolder(music)
  const fs = require('node:fs/promises')
  const keys = ['open', 'stat', 'readFile', 'access', 'readdir'] as const
  const originals = Object.fromEntries(keys.map(key => [key, fs[key]]))
  let counts: Record<string, number> = {}
  try {
    for (const key of keys) fs[key] = (...args: unknown[]) => {
      counts[key] = (counts[key] ?? 0) + 1
      return originals[key](...args)
    }
    syncBuiltinESMExports()
    for (const mode of ['incremental', 'force'] as const) {
      await library.setRatingPreferences({ enabled: false, writeToFiles: false })
      counts = {}
      await library.scanFolder(music, undefined, { mode })
      const disabled = { ...counts }
      await library.setRatingPreferences({ enabled: true, writeToFiles: true })
      counts = {}
      await library.scanFolder(music, undefined, { mode })
      assert.deepEqual(counts, disabled, `${mode} must perform the same filesystem operations with ratings enabled`)
    }
  } finally {
    for (const key of keys) fs[key] = originals[key]
    syncBuiltinESMExports()
  }
})

test('legacy ratings and moved explicit clears retain ownership', async t => {
  const { userDataDir, musicDir, trackPath } = await setupCasingRenameFixture(t)
  await updateFile(trackPath, { native: { 'TXXX:FMPS_RATING': '0.4' } })
  withDirectLibraryDb(userDataDir, direct => {
    direct.prepare('DELETE FROM app_meta WHERE key = ?').run('rating-origins-migrated-v1')
    direct.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, ?, ?)').run(trackPath, 5, 1)
  })
  library.closeDatabase()
  await library.initDatabase()
  await library.setRatingPreferences({ enabled: true, writeToFiles: false })
  await library.scanFolder(musicDir, undefined, { mode: 'force' })
  assert.equal(library.getTrackRatingEntries()[0].rating, 5)
  await library.setTrackRatingForPaths([trackPath], null)
  const renamed = join(musicDir, 'ARTIST')
  await rename(join(musicDir, 'artist'), renamed)
  await library.scanFolder(musicDir, undefined, { mode: 'force' })
  assert.deepEqual(library.getTrackRatingEntries(), [])
  withDirectLibraryDb(userDataDir, direct => {
    assert.ok(direct.prepare('SELECT 1 FROM track_rating_overrides WHERE track_path = ?').get(join(renamed, 'track.wav')))
  })
})

test('path recovery carries an explicit clear over a newly imported tag rating', async t => {
  const dir = await setupEmptyLibrary(t)
  const music = join(dir, 'music')
  await mkdir(music)
  const oldPath = join(music, 'old.wav')
  const newPath = join(music, 'new.wav')
  for (const path of [oldPath, newPath]) {
    await writeTaggedWavFixture(path, 'Rated', 'Artist')
    await updateFile(path, { native: { 'TXXX:FMPS_RATING': '0.8' } })
  }
  await library.setRatingPreferences({ enabled: true, writeToFiles: false })
  await library.scanFolder(music)
  await library.setTrackRatingForPaths([oldPath], null)
  await library.mergeLocalDuplicateTracks(newPath, [oldPath])
  assert.deepEqual(library.getTrackRatingEntries(), [])
  withDirectLibraryDb(dir, direct => {
    assert.ok(direct.prepare('SELECT 1 FROM track_rating_overrides WHERE track_path = ?').get(newPath))
  })
})

test('track ratings persist, overwrite, remove, and validate values', async (t) => {
  await setupSeededLibrary(t)

  const changed = await library.setTrackRatingForPaths(['subsonic://1/teen-1', 'subsonic://1/teen-2'], 4)
  assert.equal(changed, 2)
  await library.setTrackRatingForPaths(['subsonic://1/teen-2'], 2.5)

  let entries = library.getTrackRatingEntries()
  assert.deepEqual(
    entries.map((entry) => [entry.track_path, entry.rating]).sort(),
    [['subsonic://1/teen-1', 4], ['subsonic://1/teen-2', 2.5]]
  )
  assert.ok(entries.every((entry) => entry.updated_at > 0))

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], null)
  entries = library.getTrackRatingEntries()
  assert.deepEqual(entries.map((entry) => entry.track_path), ['subsonic://1/teen-2'])

  await assert.rejects(
    () => library.setTrackRatingForPaths(['subsonic://1/teen-2'], Number.NaN),
    /Rating must be between/
  )

  const cleared = await library.resetAllTrackRatings()
  assert.equal(cleared, 1)
  assert.deepEqual(library.getTrackRatingEntries(), [])
  assert.equal(await library.resetAllTrackRatings(), 0)
})

test('dynamic playlists filter by rating, target unrated tracks, and sort by rating without a rating condition', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 5)
  await library.setTrackRatingForPaths(['subsonic://1/teen-2'], 3)
  await library.setTrackRatingForPaths(['subsonic://1/split-a'], 3.5)
  // subsonic://1/split-b stays unrated.

  const highlyRated = library.previewDynamicPlaylist({
    version: 1,
    conditions: [{ kind: 'numeric', field: 'rating', operator: 'gte', value: 3.5 }],
    sort: { field: 'rating', direction: 'desc' },
    limit: null
  })
  assert.deepEqual(highlyRated.tracks.map((track) => track.path), ['subsonic://1/teen-1', 'subsonic://1/split-a'])

  // Half-star equality is exact (halves are IEEE754-exact).
  const exact = library.previewDynamicPlaylist({
    version: 1,
    conditions: [{ kind: 'numeric', field: 'rating', operator: 'eq', value: 3.5 }],
    sort: { field: 'title', direction: 'asc' },
    limit: null
  })
  assert.deepEqual(exact.tracks.map((track) => track.path), ['subsonic://1/split-a'])

  // Numeric rating conditions can never match unrated (NULL) tracks; the
  // 'rated' exact field is how they are reached.
  const unrated = library.previewDynamicPlaylist({
    version: 1,
    conditions: [{ kind: 'exact', field: 'rated', operator: 'is', value: false }],
    sort: { field: 'title', direction: 'asc' },
    limit: null
  })
  assert.deepEqual(unrated.tracks.map((track) => track.path), ['subsonic://1/split-b'])

  // Regression: sorting by rating with no rating condition must still emit the
  // track_ratings join for the ORDER BY. Unrated tracks sort last.
  const sortOnly = library.previewDynamicPlaylist({
    version: 1,
    conditions: [],
    sort: { field: 'rating', direction: 'desc' },
    limit: null
  })
  assert.deepEqual(sortOnly.tracks.map((track) => track.path), [
    'subsonic://1/teen-1',
    'subsonic://1/split-a',
    'subsonic://1/teen-2',
    'subsonic://1/split-b'
  ])
})

test('dynamic playlists reject manual membership edits while normal playlists still accept them', async (t) => {
  await setupSeededLibrary(t)

  const dynamicPlaylist = await library.createDynamicPlaylist('All Dynamic', createDefaultDynamicPlaylistRules())
  const normalPlaylist = await library.createPlaylist('Manual Set')
  const trackPath = 'subsonic://1/split-a'

  await assert.rejects(
    () => library.addToPlaylist(dynamicPlaylist.id, [trackPath]),
    /Dynamic playlists cannot accept manual tracks/
  )
  await assert.rejects(
    () => library.removeFromPlaylist(dynamicPlaylist.id, trackPath),
    /Dynamic playlists cannot remove tracks manually/
  )
  await assert.rejects(
    () => library.reorderPlaylistEntries(dynamicPlaylist.id, [1]),
    /Dynamic playlists cannot reorder tracks manually/
  )
  await assert.rejects(
    () => library.insertTracksIntoPlaylist(dynamicPlaylist.id, [trackPath], 0),
    /Dynamic playlists cannot accept manual tracks/
  )
  await assert.rejects(
    () => library.movePlaylistEntries(dynamicPlaylist.id, [1], 0),
    /Dynamic playlists cannot reorder tracks manually/
  )

  await library.addToPlaylist(normalPlaylist.id, [trackPath])
  assert.deepEqual(library.getPlaylistTracks(normalPlaylist.id).map((track) => track.path), [trackPath])
})

test('dynamic playlist rules are validated before storage', async (t) => {
  await setupSeededLibrary(t)

  await assert.rejects(
    () => library.createDynamicPlaylist('Bad Dynamic', {
      version: 1,
      conditions: [
        { kind: 'text', field: 'title', operator: 'contains', value: '' }
      ],
      sort: { field: 'title', direction: 'asc' },
      limit: null
    }),
    /Text value is required/
  )
})

test('dynamic playlist export writes the current evaluated result', async (t) => {
  const dir = await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Export Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: 'subsonic://export/a',
      source_track_id: 'export-a',
      title: 'Export A',
      artist: 'Export Artist',
      album: 'Dynamic Export'
    }),
    createRemoteTrack({
      path: 'subsonic://export/b',
      source_track_id: 'export-b',
      title: 'Export B',
      artist: 'Other Artist',
      album: 'Dynamic Export'
    })
  ])

  const playlist = await library.createDynamicPlaylist('Dynamic Export', {
    version: 1,
    conditions: [
      { kind: 'text', field: 'artist', operator: 'is', value: 'Export Artist' }
    ],
    sort: { field: 'title', direction: 'asc' },
    limit: null
  })

  const exportDir = join(dir, 'exports')
  await mkdir(exportDir)
  const exportPath = join(exportDir, 'dynamic-export.m3u8')
  const result = await library.exportPlaylistToM3u(playlist.id, exportPath)

  assert.equal(result.exportedCount, 1)
  assert.deepEqual(result.warnings, ['1 entries reference remote or app-specific locations and may not work outside Astra.'])
  const lines = (await readFile(exportPath, 'utf-8')).trimEnd().split('\n')
  assert.equal(lines[0], '#EXTM3U')
  assert.match(lines[1], /^#EXTINF:-?\d+,Export Artist - Export A$/)
  assert.equal(lines[2], 'subsonic://export/a')
})

test('large library track pages stay fast and reflect writes', async (t) => {
  await setupEmptyLibrary(t)

  const source = await library.createSubsonicSource({
    name: 'Perf Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })

  const ALBUM_COUNT = 2_500
  const TRACKS_PER_ALBUM = 10
  const seeded: library.SubsonicTrackUpsertInput[] = []
  for (let albumIndex = 0; albumIndex < ALBUM_COUNT; albumIndex += 1) {
    for (let trackNumber = 1; trackNumber <= TRACKS_PER_ALBUM; trackNumber += 1) {
      seeded.push(createRemoteTrack({
        path: `subsonic://perf/${albumIndex}/${trackNumber}`,
        source_track_id: `perf-${albumIndex}-${trackNumber}`,
        title: `Track ${String(trackNumber).padStart(2, '0')} of Album ${String(albumIndex).padStart(4, '0')}`,
        artist: `Perf Artist ${albumIndex % 400}`,
        album: `Perf Album ${String(albumIndex).padStart(4, '0')}`,
        album_artist: `Perf Artist ${albumIndex % 400}`,
        artwork_hash: `perf-art-${albumIndex}`,
        track_number: trackNumber,
        year: 2000 + (albumIndex % 25)
      }))
    }
  }

  library.beginLibraryWriteTransaction()
  try {
    await library.upsertSubsonicTracks(source.id, seeded)
    library.commitLibraryWriteTransaction()
  } catch (error) {
    library.rollbackLibraryWriteTransaction()
    throw error
  }

  const totalTracks = ALBUM_COUNT * TRACKS_PER_ALBUM

  // First page pays the one-time snapshot rebuild.
  const firstPage = library.getTrackPage({ offset: 0, limit: 2000 })
  assert.equal(firstPage.total, totalTracks)
  assert.equal(firstPage.tracks.length, 2000)

  // Warm pages must not scale with library size.
  const warmStartedAt = process.hrtime.bigint()
  const midPage = library.getTrackPage({ offset: Math.floor(totalTracks / 2), limit: 2000 })
  const warmMs = Number(process.hrtime.bigint() - warmStartedAt) / 1_000_000
  assert.equal(midPage.tracks.length, 2000)
  assert.ok(warmMs < 250, `warm getTrackPage took ${warmMs.toFixed(1)}ms`)

  // Page contents must match the canonical full ordering.
  const allTracks = library.getAllTracks()
  assert.equal(allTracks.length, totalTracks)
  assert.deepEqual(
    midPage.tracks.map((track) => track.path),
    allTracks.slice(Math.floor(totalTracks / 2), Math.floor(totalTracks / 2) + 2000).map((track) => track.path)
  )
  assert.ok(midPage.tracks.every((track) => typeof track.album_identity_key === 'string' && track.album_identity_key.length > 0))

  // Writes must invalidate cached pages.
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({
    path: 'subsonic://perf/0/1',
    source_track_id: 'perf-0-1',
    title: 'AAAA Renamed To Sort First',
    artist: 'Perf Artist 0',
    album: 'Perf Album 0000',
    album_artist: 'Perf Artist 0',
    artwork_hash: 'perf-art-0',
    track_number: 1,
    year: 2000
  })])
  const afterWritePage = library.getTrackPage({ offset: 0, limit: 10 })
  assert.equal(afterWritePage.tracks[0]?.title, 'AAAA Renamed To Sort First')
})

// ── Casing-only folder renames (#180) ────────────────────

function withDirectLibraryDb<T>(userDataDir: string, fn: (directDb: TestSqliteDatabase) => T): T {
  const directDb = new TestSqliteDatabase(join(userDataDir, 'library.db'))
  try {
    return fn(directDb)
  } finally {
    directDb.close()
  }
}

function getStoredTrackPaths(userDataDir: string): string[] {
  return withDirectLibraryDb(userDataDir, (directDb) =>
    (directDb.prepare('SELECT path FROM tracks ORDER BY id').all() as Array<{ path: string }>).map((row) => row.path)
  )
}

async function isCaseInsensitiveFsDir(dir: string): Promise<boolean> {
  const probePath = join(dir, 'case-probe.tmp')
  await writeFile(probePath, 'probe')
  try {
    await stat(join(dir, 'CASE-PROBE.TMP'))
    return true
  } catch {
    return false
  } finally {
    await rm(probePath, { force: true })
  }
}

interface CasingRenameFixture {
  userDataDir: string
  musicDir: string
  trackPath: string
  stalePath: string
}

// Scans one track at its on-disk casing; tests then rewrite the stored path to
// stalePath via direct SQL to simulate the library state after a casing-only
// folder rename. Works on any host filesystem: the stale path either resolves
// to the same inode (case-insensitive) or not at all (case-sensitive), and
// both count as the same file for repair purposes.
async function setupCasingRenameFixture(t: test.TestContext): Promise<CasingRenameFixture> {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  library.setFsPathCaseFoldingForTests(true)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
    library.setFsPathCaseFoldingForTests(null)
  })

  const musicDir = join(userDataDir, 'music')
  const artistDir = join(musicDir, 'artist')
  const trackPath = join(artistDir, 'track.wav')
  await mkdir(artistDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'Case Bug Title', 'Case Bug Artist')

  const initialScan = await library.scanFolder(musicDir)
  assert.equal(initialScan.added, 1)

  return { userDataDir, musicDir, trackPath, stalePath: join(musicDir, 'Artist', 'track.wav') }
}

test('rescan after a real casing-only folder rename keeps a single entry (#180 repro)', async (t) => {
  const { userDataDir, musicDir, trackPath } = await setupCasingRenameFixture(t)
  await library.setTrackRatingForPaths([trackPath], 4)

  const renamedDir = join(musicDir, 'ARTIST')
  await rename(join(musicDir, 'artist'), renamedDir)
  const renamedTrackPath = join(renamedDir, 'track.wav')

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.equal(rescan.errors, 0)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [renamedTrackPath])
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[renamedTrackPath, 4]])
})

test('rescan repairs a casing-only folder rename in place and keeps user data', async (t) => {
  const { userDataDir, musicDir, trackPath, stalePath } = await setupCasingRenameFixture(t)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, ?, ?)').run(stalePath, 4.5, 1)
    directDb.prepare(
      "INSERT INTO lyrics_cache (track_path, metadata_signature, status, source, synced_lines_json, updated_at) VALUES (?, 'sig', 'found', 'remote', '[]', 1)"
    ).run(stalePath)
    directDb.prepare("INSERT INTO track_metadata_overrides (track_path, title, updated_at) VALUES (?, 'Overridden Title', 1)").run(stalePath)
    directDb.prepare("INSERT INTO track_loudness (track_path, loudness_lufs, method, analyzed_at) VALUES (?, -14, 'ebur128', 1)").run(stalePath)
  })
  await library.addFavorite(stalePath)
  const playlist = await library.createPlaylist('Casing Playlist')
  await library.addToPlaylist(playlist.id, [stalePath])

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.equal(rescan.errors, 0)

  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[trackPath, 4.5]])
  assert.deepEqual(library.getFavoritePaths(), [trackPath])
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [trackPath])
  const childPaths = withDirectLibraryDb(userDataDir, (directDb) => ({
    lyrics: directDb.prepare('SELECT track_path FROM lyrics_cache').all(),
    overrides: directDb.prepare('SELECT track_path FROM track_metadata_overrides').all(),
    loudness: directDb.prepare('SELECT track_path FROM track_loudness').all()
  }))
  assert.deepEqual(childPaths.lyrics, [{ track_path: trackPath }])
  assert.deepEqual(childPaths.overrides, [{ track_path: trackPath }])
  assert.deepEqual(childPaths.loudness, [{ track_path: trackPath }])
})

test('rescan merges pre-existing case-variant duplicate rows preserving user data', async (t) => {
  const { userDataDir, musicDir, trackPath, stalePath } = await setupCasingRenameFixture(t)

  // The reporter's state: the pre-rename row (old casing) plus the duplicate a
  // later scan inserted at the on-disk casing.
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ?, play_count = 3, last_played_at = 1000, added_at = 500 WHERE path = ?').run(stalePath, trackPath)
    directDb.prepare(`
      INSERT INTO tracks (path, title, artist, album, duration, format, play_count, last_played_at, added_at, modified_at)
      SELECT ?, title, artist, album, duration, format, 2, 2000, 900, modified_at FROM tracks WHERE path = ?
    `).run(trackPath, stalePath)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, ?, ?)').run(stalePath, 5, 1)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, ?, ?)').run(trackPath, 2, 2)
  })
  await library.addFavorite(stalePath)
  const playlist = await library.createPlaylist('Merge Playlist')
  await library.addToPlaylist(playlist.id, [stalePath, trackPath])
  assert.equal(library.getPlaylistTracks(playlist.id).length, 2)

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.equal(rescan.errors, 0)

  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
  const merged = withDirectLibraryDb(userDataDir, (directDb) =>
    directDb.prepare('SELECT play_count, last_played_at, added_at FROM tracks').get()
  ) as { play_count: number; last_played_at: number | null; added_at: number }
  assert.equal(merged.play_count, 5)
  assert.equal(merged.last_played_at, 2000)
  assert.equal(merged.added_at, 500)
  // On conflict the survivor's (older row's) rating wins; the duplicate's is dropped.
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[trackPath, 5]])
  assert.deepEqual(library.getFavoritePaths(), [trackPath])
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [trackPath, trackPath])
})

test('mergeLocalDuplicateTracks preserves duplicate user data on the explicit Keep track', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  t.after(() => library.setReplayGainScanEnabled(true))

  const musicDir = join(userDataDir, 'duplicate-merge')
  const keepPath = join(musicDir, 'keep.wav')
  const removedPath = join(musicDir, 'remove.wav')
  await mkdir(musicDir, { recursive: true })
  await writeTaggedWavFixture(keepPath, 'Duplicate Title', 'Duplicate Artist')
  await writeTaggedWavFixture(removedPath, 'Duplicate Title', 'Duplicate Artist')
  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 2)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET play_count = 2, last_played_at = 2000, added_at = 900 WHERE path = ?').run(keepPath)
    directDb.prepare('UPDATE tracks SET play_count = 3, last_played_at = 1000, added_at = 500 WHERE path = ?').run(removedPath)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, 2, 2)').run(keepPath)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, 5, 1)').run(removedPath)
    directDb.prepare("INSERT INTO track_metadata_overrides (track_path, title, updated_at) VALUES (?, 'Moved Override', 1)").run(removedPath)
    directDb.prepare(
      "INSERT INTO lyrics_cache (track_path, metadata_signature, status, source, synced_lines_json, updated_at) VALUES (?, 'sig', 'not_found', 'embedded', '[]', 1)"
    ).run(removedPath)
    directDb.prepare("INSERT INTO track_loudness (track_path, loudness_lufs, method, analyzed_at) VALUES (?, -14, 'ebur128', 1)").run(removedPath)
    directDb.prepare('INSERT INTO recently_played (track_path, played_at) VALUES (?, 1000)').run(removedPath)
    const removedTrack = directDb.prepare('SELECT id FROM tracks WHERE path = ?').get(removedPath) as { id: number }
    directDb.prepare('INSERT INTO home_playback_sources (source_key, source_json, track_id, last_played_at) VALUES (?, ?, ?, ?)')
      .run(`track:${removedTrack.id}`, JSON.stringify({ type: 'track', trackPath: removedPath }), removedTrack.id, 2000)
    directDb.prepare(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album,
        album_identity_key, source_type, duration_seconds, started_at, listened_seconds
      ) VALUES ('test', 'removed-session', ?, ?, 'Duplicate Title', 'Duplicate Artist',
        'Album', 'duplicate-artist-album', 'local', 1, 1, 1)
    `).run(removedTrack.id, removedPath)
  })
  await library.addFavorite(removedPath)
  const playlist = await library.createPlaylist('Duplicate Merge Playlist')
  await library.addToPlaylist(playlist.id, [removedPath, keepPath])

  assert.deepEqual(await library.mergeLocalDuplicateTracks(keepPath, [removedPath]), [removedPath])
  assert.deepEqual(library.getHomeDashboard().recent_sources.map((entry) => entry.source), [{ type: 'track', trackPath: keepPath }])
  assert.deepEqual(getStoredTrackPaths(userDataDir), [keepPath])
  const merged = withDirectLibraryDb(userDataDir, (directDb) => ({
    track: directDb.prepare('SELECT id, play_count, last_played_at, added_at FROM tracks WHERE path = ?').get(keepPath) as {
      id: number
      play_count: number
      last_played_at: number
      added_at: number
    },
    session: directDb.prepare("SELECT track_id, track_path FROM listening_sessions WHERE session_key = 'removed-session'").get() as {
      track_id: number
      track_path: string
    },
    override: directDb.prepare('SELECT track_path FROM track_metadata_overrides').get(),
    lyrics: directDb.prepare('SELECT track_path FROM lyrics_cache').get(),
    loudness: directDb.prepare('SELECT track_path FROM track_loudness').get(),
    recent: directDb.prepare('SELECT track_path FROM recently_played').get()
  }))
  assert.deepEqual(
    { play_count: merged.track.play_count, last_played_at: merged.track.last_played_at, added_at: merged.track.added_at },
    { play_count: 5, last_played_at: 2000, added_at: 500 }
  )
  assert.equal(merged.session.track_id, merged.track.id)
  assert.equal(merged.session.track_path, removedPath)
  assert.deepEqual(merged.override, { track_path: keepPath })
  assert.deepEqual(merged.lyrics, { track_path: keepPath })
  assert.deepEqual(merged.loudness, { track_path: keepPath })
  assert.deepEqual(merged.recent, { track_path: keepPath })
  assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[keepPath, 2]])
  assert.deepEqual(library.getFavoritePaths(), [keepPath])
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [keepPath, keepPath])
})

test('case-variant paths stay distinct when case folding is disabled', async (t) => {
  const { userDataDir, musicDir, trackPath, stalePath } = await setupCasingRenameFixture(t)
  library.setFsPathCaseFoldingForTests(false)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
  })

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 1)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [stalePath, trackPath])
})

test('casing repair folds unicode paths, not just ascii', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  library.setFsPathCaseFoldingForTests(true)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
    library.setFsPathCaseFoldingForTests(null)
  })

  const musicDir = join(userDataDir, 'music')
  const artistDir = join(musicDir, 'übermüt')
  const trackPath = join(artistDir, 'track.wav')
  await mkdir(artistDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'Unicode Title', 'Unicode Artist')
  const initialScan = await library.scanFolder(musicDir)
  assert.equal(initialScan.added, 1)

  const stalePath = join(musicDir, 'ÜBERMÜT', 'track.wav')
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
  })

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
})

test('casing repair matches NFD-stored unicode paths on macOS', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('NFC normalization of comparable paths only applies on darwin')
    return
  }
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  library.setFsPathCaseFoldingForTests(true)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
    library.setFsPathCaseFoldingForTests(null)
  })

  const musicDir = join(userDataDir, 'music')
  const artistDir = join(musicDir, 'übermüt')
  const trackPath = join(artistDir, 'track.wav')
  await mkdir(artistDir, { recursive: true })
  await writeTaggedWavFixture(trackPath, 'NFD Title', 'NFD Artist')
  const initialScan = await library.scanFolder(musicDir)
  assert.equal(initialScan.added, 1)

  const stalePath = join(musicDir, 'ÜBERMÜT'.normalize('NFD'), 'track.wav')
  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
  })

  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
})

test('genuinely distinct case-variant files never merge even with folding forced', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setReplayGainScanEnabled(false)
  library.setFsPathCaseFoldingForTests(true)
  t.after(() => {
    library.setReplayGainScanEnabled(true)
    library.setFsPathCaseFoldingForTests(null)
  })

  const musicDir = join(userDataDir, 'music')
  await mkdir(musicDir, { recursive: true })
  if (await isCaseInsensitiveFsDir(musicDir)) {
    t.skip('requires a case-sensitive filesystem')
    return
  }

  await writeTaggedWavFixture(join(musicDir, 'dup.wav'), 'Lower Title', 'Dup Artist')
  await writeTaggedWavFixture(join(musicDir, 'DUP.wav'), 'Upper Title', 'Dup Artist')

  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.added, 2)
  const rescan = await library.scanFolder(musicDir)
  assert.equal(rescan.added, 0)
  assert.equal(await library.cleanupMissingTracks(), 0)
  assert.equal(getStoredTrackPaths(userDataDir).length, 2)
})

test('cleanupMissingTracks collapses case-variant duplicates of one physical file', async (t) => {
  const { userDataDir, musicDir, trackPath, stalePath } = await setupCasingRenameFixture(t)
  const caseInsensitiveFs = await isCaseInsensitiveFsDir(musicDir)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
    directDb.prepare(`
      INSERT INTO tracks (path, title, artist, album, duration, format, added_at, modified_at)
      SELECT ?, title, artist, album, duration, format, added_at, modified_at FROM tracks WHERE path = ?
    `).run(trackPath, stalePath)
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, 3, 1)').run(stalePath)
  })

  const removed = await library.cleanupMissingTracks()
  assert.equal(removed, 1)
  const remaining = getStoredTrackPaths(userDataDir)
  assert.equal(remaining.length, 1)
  if (caseInsensitiveFs) {
    // The merge keeps the older row; its casing gets repaired by the folder's
    // next scan, not by cleanup.
    assert.deepEqual(remaining, [stalePath])
    assert.deepEqual(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]), [[stalePath, 3]])
  } else {
    // On a case-sensitive filesystem the stale path is simply missing.
    assert.deepEqual(remaining, [trackPath])
  }
})

test('casing repair works inside an outer library write transaction', async (t) => {
  const { userDataDir, musicDir, trackPath, stalePath } = await setupCasingRenameFixture(t)

  withDirectLibraryDb(userDataDir, (directDb) => {
    directDb.prepare('UPDATE tracks SET path = ? WHERE path = ?').run(stalePath, trackPath)
  })

  library.beginLibraryWriteTransaction()
  try {
    const rescan = await library.scanFolder(musicDir)
    assert.equal(rescan.added, 0)
    library.commitLibraryWriteTransaction()
  } catch (error) {
    library.rollbackLibraryWriteTransaction()
    throw error
  }
  assert.deepEqual(getStoredTrackPaths(userDataDir), [trackPath])
})

test('addLibraryFolder rejects a case-variant of an existing root when folding', async (t) => {
  const userDataDir = await setupEmptyLibrary(t)
  library.setFsPathCaseFoldingForTests(true)
  t.after(() => {
    library.setFsPathCaseFoldingForTests(null)
  })

  const musicDir = join(userDataDir, 'music')
  await mkdir(musicDir, { recursive: true })
  assert.ok(await library.addLibraryFolder(musicDir))
  assert.equal(await library.addLibraryFolder(join(userDataDir, 'Music')), null)
  assert.equal(library.getLibraryFolders().length, 1)
})

test('clearLyricsCacheMisses preserves cached lyric hits', async (t) => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Lyrics Cache Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({ path: 'subsonic://lyrics/hit', title: 'Hit', artist: 'Artist', album: 'Album' }),
    createRemoteTrack({ path: 'subsonic://lyrics/miss', title: 'Miss', artist: 'Artist', album: 'Album' })
  ])

  await library.upsertLyricsCache({
    trackPath: 'subsonic://lyrics/hit',
    metadataSignature: 'hit-signature',
    status: 'hit',
    source: 'lrclib',
    provider: 'lrclib',
    plainLyrics: 'Cached lyrics',
    syncedLyrics: null,
    syncedLines: []
  })
  await library.upsertLyricsCache({
    trackPath: 'subsonic://lyrics/miss',
    metadataSignature: 'miss-signature',
    status: 'not_found',
    source: 'xlrcdb',
    provider: 'xlrcdb',
    plainLyrics: null,
    syncedLyrics: null,
    syncedLines: []
  })

  await library.clearLyricsCacheMisses()

  assert.equal(library.getLyricsCache('subsonic://lyrics/hit', 'hit-signature')?.status, 'hit')
  assert.equal(library.getLyricsCache('subsonic://lyrics/miss', 'miss-signature'), null)
})

test('cached Enhanced LRC word timing keeps its LRC format', async (t) => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({
    name: 'Enhanced Lyrics Cache Source',
    base_url: 'https://music.example.test',
    username: 'tester',
    secret_encrypted: 'secret',
    enabled: 1,
    last_status: 'ok'
  })
  const trackPath = 'subsonic://lyrics/enhanced'
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({
      path: trackPath,
      title: 'Enhanced',
      artist: 'Artist',
      album: 'Album'
    })
  ])

  await library.upsertLyricsCache({
    trackPath,
    metadataSignature: 'enhanced-signature',
    status: 'hit',
    source: 'lrclib',
    provider: 'lrclib',
    plainLyrics: 'Hello world',
    syncedLyrics: '[00:10.00]<00:10.00>Hello <00:10.30>world',
    syncedLines: [
      {
        timestampMs: 10_000,
        text: 'Hello world',
        words: [
          { timestampMs: 10_000, text: 'Hello ' },
          { timestampMs: 10_300, text: 'world' }
        ]
      }
    ]
  })

  const cached = library.getLyricsCache(trackPath, 'enhanced-signature')
  assert.equal(cached?.format, 'lrc')
  assert.deepEqual(cached?.syncedLines[0]?.words, [
    { timestampMs: 10_000, text: 'Hello ' },
    { timestampMs: 10_300, text: 'world' }
  ])
})

// ── Listening stats transfer ─────────────────────────────

async function seedListeningSession(
  generation: string,
  options: {
    sessionKey: string
    trackPath: string
    startedAt: number
    listenedSeconds: number
    durationSeconds?: number
  }
): Promise<void> {
  await library.checkpointListeningSession({
    generation,
    sessionKey: options.sessionKey,
    segmentKey: `${options.sessionKey}-segment`,
    trackPath: options.trackPath,
    sourcePlaylistId: null,
    sessionStartedAt: options.startedAt,
    segmentStartedAt: options.startedAt,
    observedAt: options.startedAt + options.listenedSeconds * 1000,
    sessionListenedSeconds: options.listenedSeconds,
    segmentListenedSeconds: options.listenedSeconds,
    trackDurationSeconds: options.durationSeconds ?? 180,
    qualificationEligible: true,
    finalizeSegment: true,
    finalizeSession: true
  })
}

test('stats transfer round trips into the same library without changing anything', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4.5)
  await library.addFavoritePaths(['subsonic://1/split-a'])
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'round-trip',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 1_700_000_000_000,
    listenedSeconds: 60
  })

  const before = {
    playCount: library.getTrackByPath('subsonic://1/teen-1')?.play_count,
    lastPlayedAt: library.getTrackByPath('subsonic://1/teen-1')?.last_played_at,
    ratings: library.getTrackRatingEntries(),
    favorites: library.getFavorites().map((track) => track.path),
    dashboard: library.getListeningStatsDashboard({
      range: 'all',
      rankingMetric: 'plays',
      artistBrowseMode: 'canonical',
      now: 1_700_000_100_000
    })
  }

  const bundle = library.exportListeningStatsTransfer({ includeHistory: true })
  const result = await library.applyListeningStatsTransfer({
    counts: bundle.counts.encoded,
    history: bundle.history?.encoded
  })

  assert.equal(result.countsApplied, true)
  assert.equal(result.historyApplied, true)
  assert.equal(result.playCountsUpdated, 0, 'a same-library import should change no play counts')
  assert.equal(result.sessionsInserted, 0)
  assert.equal(result.sessionsMerged, 1)

  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, before.playCount)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.last_played_at, before.lastPlayedAt)
  assert.deepEqual(library.getTrackRatingEntries(), before.ratings)
  assert.deepEqual(library.getFavorites().map((track) => track.path), before.favorites)

  const after = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_700_000_100_000
  })
  assert.equal(after.summary.listenedSeconds, before.dashboard.summary.listenedSeconds)
  assert.equal(after.summary.qualifiedPlays, before.dashboard.summary.qualifiedPlays)
})

test('play counts from another install add to the local count', async (t) => {
  await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    tracks: [
      ['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', ''],
      ['', '', 'Teen Feature', 'Jane Remover feat. Venturing', 'Teen Week', '']
    ],
    origins: ['remote-install'],
    plays: [[0, 0, 25, 2_000_000], [1, 0, 4, 500]],
    ratings: [],
    favorites: []
  })

  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'local-play',
    trackPath: 'subsonic://1/teen-2',
    startedAt: 3_000_000,
    listenedSeconds: 60
  })
  const localTeen2 = library.getTrackByPath('subsonic://1/teen-2')
  assert.equal(localTeen2?.play_count, 1)

  const result = await library.applyListeningStatsTransfer({ counts: encoded })

  // teen-1 had no local plays, so it shows only the imported install's count.
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 25)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.last_played_at, 2_000_000)
  // teen-2 was played on both machines: 1 local + 4 remote.
  assert.equal(library.getTrackByPath('subsonic://1/teen-2')?.play_count, 5)
  // last_played_at is still a MAX, so the newer local timestamp survives.
  assert.equal(library.getTrackByPath('subsonic://1/teen-2')?.last_played_at, localTeen2?.last_played_at)
  assert.equal(result.playCountsUpdated, 2)
})

test('re-importing the same counts file does not inflate the totals', async (t) => {
  await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    origins: ['remote-install'],
    plays: [[0, 0, 25, 2_000_000]],
    ratings: [],
    favorites: []
  })

  await library.applyListeningStatsTransfer({ counts: encoded })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 25)

  // The same origin merges with MAX, so applying the file again is a no-op even though
  // counts from *different* origins would have added.
  const second = await library.applyListeningStatsTransfer({ counts: encoded })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 25)
  assert.equal(second.playCountsUpdated, 0)

  // A stale file reporting fewer plays than already recorded cannot lower the count.
  const stale = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    origins: ['remote-install'],
    plays: [[0, 0, 3, 1_000]],
    ratings: [],
    favorites: []
  })
  await library.applyListeningStatsTransfer({ counts: stale })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 25)
})

test('a local play after an import adds to the imported total', async (t) => {
  await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    origins: ['remote-install'],
    plays: [[0, 0, 10, 1_000]],
    ratings: [],
    favorites: []
  })
  await library.applyListeningStatsTransfer({ counts: encoded })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 10)

  // The local play lands on this install's own origin row, so it adds rather than
  // colliding with the imported one.
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'after-import',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 5_000_000,
    listenedSeconds: 60
  })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 11)

  // Re-exporting now carries both origins, so the other machine can take our play back.
  const bundle = library.exportListeningStatsTransfer()
  const payload = JSON.parse(bundle.counts.encoded) as { origins: string[] }
  assert.equal(payload.origins.length, 2)
  assert.ok(payload.origins.includes('remote-install'))
})

test('imported ratings apply only when newer than the local rating', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4)
  const localUpdatedAt = library.getTrackRatingEntries()
    .find((entry) => entry.track_path === 'subsonic://1/teen-1')?.updated_at ?? 0

  const encoded = JSON.stringify({
    v: 2,
    tracks: [
      ['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', ''],
      ['', '', 'Teen Feature', 'Jane Remover feat. Venturing', 'Teen Week', '']
    ],
    origins: [],
    plays: [],
    ratings: [[0, 1.5, localUpdatedAt - 1000], [1, 3.5, localUpdatedAt + 1000]],
    favorites: []
  })

  const result = await library.applyListeningStatsTransfer({ counts: encoded })
  const ratings = new Map(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]))

  assert.equal(ratings.get('subsonic://1/teen-1'), 4, 'the newer local rating should survive')
  assert.equal(ratings.get('subsonic://1/teen-2'), 3.5)
  assert.equal(result.ratingsKeptLocal, 1)
  assert.equal(result.ratingsApplied, 1)
})

test('imported favorites union with the earliest added_at and clear stale tombstones', async (t) => {
  await setupSeededLibrary(t)

  await library.addFavoritePaths(['subsonic://1/split-a'])
  // Unfavoriting writes a sync tombstone. Re-importing the favorite must clear it, or the
  // next LAN sync would replay the tombstone and delete it again.
  await library.removeFavorite('subsonic://1/split-a')

  const encoded = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Split A', 'Artist A', 'Split Release', '']],
    origins: [],
    plays: [],
    ratings: [],
    favorites: [[0, 1000]]
  })

  const result = await library.applyListeningStatsTransfer({ counts: encoded })

  assert.deepEqual(library.getFavorites().map((track) => track.path), ['subsonic://1/split-a'])
  assert.equal(result.favoritesAdded, 1)
  assert.equal(result.favoriteTombstonesCleared, 1)
  assert.equal(library.getSyncFavoritesState().tombstones.length, 0)

  // A second import keeps the earliest added_at rather than overwriting it.
  const laterEncoded = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Split A', 'Artist A', 'Split Release', '']],
    origins: [],
    plays: [],
    ratings: [],
    favorites: [[0, 9_000_000]]
  })
  await library.applyListeningStatsTransfer({ counts: laterEncoded })
  const favorite = library.getSyncFavoritesState().favorites[0]
  assert.equal(favorite.addedAt, 1000)
})

test('imported history lands under the local generation without touching play counts', async (t) => {
  await setupSeededLibrary(t)

  const generation = library.getListeningHistoryStatus().generation
  const encoded = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    sessions: [[0, 'foreign-session', 'subsonic', 180, 1_600_000_000_000, 1_600_000_180_000, 180, 1_600_000_015_000]],
    segments: [[0, 'foreign-segment', 1_600_000_000_000, 1_600_000_180_000, 1_600_000_180_000, 180]]
  })

  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 0)
  const result = await library.applyListeningStatsTransfer({ history: encoded })

  assert.equal(result.sessionsInserted, 1)
  assert.equal(result.segmentsInserted, 1)
  // Play counts are imported by the counts category, never replayed from qualified sessions.
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 0)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_600_000_300_000
  })
  assert.equal(dashboard.status.generation, generation)
  assert.equal(dashboard.summary.qualifiedPlays, 1)
  assert.equal(dashboard.summary.listenedSeconds, 180)
  assert.equal(dashboard.status.startedAt, 1_600_000_000_000)
})

test('history for a track missing from this library still imports and renders', async (t) => {
  await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Ghost Track', 'Ghost Artist', 'Ghost Album', 'Ghost Artist']],
    sessions: [[0, 'ghost-session', 'local', 200, 1_600_000_000_000, 1_600_000_200_000, 200, 1_600_000_015_000]],
    segments: [[0, 'ghost-segment', 1_600_000_000_000, 1_600_000_200_000, 1_600_000_200_000, 200]]
  })

  const result = await library.applyListeningStatsTransfer({ history: encoded })
  assert.equal(result.sessionsInserted, 1)
  assert.equal(result.identitiesUnmatched, 1)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_600_000_300_000
  })
  assert.equal(dashboard.summary.qualifiedPlays, 1)
  const ghost = dashboard.topTracks.find((entry) => entry.title === 'Ghost Track')
  assert.ok(ghost, 'the unmatched session should still rank')
  assert.equal(ghost?.available, false)
})

test('imported sessions drop local-only columns and rebuild the album identity key', async (t) => {
  const dir = await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', 'Jane Remover']],
    sessions: [[0, 'shape-session', 'subsonic', 180, 1_600_000_000_000, null, 180, null]],
    segments: []
  })
  await library.applyListeningStatsTransfer({ history: encoded })

  // Compare against what checkpointListeningSession writes for the same track.
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'native-session',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 1_700_000_000_000,
    listenedSeconds: 60
  })

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const imported = directDb
      .prepare('SELECT artwork_hash, source_playlist_id, album_identity_key FROM listening_sessions WHERE session_key = ?')
      .get('shape-session') as Record<string, unknown>
    const native = directDb
      .prepare('SELECT album_identity_key FROM listening_sessions WHERE session_key = ?')
      .get('native-session') as Record<string, unknown>

    assert.equal(imported.artwork_hash, null)
    assert.equal(imported.source_playlist_id, null)
    assert.equal(imported.album_identity_key, native.album_identity_key)
  } finally {
    directDb.close()
  }
})

test('importing the same history twice is idempotent', async (t) => {
  const dir = await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    sessions: [[0, 'twice-session', 'subsonic', 180, 1_600_000_000_000, 1_600_000_180_000, 180, 1_600_000_015_000]],
    segments: [[0, 'twice-segment', 1_600_000_000_000, 1_600_000_180_000, 1_600_000_180_000, 180]]
  })

  await library.applyListeningStatsTransfer({ history: encoded })
  const second = await library.applyListeningStatsTransfer({ history: encoded })

  assert.equal(second.sessionsInserted, 0)
  assert.equal(second.sessionsMerged, 1)

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const sessions = directDb.prepare('SELECT COUNT(*) AS count FROM listening_sessions').get() as { count: number }
    const segments = directDb.prepare('SELECT COUNT(*) AS count FROM listening_segments').get() as { count: number }
    assert.equal(sessions.count, 1)
    assert.equal(segments.count, 1)
  } finally {
    directDb.close()
  }
})

test('the history baseline moves back to cover imported listens', async (t) => {
  await setupSeededLibrary(t)

  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'local-recent',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 1_700_000_000_000,
    listenedSeconds: 60
  })
  assert.equal(library.getListeningHistoryStatus().startedAt, 1_700_000_000_000)

  const older = JSON.stringify({
    v: 2,
    historyStartedAt: 1_500_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Teen Feature', 'Jane Remover feat. Venturing', 'Teen Week', '']],
    sessions: [[0, 'older-session', 'subsonic', 180, 1_500_000_000_000, 1_500_000_180_000, 180, null]],
    segments: []
  })

  const result = await library.applyListeningStatsTransfer({ history: older })
  assert.equal(result.historyStartedAtMovedTo, 1_500_000_000_000)
  assert.equal(library.getListeningHistoryStatus().startedAt, 1_500_000_000_000)

  // A newer import must not push the baseline forward again.
  const newer = JSON.stringify({
    v: 2,
    historyStartedAt: 1_900_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Teen Feature', 'Jane Remover feat. Venturing', 'Teen Week', '']],
    sessions: [[0, 'newer-session', 'subsonic', 180, 1_900_000_000_000, null, 180, null]],
    segments: []
  })
  await library.applyListeningStatsTransfer({ history: newer })
  assert.equal(library.getListeningHistoryStatus().startedAt, 1_500_000_000_000)
})

test('history export honours the session budget and carries only surviving segments', async (t) => {
  await setupSeededLibrary(t)

  const generation = library.getListeningHistoryStatus().generation
  for (let index = 0; index < 5; index += 1) {
    await seedListeningSession(generation, {
      sessionKey: `budget-${index}`,
      trackPath: 'subsonic://1/teen-1',
      startedAt: 1_600_000_000_000 + index * 600_000,
      listenedSeconds: 60
    })
  }

  const bundle = library.exportListeningStatsTransfer({ includeHistory: true, maxSessions: 2 })
  assert.ok(bundle.history)
  assert.equal(bundle.history?.sessionCount, 2)
  assert.equal(bundle.history?.sessionsTotal, 5)
  assert.equal(bundle.history?.truncated, true)
  assert.equal(bundle.history?.segmentCount, 2)

  const payload = JSON.parse(bundle.history?.encoded ?? '{}') as {
    sessions: Array<[number, string]>
    segments: unknown[]
  }
  // Newest first: budget-4 and budget-3.
  assert.deepEqual(payload.sessions.map((session) => session[1]).sort(), ['budget-3', 'budget-4'])
  assert.equal(payload.segments.length, 2)
})

test('ratings and favorites for tracks missing from the library still export and re-import', async (t) => {
  const dir = await setupSeededLibrary(t)

  // Ratings and favorites deliberately outlive their track rows across a remote resync.
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    directDb.prepare('INSERT INTO track_ratings (track_path, rating, updated_at) VALUES (?, ?, ?)')
      .run('subsonic://1/vanished', 3.5, 1000)
    directDb.prepare('INSERT INTO favorites (track_path, added_at) VALUES (?, ?)')
      .run('subsonic://1/vanished', 2000)
  } finally {
    directDb.close()
  }

  const bundle = library.exportListeningStatsTransfer()
  const payload = JSON.parse(bundle.counts.encoded) as {
    tracks: StatsTransferTrackTuple[]
    ratings: Array<[number, number, number]>
  }

  // The row has no track to borrow metadata from, so its only identity is the path digest.
  // That is still worth carrying: if the track reappears on this machine later, the digest
  // re-attaches it. On another machine it simply cannot match, which is correct.
  const orphanIndex = payload.tracks.findIndex((tuple) => tuple[2] === '' && tuple[0] !== '')
  assert.ok(orphanIndex >= 0, 'the orphaned rating should still be exported')
  assert.deepEqual(payload.tracks[orphanIndex].slice(2), ['', '', '', ''])
  assert.ok(payload.ratings.some((rating) => rating[0] === orphanIndex))
  assert.equal(bundle.counts.encoded.includes('vanished'), false, 'the path itself must not leak')
})

test('a path digest re-attaches stats on the machine that produced them', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4)
  const exported = JSON.parse(library.exportListeningStatsTransfer().counts.encoded) as {
    tracks: StatsTransferTrackTuple[]
    ratings: Array<[number, number, number]>
  }
  const ratedIndex = exported.ratings[0][0]
  const [pathHash, pathFoldHash] = exported.tracks[ratedIndex]
  assert.ok(pathHash, 'a track with a real path should export a digest')

  await library.resetAllTrackRatings()
  assert.equal(library.getTrackRatingEntries().length, 0)

  // Metadata deliberately blanked: only the digest can resolve this row, which is the
  // same-machine fast path a backup restore relies on.
  const digestOnly = JSON.stringify({
    v: 2,
    tracks: [[pathHash, pathFoldHash, '', '', '', '']],
    origins: ['this-machine'],
    plays: [],
    ratings: [[0, 4.5, 9_000_000]],
    favorites: []
  })
  const result = await library.applyListeningStatsTransfer({ counts: digestOnly })

  assert.equal(result.identitiesMatched, 1)
  const ratings = new Map(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]))
  assert.equal(ratings.get('subsonic://1/teen-1'), 4.5)
})

test('a malformed payload is rejected before any write happens', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4)
  const before = library.getTrackRatingEntries()

  await assert.rejects(
    () => library.applyListeningStatsTransfer({ counts: '{"v":99,"tracks":[]}' }),
    /unsupported listening data version/i
  )
  await assert.rejects(
    () => library.applyListeningStatsTransfer({ counts: 'not json at all' }),
    /could not be read/i
  )

  assert.deepEqual(library.getTrackRatingEntries(), before)
})

test('the denormalized play count always equals the sum of its origin rows', async (t) => {
  const dir = await setupSeededLibrary(t)

  const encoded = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    origins: ['remote-install'],
    plays: [[0, 0, 9, 1000]],
    ratings: [],
    favorites: []
  })
  await library.applyListeningStatsTransfer({ counts: encoded })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 9)

  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'sum-check',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 5_000_000,
    listenedSeconds: 60
  })

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const summed = directDb
      .prepare('SELECT SUM(play_count) AS total FROM track_play_origins WHERE track_path = ?')
      .get('subsonic://1/teen-1') as { total: number }
    const stored = directDb
      .prepare('SELECT play_count FROM tracks WHERE path = ?')
      .get('subsonic://1/teen-1') as { play_count: number }

    assert.equal(summed.total, 10)
    assert.equal(stored.play_count, summed.total)
  } finally {
    directDb.close()
  }
})

test('stats transfer availability reports whether history exists', async (t) => {
  await setupSeededLibrary(t)

  assert.deepEqual(library.getListeningStatsTransferAvailability(), { hasHistory: false, sessionCount: 0 })
  assert.equal(library.exportListeningStatsTransfer({ includeHistory: true }).history?.sessionCount, 0)

  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'availability',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 1_600_000_000_000,
    listenedSeconds: 60
  })

  assert.deepEqual(library.getListeningStatsTransferAvailability(), { hasHistory: true, sessionCount: 1 })
})

test('counts and history resolve independently despite sharing index numbers', async (t) => {
  await setupSeededLibrary(t)

  // The two payloads carry separate track dictionaries, so index 0 means a different track
  // in each. Importing them together must not let one section's resolution leak into the other.
  const counts = JSON.stringify({
    v: 2,
    tracks: [['', '', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    origins: ['remote-install'],
    plays: [[0, 0, 11, 1000]],
    ratings: [],
    favorites: []
  })
  const history = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['', '', 'Split B', 'Artist B', 'Split Release', '']],
    sessions: [[0, 'cross-session', 'subsonic', 180, 1_600_000_000_000, 1_600_000_180_000, 180, 1_600_000_015_000]],
    segments: [[0, 'cross-segment', 1_600_000_000_000, 1_600_000_180_000, 1_600_000_180_000, 180]]
  })

  await library.applyListeningStatsTransfer({ counts, history })

  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 11)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_600_000_300_000
  })
  const ranked = dashboard.topTracks.find((entry) => entry.qualifiedPlays > 0)
  assert.equal(ranked?.title, 'Split B', 'the session must resolve to its own dictionary entry')
  assert.equal(ranked?.trackPath, 'subsonic://1/split-b')
  assert.equal(ranked?.available, true)
})

test('stats from a different machine resolve onto the local library by metadata', async (t) => {
  await setupSeededLibrary(t)

  // The realistic cross-machine case: the other install stored the same music under
  // completely different paths, so nothing matches on path and everything has to resolve
  // through the metadata tiers.
  const counts = JSON.stringify({
    v: 2,
    tracks: [
      ['deadbeefdeadbeef', 'cafebabecafebabe', 'Teen Intro', 'Jane Remover', 'Teen Week', ''],
      ['0123456789abcdef', 'fedcba9876543210', 'Split A', 'Artist A', 'Split Release', '']
    ],
    origins: ['other-machine'],
    plays: [[0, 0, 9, 2_000_000], [1, 0, 4, 2_100_000]],
    ratings: [[0, 5, 9_000_000]],
    favorites: [[1, 1_500_000]]
  })
  const history = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['deadbeefdeadbeef', 'cafebabecafebabe', 'Teen Intro', 'Jane Remover', 'Teen Week', '']],
    sessions: [[0, 'other-machine-session', 'local', 180, 1_600_000_000_000, 1_600_000_180_000, 180, 1_600_000_015_000]],
    segments: [[0, 'other-machine-segment', 1_600_000_000_000, 1_600_000_180_000, 1_600_000_180_000, 180]]
  })

  const result = await library.applyListeningStatsTransfer({ counts, history })

  // Path digests from another machine match nothing, yet every row still lands.
  assert.equal(result.identitiesUnmatched, 0)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 9)
  assert.equal(library.getTrackByPath('subsonic://1/split-a')?.play_count, 4)
  assert.deepEqual(library.getFavorites().map((track) => track.path), ['subsonic://1/split-a'])

  const ratings = new Map(library.getTrackRatingEntries().map((entry) => [entry.track_path, entry.rating]))
  assert.equal(ratings.get('subsonic://1/teen-1'), 5)

  // The session attaches to the real local track, not a synthetic unmatched placeholder.
  const dashboard = library.getListeningStatsDashboard({
    range: 'all',
    rankingMetric: 'plays',
    artistBrowseMode: 'canonical',
    now: 1_600_000_300_000
  })
  const ranked = dashboard.topTracks.find((entry) => entry.title === 'Teen Intro')
  assert.equal(ranked?.trackPath, 'subsonic://1/teen-1')
  assert.equal(ranked?.available, true)
})

test('an unmatched cross-machine session stores a synthetic id, never a path digest', async (t) => {
  const dir = await setupSeededLibrary(t)

  const history = JSON.stringify({
    v: 2,
    historyStartedAt: 1_600_000_000_000,
    sessionsTotal: 1,
    truncated: false,
    tracks: [['deadbeefdeadbeef', 'cafebabecafebabe', 'Foreign Song', 'Foreign Artist', 'Foreign Album', '']],
    sessions: [[0, 'foreign', 'local', 180, 1_600_000_000_000, null, 180, null]],
    segments: []
  })
  await library.applyListeningStatsTransfer({ history })

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const row = directDb
      .prepare('SELECT track_path, track_id FROM listening_sessions WHERE session_key = ?')
      .get('foreign') as { track_path: string; track_id: number | null }

    assert.equal(row.track_id, null)
    assert.ok(row.track_path.startsWith('astra-sync://unmatched/'))
    assert.equal(row.track_path.includes('deadbeefdeadbeef'), false)
  } finally {
    directDb.close()
  }
})

test('an exported settings payload contains no filesystem paths', async (t) => {
  await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4)
  await library.addFavoritePaths(['subsonic://1/split-a'])
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'privacy',
    trackPath: 'subsonic://1/teen-1',
    startedAt: 1_600_000_000_000,
    listenedSeconds: 60
  })

  const bundle = library.exportListeningStatsTransfer({ includeHistory: true })
  for (const encoded of [bundle.counts.encoded, bundle.history?.encoded ?? '']) {
    assert.equal(encoded.includes('subsonic://'), false, 'track paths must not be exported in the clear')
    assert.equal(encoded.includes('/teen-1'), false)
  }
})

// ── External listening imports ───────────────────────────

function buildImportFile(overrides: Record<string, unknown> = {}) {
  const base = 1_750_000_000_000
  return {
    kind: 'astra-listening-import' as const,
    formatVersion: 1 as const,
    source: 'lastfm',
    generator: 'test-converter',
    generatedAt: '2026-07-24T00:00:00.000Z',
    tracks: [['Teen Intro', 'Jane Remover', 'Teen Week', '']] as Array<[string, string, string, string]>,
    plays: [[0, 6, base]] as Array<[number, number, number | null]>,
    events: [
      [0, 'p1', base, base + 180_000, 180, true],
      [0, 'p2', base + 200_000, base + 380_000, 180, true]
    ] as Array<[number, string, number, number | null, number, boolean]>,
    ...overrides
  }
}

test('an external import lands on matched tracks and is attributed to its source', async (t) => {
  const dir = await setupSeededLibrary(t)

  const result = await library.applyExternalListeningImport(buildImportFile())
  assert.equal(result.identitiesMatched, 1)
  assert.equal(result.sessionsInserted, 2)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 6)

  const dashboard = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })
  assert.equal(dashboard.summary.qualifiedPlays, 2)
  assert.equal(dashboard.summary.listenedSeconds, 360)

  // Provenance is derived by Astra, never taken from the file.
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const session = directDb
      .prepare('SELECT source_type, session_key FROM listening_sessions LIMIT 1')
      .get() as { source_type: string; session_key: string }
    const origin = directDb
      .prepare('SELECT origin_id FROM track_play_origins WHERE track_path = ?')
      .get('subsonic://1/teen-1') as { origin_id: string }

    assert.equal(session.source_type, 'import:lastfm')
    assert.ok(session.session_key.startsWith('import:lastfm:'))
    assert.equal(origin.origin_id, 'import:lastfm')
  } finally {
    directDb.close()
  }
})

test('an import file cannot claim another install as the origin of its plays', async (t) => {
  const dir = await setupSeededLibrary(t)

  // Local listening first, so there is a real origin row that must not be touched.
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'genuine', trackPath: 'subsonic://1/teen-1',
    startedAt: 1_700_000_000_000, listenedSeconds: 60
  })
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 1)

  // The public format has no field for an origin id, so nothing a converter writes can
  // reach one. Play counts add rather than overwrite.
  await library.applyExternalListeningImport(buildImportFile({ plays: [[0, 6, 1_750_000_000_000]] }))
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 7)

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const origins = directDb
      .prepare('SELECT origin_id, play_count FROM track_play_origins WHERE track_path = ? ORDER BY origin_id')
      .all('subsonic://1/teen-1') as Array<{ origin_id: string; play_count: number }>
    assert.equal(origins.length, 2, 'local and imported plays stay in separate origin rows')
    assert.equal(origins.find((o) => o.origin_id === 'import:lastfm')?.play_count, 6)
    assert.equal(origins.find((o) => o.origin_id !== 'import:lastfm')?.play_count, 1)
  } finally {
    directDb.close()
  }
})

test('re-importing the same external file changes nothing', async (t) => {
  await setupSeededLibrary(t)

  await library.applyExternalListeningImport(buildImportFile())
  const first = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })

  const second = await library.applyExternalListeningImport(buildImportFile())
  const after = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })

  assert.equal(second.sessionsInserted, 0)
  assert.equal(second.sessionsMerged, 2)
  assert.equal(after.summary.listenedSeconds, first.summary.listenedSeconds)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 6)
})

test('external play counts sum when distinct source identities resolve to one local track', async (t) => {
  await setupSeededLibrary(t)

  const file = buildImportFile({
    tracks: [
      ['Teen Intro', 'Jane Remover', 'Edition A', ''],
      ['Teen Intro', 'Jane Remover', 'Edition B', '']
    ],
    plays: [
      [0, 5, 1_750_000_000_000],
      [1, 7, 1_750_100_000_000]
    ],
    events: []
  })

  await library.applyExternalListeningImport(file)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 12)
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.last_played_at, 1_750_100_000_000)

  await library.applyExternalListeningImport(file)
  assert.equal(
    library.getTrackByPath('subsonic://1/teen-1')?.play_count,
    12,
    'the summed source contribution must remain idempotent'
  )
})

test('skipping an unusable imported session does not shift segments onto a later session', async (t) => {
  const dir = await setupSeededLibrary(t)
  const base = 1_750_000_000_000

  const result = await library.applyExternalListeningImport(buildImportFile({
    tracks: [
      ['', 'Unknown Artist', '', ''],
      ['Teen Intro', 'Jane Remover', 'Teen Week', '']
    ],
    plays: [],
    events: [
      [0, 'skipped', base, base + 90_000, 90, true],
      [1, 'kept', base + 200_000, base + 380_000, 180, true]
    ]
  }))

  assert.equal(result.sessionsSkipped, 1)
  assert.equal(result.sessionsInserted, 1)
  assert.equal(result.segmentsInserted, 1)

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const rows = directDb.prepare(`
      SELECT s.session_key, seg.segment_key, seg.started_at, seg.listened_seconds
      FROM listening_sessions s
      INNER JOIN listening_segments seg ON seg.session_id = s.id
      WHERE s.source_type = 'import:lastfm'
    `).all() as Array<{
      session_key: string
      segment_key: string
      started_at: number
      listened_seconds: number
    }>

    assert.deepEqual(rows, [{
      session_key: 'import:lastfm:kept',
      segment_key: 'kept:s',
      started_at: base + 200_000,
      listened_seconds: 180
    }])
  } finally {
    directDb.close()
  }
})

test('external history conversion supports more than 125,000 listens', async (t) => {
  await setupSeededLibrary(t)
  const eventCount = 125_001
  const base = 1_750_000_000_000
  const events = Array.from({ length: eventCount }, (_, index) => (
    [0, `large-${index}`, base + index, base + index + 1, 0.001, false]
  )) as Array<[number, string, number, number, number, boolean]>

  const result = await library.applyExternalListeningImport(buildImportFile({
    tracks: [['', 'Unknown Artist', '', '']],
    plays: [],
    events
  }))

  assert.equal(result.sessionsSkipped, eventCount)
  assert.equal(result.sessionsInserted, 0)
})

test('imported sources are listed with their totals', async (t) => {
  await setupSeededLibrary(t)
  assert.deepEqual(library.getImportedListeningSources(), [])

  await library.applyExternalListeningImport(buildImportFile())
  const sources = library.getImportedListeningSources()

  assert.equal(sources.length, 1)
  assert.equal(sources[0].source, 'lastfm')
  assert.equal(sources[0].generator, 'test-converter')
  assert.equal(sources[0].sessionCount, 2)
  assert.equal(sources[0].playCount, 6)
  assert.equal(sources[0].trackCount, 1)
  assert.ok(sources[0].importedAt > 0)
})

test('removing an imported source leaves locally recorded listening intact', async (t) => {
  const dir = await setupSeededLibrary(t)

  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 4.5)
  await library.addFavoritePaths(['subsonic://1/teen-1'])
  const generation = library.getListeningHistoryStatus().generation
  await seedListeningSession(generation, {
    sessionKey: 'genuine', trackPath: 'subsonic://1/teen-1',
    startedAt: 1_700_000_000_000, listenedSeconds: 90
  })
  await library.applyExternalListeningImport(buildImportFile())
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 7)

  const removal = await library.removeImportedListeningSource('lastfm')
  assert.equal(removal.sessionsRemoved, 2)

  // The local play survives; the imported ones are gone.
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 1)
  assert.equal(
    library.getTrackRatingEntries().find((entry) => entry.track_path === 'subsonic://1/teen-1')?.rating,
    4.5
  )
  assert.deepEqual(library.getFavoritePaths(), ['subsonic://1/teen-1'])
  assert.deepEqual(library.getImportedListeningSources(), [])

  const dashboard = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })
  assert.equal(dashboard.summary.qualifiedPlays, 1)
  assert.equal(dashboard.summary.listenedSeconds, 90)

  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    const orphanSegments = directDb.prepare(`
      SELECT COUNT(*) AS count FROM listening_segments
      WHERE session_id NOT IN (SELECT id FROM listening_sessions)
    `).get() as { count: number }
    assert.equal(orphanSegments.count, 0, 'segments must not outlive their sessions')
  } finally {
    directDb.close()
  }
})

test('removing one source leaves other imported sources alone', async (t) => {
  await setupSeededLibrary(t)

  await library.applyExternalListeningImport(buildImportFile())
  await library.applyExternalListeningImport(buildImportFile({
    source: 'itunes',
    plays: [[0, 3, 1_750_000_000_000]],
    events: [[0, 'q1', 1_750_100_000_000, 1_750_100_180_000, 180, true]]
  }))
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 9)
  assert.equal(library.getImportedListeningSources().length, 2)

  await library.removeImportedListeningSource('lastfm')

  const remaining = library.getImportedListeningSources()
  assert.deepEqual(remaining.map((entry) => entry.source), ['itunes'])
  assert.equal(library.getTrackByPath('subsonic://1/teen-1')?.play_count, 3)
})

test('removing an unknown or malformed source is a no-op', async (t) => {
  await setupSeededLibrary(t)
  await library.applyExternalListeningImport(buildImportFile())

  assert.deepEqual(await library.removeImportedListeningSource('nope'), {
    source: 'nope', sessionsRemoved: 0, tracksAffected: 0
  })
  assert.deepEqual(await library.removeImportedListeningSource('NOT A SLUG'), {
    source: 'NOT A SLUG', sessionsRemoved: 0, tracksAffected: 0
  })
  assert.equal(library.getImportedListeningSources().length, 1)
})

test('an external listen for a track outside the library still records', async (t) => {
  await setupSeededLibrary(t)

  const result = await library.applyExternalListeningImport(buildImportFile({
    tracks: [['Unknown Song', 'Unknown Artist', 'Unknown Album', '']],
    plays: [],
    events: [[0, 'p1', 1_750_000_000_000, 1_750_000_180_000, 180, true]]
  }))

  assert.equal(result.identitiesUnmatched, 1)
  const dashboard = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })
  const ranked = dashboard.topTracks.find((entry) => entry.title === 'Unknown Song')
  assert.ok(ranked)
  assert.equal(ranked?.available, false)
})

test('an external listen can be recorded without counting as a play', async (t) => {
  await setupSeededLibrary(t)

  await library.applyExternalListeningImport(buildImportFile({
    plays: [],
    events: [[0, 'p1', 1_750_000_000_000, 1_750_000_180_000, 180, false]]
  }))

  const dashboard = library.getListeningStatsDashboard({
    range: 'all', rankingMetric: 'time', artistBrowseMode: 'canonical', now: 1_750_500_000_000
  })
  assert.equal(dashboard.summary.listenedSeconds, 180, 'time still counts')
  assert.equal(dashboard.summary.qualifiedPlays, 0, 'but it is not a play')
})

test('companion playlist pages use signed cursors, stable order, and no library paths', async (t) => {
  await setupSeededLibrary(t)
  const { CompanionApiLibrary } = await import('./companionApiLibrary.ts')
  const { CompanionApiReferenceSigner } = await import('./companionApiRefs.ts')
  const signer = new CompanionApiReferenceSigner(Buffer.alloc(32, 7))
  const api = new CompanionApiLibrary({ getSigner: () => signer,
    resolveArtworkByHash: async () => null, onLibraryEvent: () => {}, onRendererLibraryMutation: () => {} })
  // Start at a marker to keep this independent of seed fixture playlists.
  const marker = await library.createPlaylist('Marker')
  const normal = await library.createPlaylist('Night drive')
  await library.addToPlaylist(normal.id, library.getAllTracks().slice(0, 2).map((track) => track.path))
  const dynamic = await library.createDynamicPlaylist('Fresh finds', createDefaultDynamicPlaylistRules())
  const last = await library.createPlaylist('Quiet mornings')
  const first = api.listPlaylists(signer.create('playlist', marker.id), 2)!
  assert.deepEqual(first.items.map((item) => item.title), ['Night drive', 'Fresh finds'])
  assert.equal(first.items[0].trackCount, 2)
  assert.equal(first.items[1].trackCount, null)
  assert.equal(first.items[1].kind, 'dynamic')
  assert.equal(first.nextCursor, signer.create('playlist', dynamic.id))
  assert.equal(JSON.stringify(first).includes('track_path'), false)
  assert.equal(JSON.stringify(first).includes('/music/'), false)
  // Removing the cursor's playlist does not invalidate the next page.
  await library.deletePlaylist(dynamic.id)
  const second = api.listPlaylists(first.nextCursor, 2)!
  assert.deepEqual(second.items.map((item) => item.ref), [signer.create('playlist', last.id)])
  assert.equal(second.nextCursor, null)
  assert.equal(api.listPlaylists('forged', 2), null)
  assert.equal(api.listPlaylists(signer.create('track', normal.id), 2), null)
  assert.throws(() => library.getCompanionApiPlaylistPage(0, 500), /Invalid/)
})

test('nested dynamic groups keep favorites outside artist ORs through preview, storage, sync, and reopening', async (t) => {
  const sourceId = await setupDynamicPlaylistTextLibrary(t, [
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/a', title: 'A favorite', artist: 'Artist A' }),
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/b', title: 'B favorite', artist: 'Artist B' }),
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/c', title: 'C favorite', artist: 'Artist C' }),
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/a-no', title: 'A plain', artist: 'Artist A' }),
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/b-no', title: 'B plain', artist: 'Artist B' }),
    createRemoteTrack({ album: 'Group test', path: 'subsonic://groups/missing', title: '0 missing', artist: 'Artist B' })
  ])
  for (const key of ['a', 'b', 'c', 'missing']) await library.addFavorite(`subsonic://groups/${key}`)
  await library.markMissingSubsonicTracksUnavailable(sourceId, new Set(['a', 'b', 'c', 'a-no', 'b-no'].map((key) => `subsonic://groups/${key}`)))
  const artist = (value: string): DynamicPlaylistCondition => ({ kind: 'text', field: 'artist', operator: 'is', value })
  const rules: DynamicPlaylistRulesV2 = {
    ...createDefaultDynamicPlaylistRules(),
    filter: { kind: 'group', match: 'all', children: [
      { kind: 'exact', field: 'favorite', operator: 'is', value: true },
      { kind: 'group', match: 'any', children: [artist('Artist A'), artist('Artist B'), artist('Artist A')] }
    ] }
  }
  const expected = ['subsonic://groups/a', 'subsonic://groups/b']
  const playlist = await library.createDynamicPlaylist('Favorite artists', rules)
  assert.deepEqual(library.previewDynamicPlaylist(rules).tracks.map((track) => track.path), expected)
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), expected)
  assert.deepEqual(library.getDynamicPlaylistRules(playlist.id), rules)
  const limited = { ...rules, sort: { field: 'title' as const, direction: 'desc' as const }, limit: 1 }
  assert.deepEqual(library.previewDynamicPlaylist(limited).tracks.map((track) => track.path), [expected[1]])
  const rootAny: DynamicPlaylistRulesV2 = { ...rules, filter: { kind: 'group', match: 'any', children: [artist('Artist A'), artist('Artist B')] } }
  assert.equal(library.previewDynamicPlaylist(rootAny).track_count, 4)

  const result = library.replaceSyncedPlaylist({
    syncUid: 'grouped-mobile', name: 'From mobile', kind: 'dynamic',
    dynamicRules: serializeDynamicPlaylistRules(rules), createdAt: 1000, updatedAt: 2000, entries: null
  }, library.createTrackMetadataMatcher())
  assert.equal(result.status, 'created')
  const synced = library.getSyncPlaylistsState().playlists.find((entry) => entry.syncUid === 'grouped-mobile')!
  assert.deepEqual(normalizeDynamicPlaylistRules(JSON.parse(synced.dynamicRules!)), rules)
  const syncedId = library.getPlaylists().find((entry) => entry.name === 'From mobile')!.id
  assert.deepEqual(library.getPlaylistTracks(syncedId).map((track) => track.path), expected)
  library.closeDatabase()
  await library.initDatabase()
  assert.deepEqual(library.getDynamicPlaylistRules(playlist.id), rules)
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), expected)
  await library.removeFavorite(expected[1])
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map((track) => track.path), [expected[0]])
})

test('nested rating and favorite branches collect their joins without excluding other OR branches', async (t) => {
  await setupSeededLibrary(t)
  await library.setTrackRatingForPaths(['subsonic://1/teen-1'], 5)
  await library.addFavorite('subsonic://1/split-a')
  const rules: DynamicPlaylistRulesV2 = {
    ...createDefaultDynamicPlaylistRules(),
    filter: { kind: 'group', match: 'any', children: [
      { kind: 'group', match: 'all', children: [
        { kind: 'exact', field: 'rated', operator: 'is', value: true },
        { kind: 'numeric', field: 'rating', operator: 'gte', value: 4 }
      ] },
      { kind: 'group', match: 'all', children: [{ kind: 'exact', field: 'favorite', operator: 'is', value: true }] }
    ] },
    sort: { field: 'rating', direction: 'desc' }
  }
  assert.deepEqual(library.previewDynamicPlaylist(rules).tracks.map((track) => track.path), ['subsonic://1/teen-1', 'subsonic://1/split-a'])
})

test('invalid saved dynamic rules remain listed with zero tracks and throw when opened', async (t) => {
  const dir = await setupSeededLibrary(t)
  const playlist = await library.createDynamicPlaylist('Broken rules', createDefaultDynamicPlaylistRules())
  const other = await library.createPlaylist('Still visible')
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  directDb.prepare('UPDATE playlists SET dynamic_rules_json = ? WHERE id = ?').run('{"version":2,"filter":{"kind":"group","match":"xor","children":[]}}', playlist.id)
  directDb.close()
  const summaries = library.getPlaylists()
  assert.equal(summaries.find((entry) => entry.id === playlist.id)?.track_count, 0)
  assert.ok(summaries.some((entry) => entry.id === other.id))
  assert.throws(() => library.getPlaylistTracks(playlist.id), /Group match/)
  assert.throws(() => library.getDynamicPlaylistRules(playlist.id), /Group match/)
})

test('dynamic sync preflight reads grouped playlists without assigning missing sync identities', async (t) => {
  const dir = await setupSeededLibrary(t)
  const rules: DynamicPlaylistRulesV2 = {
    ...createDefaultDynamicPlaylistRules(),
    filter: { kind: 'group', match: 'any', children: [{ kind: 'exact', field: 'favorite', operator: 'is', value: true }] }
  }
  const playlist = await library.createDynamicPlaylist('Not synced yet', rules)
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  try {
    directDb.prepare('UPDATE playlists SET sync_uid = NULL WHERE id = ?').run(playlist.id)
    assert.deepEqual(library.getDynamicPlaylistSyncRules(), [{ kind: 'dynamic', dynamicRules: serializeDynamicPlaylistRules(rules) }])
    assert.deepEqual(directDb.prepare('SELECT sync_uid FROM playlists WHERE id = ?').get(playlist.id), { sync_uid: null })
  } finally { directDb.close() }
})

// Jump back in remembers the authored playback source, independently of track recents.
async function checkpointHomeSource(
  trackPath: string,
  sourceContext: import('../../types/playbackSource.ts').PlaybackSourceContext | null | undefined,
  observedAt: number,
  options: { sessionKey?: string; seconds?: number; duration?: number; completed?: boolean; sourcePlaylistId?: number } = {}
) {
  const seconds = options.seconds ?? 16
  return library.checkpointListeningSession({
    generation: library.getListeningHistoryStatus().generation,
    sessionKey: options.sessionKey ?? `home:${observedAt}`,
    segmentKey: 'segment', trackPath, sourceContext,
    sourcePlaylistId: options.sourcePlaylistId ?? (sourceContext?.type === 'playlist' ? sourceContext.playlistId : null),
    sessionStartedAt: observedAt - seconds * 1000,
    segmentStartedAt: observedAt - seconds * 1000,
    observedAt, sessionListenedSeconds: seconds, segmentListenedSeconds: seconds,
    trackDurationSeconds: options.duration ?? 180, qualificationEligible: true,
    finalizeSession: options.completed, completedNaturally: options.completed
  })
}

test('Home reuses release summaries but reflects favorites, metadata, plays, availability and rollbacks', async (t) => {
  const dir = await setupSeededLibrary(t)
  const path = 'subsonic://1/teen-1'
  // Virtual metadata editing is restricted to local-library tracks.
  withDirectLibraryDb(dir, (db) => db.prepare("UPDATE tracks SET source_type = 'local' WHERE path = ?").run(path))
  const builds: library.LibraryQueryDiagnostics[] = []
  library.setLibraryQueryDiagnosticsReporter((entry) => {
    if (entry.name === 'buildHomeReleaseSummaries') builds.push(entry)
  })
  t.after(() => library.setLibraryQueryDiagnosticsReporter(null))
  const first = library.getHomeDashboard()
  const teen = () => library.getHomeDashboard().newly_added_releases.find((release) => release.album === 'Teen Week')!
  assert.equal(teen().favorite_track_count, 0)
  library.getHomeDashboard({ rotation: 1, activeSource: { type: 'track', trackPath: path } })
  await library.setAppMeta('home_test_unrelated', '1')
  library.getHomeDashboard()
  assert.equal(builds.length, 1, 'rotation, source, and unrelated settings reuse the library summary')
  first.newly_added_releases[0].album = 'Mutated caller copy'
  assert.ok(library.getHomeDashboard().newly_added_releases.every((release) => release.album !== 'Mutated caller copy'))

  await library.addFavorite(path)
  assert.equal(teen().favorite_track_count, 1)
  await library.removeFavorite(path)
  assert.equal(teen().favorite_track_count, 0)
  await checkpointHomeSource(path, { type: 'track', trackPath: path }, 100_000)
  assert.equal(teen().play_count, 1)
  assert.equal(teen().last_played_at, 100_000)
  const edited = await library.saveMetadataEdits({ mode: 'virtual', trackPaths: [path], changes: { album: 'Home edited release' } })
  assert.equal(edited.succeeded, 1, JSON.stringify(edited.failures))
  assert.ok(library.getHomeDashboard().newly_added_releases.some((release) => release.album === 'Home edited release'))
  await library.setTrackAvailability(path, false, 'test')
  assert.ok(library.getHomeDashboard().newly_added_releases.every((release) => release.album !== 'Home edited release'))
  library.beginLibraryWriteTransaction()
  await library.setTrackAvailability(path, true, null, { persist: false })
  assert.ok(library.getHomeDashboard().newly_added_releases.some((release) => release.album === 'Home edited release'))
  library.rollbackLibraryWriteTransaction()
  assert.ok(library.getHomeDashboard().newly_added_releases.every((release) => release.album !== 'Home edited release'))
  withDirectLibraryDb(dir, (db) => db.prepare('UPDATE tracks SET is_available = 1 WHERE path = ?').run(path))
  assert.ok(library.getHomeDashboard().newly_added_releases.some((release) => release.album === 'Home edited release'),
    'commits from other database connections also invalidate summaries')
})

test('Home playlist cards summarize normal, Favorites and limited dynamic collections without hydration', async (t) => {
  const dir = await setupSeededLibrary(t)
  const a = 'subsonic://1/split-a'
  const b = 'subsonic://1/split-b'
  const playlist = await library.createPlaylist('Card summary')
  await library.addToPlaylist(playlist.id, [a, b])
  await library.addFavorite(a)
  await library.addFavorite(b)
  const dynamic = await library.createDynamicPlaylist('Limited', { ...createDefaultDynamicPlaylistRules(), limit: 1 })
  const dynamicTracks = library.getPlaylistTracks(dynamic.id)
  const queried: string[] = []
  library.setLibraryQueryDiagnosticsReporter((entry) => queried.push(entry.name))
  t.after(() => library.setLibraryQueryDiagnosticsReporter(null))
  await library.setAppMeta('home_test_invalidate_identity_snapshot', '1')
  const card = (id: number) => library.getHomeDashboard({ activeSource: { type: 'playlist', playlistId: id } }).active_source
  assert.equal(card(playlist.id)?.detail, '2 tracks')
  assert.equal(card(playlist.id)?.artwork_hash, 'shared-cover')
  assert.equal(card(-1)?.detail, '2 tracks')
  assert.equal(card(dynamic.id)?.detail, '1 track')
  assert.equal(card(dynamic.id)?.artwork_hash, dynamicTracks[0].artwork_hash)
  assert.equal(card(dynamic.id)?.subtitle, 'Dynamic playlist')
  assert.ok(!queried.includes('getDynamicPlaylistTracks'), 'cards must not hydrate dynamic collections')
  assert.ok(!queried.includes('rebuildTrackSnapshot'), 'cards must not require track identity hydration')
  await library.setTrackAvailability(a, false, 'test')
  assert.equal(card(playlist.id)?.detail, '2 tracks', 'normal counts include unavailable entries while any remain playable')
  await library.setTrackAvailability(b, false, 'test')
  assert.equal(card(playlist.id), null)
  assert.equal(card(-1), null)
  await library.setTrackAvailability(a, true, null)
  await library.renamePlaylist(playlist.id, 'Renamed card')
  assert.equal(card(playlist.id)?.title, 'Renamed card')
  withDirectLibraryDb(dir, (db) => {
    db.prepare('UPDATE playlists SET custom_cover_hash = ? WHERE id = ?').run('custom-cover', playlist.id)
    db.prepare('UPDATE playlists SET dynamic_rules_json = ? WHERE id = ?').run('{broken', dynamic.id)
  })
  assert.equal(card(playlist.id)?.artwork_hash, 'custom-cover')
  assert.equal(card(dynamic.id), null)
  await library.deletePlaylist(playlist.id)
  assert.equal(card(playlist.id), null)
})

test('Jump back in records only the playlist for its songs and retains independently chosen sources', async (t) => {
  await setupSeededLibrary(t)
  const a = 'subsonic://1/split-a'
  const b = 'subsonic://1/split-b'
  const playlist = await library.createPlaylist('Sheeno Mirin')
  await library.addToPlaylist(playlist.id, [a, b])
  const source = { type: 'playlist', playlistId: playlist.id } as const
  await checkpointHomeSource(a, source, 100_000)
  await checkpointHomeSource(b, source, 200_000)
  let home = library.getHomeDashboard()
  assert.deepEqual(home.recent_sources.map((entry) => entry.title), ['Sheeno Mirin'])
  assert.equal(library.getRecentlyPlayed(10).length, 2)
  assert.equal(home.recent_releases.length > 0, true)
  await checkpointHomeSource(a, { type: 'track', trackPath: a }, 300_000)
  const track = library.getTrackByPath(a)!
  await checkpointHomeSource(a, { type: 'album', album: track.album, albumArtist: track.artist, identityKey: track.album_identity_key }, 400_000)
  await checkpointHomeSource(b, source, 500_000)
  home = library.getHomeDashboard({ activeSource: source })
  assert.deepEqual(home.recent_sources.map((entry) => entry.source.type), ['playlist', 'album', 'track'])
  assert.equal(home.active_source?.title, 'Sheeno Mirin')
  assert.equal(home.recent_sources[2]?.last_played_at, 300_000)
  await checkpointHomeSource(a, null, 600_000)
  await checkpointHomeSource(a, undefined, 700_000)
  assert.deepEqual(library.getHomeDashboard().recent_sources, home.recent_sources, 'unattributed continuation and old clients cannot manufacture sources')
  await library.renamePlaylist(playlist.id, 'Renamed')
  assert.equal(library.getHomeDashboard().recent_sources[0]?.title, 'Renamed')
  await library.deletePlaylist(playlist.id)
  await checkpointHomeSource(a, source, 800_000)
  assert.deepEqual(library.getHomeDashboard().recent_sources.map((entry) => entry.source.type), ['album', 'track'])
})

test('Jump back in supports artist, genre, years, Favorites, and dynamic playlists', async (t) => {
  const dir = await setupSeededLibrary(t)
  const path = 'subsonic://1/split-a'
  withDirectLibraryDb(dir, (db) => db.prepare("UPDATE tracks SET genre = 'Electronic', genre_names_json = '[\"Electronic\"]' WHERE path = ?").run(path))
  // Reopen to rebuild metadata-derived indexes after the direct fixture edit.
  library.closeDatabase()
  await library.initDatabase()
  await library.addFavorite(path)
  const dynamic = await library.createDynamicPlaylist('All tracks', createDefaultDynamicPlaylistRules())
  const sources: import('../../types/playbackSource.ts').PlaybackSourceContext[] = [
    { type: 'artist', artist: 'artist a' }, { type: 'genre', genre: 'electronic' },
    { type: 'year', year: 2024 }, { type: 'playlist', playlistId: -1 }, { type: 'playlist', playlistId: dynamic.id }
  ]
  for (const [index, source] of sources.entries()) await checkpointHomeSource(path, source, 100_000 + index * 100_000)
  const home = library.getHomeDashboard()
  assert.equal(home.recent_sources.length, 5)
  assert.deepEqual(home.recent_sources.map((entry) => entry.title), ['All tracks', 'Favorites', '2024', 'Electronic', 'Artist A'])
  assert.equal(home.recent_sources[0]?.subtitle, 'Dynamic playlist')
  await library.upsertSubsonicTracks(1, [createRemoteTrack({ path: 'subsonic://1/unknown-year', title: 'Undated', artist: 'Undated Artist', album: 'Undated Album' })])
  const unknownTrack = library.getTracksByYear(null)[0]
  assert.ok(unknownTrack)
  await checkpointHomeSource(unknownTrack.path, { type: 'year', year: 'unknown' }, 700_000)
  assert.equal(library.getHomeDashboard().recent_sources[0]?.title, 'Unknown Year')
  const before = library.getHomeDashboard().recent_sources
  await library.clearDetailedListeningHistory()
  assert.deepEqual(library.getHomeDashboard().recent_sources, before)
  library.closeDatabase()
  await library.initDatabase()
  assert.deepEqual(library.getHomeDashboard().recent_sources, before)
})

test('Jump back in qualifies once, rejects short skips, and excludes missing or unavailable sources before limiting', async (t) => {
  const dir = await setupSeededLibrary(t)
  const path = 'subsonic://1/split-a'
  const source = { type: 'track', trackPath: path } as const
  await checkpointHomeSource(path, source, 100_000, { seconds: 14, sessionKey: 'qualifying' })
  assert.deepEqual(library.getHomeDashboard().recent_sources, [])
  await checkpointHomeSource(path, source, 102_000, { seconds: 16, sessionKey: 'qualifying' })
  await checkpointHomeSource(path, source, 110_000, { seconds: 24, sessionKey: 'qualifying' })
  assert.equal(library.getHomeDashboard().recent_sources[0]?.last_played_at, 102_000)
  await checkpointHomeSource(path, source, 200_000, { seconds: 5, duration: 5, completed: false })
  assert.equal(library.getHomeDashboard().recent_sources[0]?.last_played_at, 102_000)
  await checkpointHomeSource(path, source, 300_000, { seconds: 5, duration: 5, completed: true })
  assert.equal(library.getHomeDashboard().recent_sources[0]?.last_played_at, 300_000)
  withDirectLibraryDb(dir, (db) => {
    for (let id = 1000; id < 1080; id++) {
      db.prepare('INSERT INTO home_playback_sources (source_key, source_json, last_played_at) VALUES (?, ?, ?)')
        .run(`playlist:${id}`, JSON.stringify({ type: 'playlist', playlistId: id }), 500_000 + id)
    }
  })
  assert.equal(library.getHomeDashboard().recent_sources.length, 1)
  withDirectLibraryDb(dir, (db) => db.prepare('UPDATE tracks SET is_available = 0 WHERE path = ?').run(path))
  assert.deepEqual(library.getHomeDashboard().recent_sources, [])
})

test('Jump back in migrates only verified playlists once and survives track path repairs', async (t) => {
  const dir = await setupSeededLibrary(t)
  const path = 'subsonic://1/split-a'
  const playlist = await library.createPlaylist('Verified old playlist')
  await library.addToPlaylist(playlist.id, [path])
  await library.markPlaylistPlayed(playlist.id)
  await library.addRecentlyPlayed(path)
  library.closeDatabase()
  withDirectLibraryDb(dir, (db) => {
    db.prepare("DELETE FROM app_meta WHERE key = 'home_sources_migrated_v1'").run()
    db.prepare('DROP TABLE home_playback_sources').run()
  })
  await library.initDatabase()
  assert.deepEqual(library.getHomeDashboard().recent_sources.map((entry) => entry.source.type), ['playlist'])
  await checkpointHomeSource(path, { type: 'track', trackPath: path }, Date.now() + 1000)
  const original = library.getHomeDashboard().recent_sources
  library.closeDatabase()
  await library.initDatabase()
  assert.deepEqual(library.getHomeDashboard().recent_sources, original)
  withDirectLibraryDb(dir, (db) => db.prepare("UPDATE tracks SET path = ?, title = 'Updated title', artwork_hash = 'updated-cover' WHERE path = ?").run('subsonic://1/renamed', path))
  assert.equal(library.getHomeDashboard().recent_sources[0]?.title, 'Updated title')
  assert.equal(library.getHomeDashboard().recent_sources[0]?.artwork_hash, 'updated-cover')
  assert.equal(library.getHomeDashboard().recent_sources[0]?.source.type, 'track')
  assert.deepEqual(library.getHomeDashboard().recent_sources[0]?.source, { type: 'track', trackPath: 'subsonic://1/renamed' })
  await library.resetMappedFoldersData()
  assert.deepEqual(library.getHomeDashboard().recent_sources, [])
  library.closeDatabase()
  await library.initDatabase()
  assert.deepEqual(library.getHomeDashboard().recent_sources, [], 'reset must not reseed old playlist timestamps')
})

test('provider sync defaults off across accounts and persists baselines without altering favorites or half-star ratings', async (t) => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'One', base_url: 'https://one.test', username: 'user', secret_encrypted: 'test', enabled: 1 })
  const second = await library.createSubsonicSource({ name: 'Two', base_url: 'https://two.test', username: 'user', secret_encrypted: 'test', enabled: 1 })
  const ref = { provider: 'subsonic' as const, sourceId: source.id }
  const other = { provider: 'subsonic' as const, sourceId: second.id }
  const path = `subsonic://${source.id}/track/a`
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ path, source_track_id: 'a', title: 'Sync test', artist: 'Artist', album: 'Album' })])
  await library.addFavorite(path)
  await library.setTrackRatingForPaths([path], 4.5)
  assert.equal(library.getProviderSyncSetting(ref), null)
  assert.equal(library.getProviderSyncSetting(other), null)
  const tracks = library.getProviderSyncTracks(ref)
  assert.equal(tracks[0].favorite, true)
  assert.equal(tracks[0].rating, 4.5)
  assert.equal(library.getProviderSyncTracks(other).length, 0)
  await library.setProviderSyncSetting(ref, 'account-one', true)
  library.saveProviderSyncBaseline(ref, path, 'favorite', true)
  library.saveProviderSyncBaseline(ref, path, 'rating', null)
  await library.persistLibraryDatabase()
  library.closeDatabase()
  await library.initDatabase()
  assert.equal(library.getProviderSyncSetting(ref)?.enabled, 1)
  assert.equal(library.getProviderSyncSetting(other), null)
  assert.equal(library.getProviderSyncBaselines(ref).get(JSON.stringify([path, 'rating'])), null)
  await library.setProviderSyncSetting(ref, 'account-one', false)
  assert.equal(library.getProviderSyncBaselines(ref).size, 0)
  assert.equal(library.getProviderSyncTracks(ref)[0].rating, 4.5)
  assert.ok(library.getFavoritePaths().includes(path))
})

test('adding provider sync tables to an existing library does not opt in or modify user state', async (t) => {
  const dir = await setupEmptyLibrary(t)
  await library.addFavorite('/local/song.flac')
  await library.setTrackRatingForPaths(['/local/song.flac'], 3.5)
  library.closeDatabase()
  const legacy = new TestSqliteDatabase(join(dir, 'library.db'))
  legacy.prepare('DROP TABLE provider_state_sync').run()
  legacy.prepare('DROP TABLE provider_state_baselines').run()
  legacy.close()
  await library.initDatabase()
  assert.equal(library.getProviderSyncSetting({ provider: 'jellyfin', sourceId: 1 }), null)
  assert.deepEqual(library.getFavoritePaths(), ['/local/song.flac'])
  assert.equal(library.getTrackRatingEntries()[0].rating, 3.5)
})

test('Subsonic ID changes recover old rows without losing favorites, ratings, playlists or history', async t => {
  const dir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://test.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const oldPath = `subsonic://${source.id}/track/old`
  const newPath = `subsonic://${source.id}/track/new`
  const metadata = { source_path: 'Artist/Album/song.flac', title: 'Song', artist: 'Artist', album: 'Album' }
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ ...metadata, path: oldPath, source_track_id: 'old' })])
  await library.addFavorite(oldPath)
  await library.setTrackRatingForPaths([oldPath], 4.5)
  const playlist = await library.createPlaylist('Saved occurrences')
  await library.addToPlaylist(playlist.id, [oldPath])
  await seedListeningSession(library.getListeningHistoryStatus().generation, {
    sessionKey: 'before-id-change', trackPath: oldPath, startedAt: Date.now() - 200_000, listenedSeconds: 150
  })
  const before = library.getTrackByPath(oldPath)!
  const ref = { provider: 'subsonic' as const, sourceId: source.id }
  await library.setProviderSyncSetting(ref, 'account', true)
  library.saveProviderSyncBaseline(ref, oldPath, 'favorite', true)
  withDirectLibraryDb(dir, db => {
    db.prepare('INSERT INTO track_metadata_overrides (track_path, title, updated_at) VALUES (?, ?, ?)').run(oldPath, 'Custom title', 1)
  })
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ ...metadata, path: newPath, source_track_id: 'new' })])
  library.saveProviderSyncBaseline(ref, newPath, 'favorite', false)
  assert.equal(await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['new'])), 0)
  assert.ok(!library.getTrackByPath(oldPath))
  const recovered = library.getTrackByPath(newPath)!
  assert.equal(recovered.is_available, 1)
  assert.equal(recovered.title, 'Custom title')
  assert.equal(recovered.added_at, before.added_at)
  assert.equal(recovered.play_count, before.play_count)
  assert.deepEqual(library.getFavoritePaths(), [newPath])
  assert.equal(library.getTrackRatingEntries()[0].track_path, newPath)
  assert.equal(library.getTrackRatingEntries()[0].rating, 4.5)
  assert.deepEqual(library.getPlaylistTracks(playlist.id).map(track => track.path), [newPath])
  assert.equal(library.getProviderSyncBaselines(ref).size, 0)
  const stored = withDirectLibraryDb(dir, db => ({
    session: db.prepare('SELECT track_id, track_path FROM listening_sessions WHERE session_key = ?').get('before-id-change'),
    fkErrors: db.prepare('PRAGMA foreign_key_check').all()
  }))
  assert.deepEqual(stored.session, { track_id: recovered.id, track_path: newPath })
  assert.deepEqual(stored.fkErrors, [])
  assert.equal(await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['new'])), 0)
  assert.equal(library.getTrackByPath(newPath)?.play_count, before.play_count)
})

test('Subsonic ID recovery leaves ambiguous copies, other servers and genuinely missing files alone', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'One', base_url: 'https://one.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const other = await library.createSubsonicSource({ name: 'Two', base_url: 'https://two.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const row = (id: string, sourceId = source.id, duration = 180) => createRemoteTrack({
    path: `subsonic://${sourceId}/track/${id}`, source_track_id: id, source_path: 'same.flac', title: 'Song', artist: 'Artist', album: 'Album', duration
  })
  await library.upsertSubsonicTracks(source.id, [row('old'), row('a'), row('b')])
  await library.upsertSubsonicTracks(other.id, [row('other', other.id)])
  await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['a', 'b']))
  assert.equal(library.getTrackByPath(row('old').path)?.is_available, 0)
  assert.equal(library.getTrackByPath(row('other', other.id).path)?.is_available, 1)
  // A virtual server path can name different recordings. Duration disambiguates.
  await library.upsertSubsonicTracks(source.id, [row('b', source.id, 250)])
  await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['a', 'b']))
  assert.ok(!library.getTrackByPath(row('old').path))
  assert.equal(library.getTrackByPath(row('b').path)?.is_available, 1)
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ ...row('missing'), source_path: 'different.flac' })])
  await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['a', 'b']))
  assert.equal(library.getTrackByPath(row('missing').path)?.is_available, 0)
  await library.markMissingSubsonicTracksUnavailable(other.id, new Set())
  assert.equal(library.getTrackByPath(row('other', other.id).path)?.is_available, 0)
})

test('local favorites reconcile and sync through unique matches on enabled servers, including removals', async t => {
  const dir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'One', base_url: 'https://one.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const other = await library.createSubsonicSource({ name: 'Two', base_url: 'https://two.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const localPath = '/music/song.flac'
  withDirectLibraryDb(dir, db => db.prepare(`INSERT INTO tracks
    (path,title,artist,album,duration,format,source_type,is_available,added_at,modified_at)
    VALUES (?, 'Song', 'Artist', 'Album', 180.75, 'flac', 'local', 1, 1, 1)`).run(localPath))
  const path = `subsonic://${source.id}/track/a`
  const otherPath = `subsonic://${other.id}/track/a`
  for (const [id, trackPath] of [[source.id, path], [other.id, otherPath]] as const) {
    await library.upsertSubsonicTracks(id, [createRemoteTrack({ path: trackPath, source_track_id: 'a', title: 'Song', artist: 'Artist', album: 'Album' })])
  }
  await library.addFavorite(localPath)
  await library.setTrackRatingForPaths([localPath], 4.5)
  const ref = { provider: 'subsonic' as const, sourceId: source.id }
  assert.deepEqual(library.getProviderFavoritePaths(path), [path, localPath])
  assert.equal(library.getProviderFavoriteTargets(localPath).length, 2)
  const server: ProviderUserState = { favorite: false, rating: null }
  const writes: ProviderSyncValue[] = []
  const service = new ProviderStateSync({
    sources: () => [ref, { provider: 'subsonic', sourceId: other.id }], fingerprint: () => 'account',
    setting: library.getProviderSyncSetting, setSetting: library.setProviderSyncSetting,
    tracks: library.getProviderSyncTracks, track: (ref, path) => library.getProviderSyncTracks(ref, path)[0],
    baselines: library.getProviderSyncBaselines, saveBaseline: library.saveProviderSyncBaseline,
    persist: library.persistLibraryDatabase, changed: () => {},
    client: async ref => {
      assert.equal(ref.sourceId, source.id, 'the opted-out server must receive no requests')
      return {
        read: async () => new Map([['a', { ...server }]]),
        write: async (_id, field, value) => { assert.equal(field, 'favorite'); writes.push(value); server.favorite = value as boolean }
      }
    },
    applyLocal: async (path, field, value) => {
      assert.equal(field, 'favorite')
      for (const linkedPath of library.getProviderFavoritePaths(path)) {
        if (value) await library.addFavorite(linkedPath)
        else await library.removeFavorite(linkedPath)
      }
    }
  })
  const review = await service.review(ref)
  assert.equal(review.differences.length, 1)
  assert.equal(review.differences[0].local, true)
  assert.equal(review.differences[0].server, false)
  assert.deepEqual(library.getFavoritePaths(), [localPath], 'comparison must not mutate either copy')
  await service.apply(review.token, { [review.differences[0].key]: 'local' })
  assert.equal(server.favorite, true)
  assert.deepEqual(new Set(library.getFavoritePaths()), new Set([path, localPath]))
  assert.equal(library.getFavoritePaths().includes(otherPath), false)
  await service.edit(ref, path, 'favorite', false)
  assert.equal(server.favorite, false)
  assert.deepEqual(library.getFavoritePaths(), [])
  server.favorite = true
  await service.refresh(ref)
  assert.deepEqual(new Set(library.getFavoritePaths()), new Set([path, localPath]))
  await library.removeFavorite(localPath)
  await service.refresh(ref)
  assert.equal(server.favorite, false, 'a changed local copy must not be resurrected by the old server-copy favorite')
  assert.deepEqual(library.getFavoritePaths(), [])
  assert.equal(library.getTrackRatingEntries()[0].rating, 4.5, 'local ratings are not coerced into server whole stars')
  assert.deepEqual(writes, [true, false, false])
  await service.disable(ref)
  await library.addFavorite(localPath)
  await service.refresh(ref)
  assert.deepEqual(writes, [true, false, false])
  assert.deepEqual(library.getFavoritePaths(), [localPath])
})

/** Real temporary SQLite + sync coordinator, with entirely in-memory servers. */
async function setupProviderMutationAudit(t: test.TestContext) {
  await setupEmptyLibrary(t)
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network access is forbidden in the synthetic sync audit') })
  const targets: { ref: ProviderSyncRef; path: string; title: string; optedIn: boolean;
    server: ProviderUserState; available: boolean; reads: number }[] = []
  for (const provider of ['subsonic', 'jellyfin', 'plex'] as const) {
    for (const optedIn of [true, false]) {
      const name = `${provider}-${optedIn ? 'on' : 'off'}`
      const input = { name, base_url: `https://${name}.invalid`, username: 'fixture', secret_encrypted: 'fixture', enabled: 1 }
      const source = provider === 'plex'
        ? await library.savePlexSource({ ...input, account_id: 'fixture', server_id: name, library_id: '1', library_name: 'Music' })
        : provider === 'jellyfin' ? await library.createJellyfinSource(input) : await library.createSubsonicSource(input)
      const path = provider === 'subsonic' ? `subsonic://${source.id}/track/123` : `${provider}://${source.id}/123`
      const row = createRemoteTrack({ path, source_track_id: '123', title: name, artist: 'Fixture Artist', album: 'Fixture Album' })
      if (provider === 'plex') await library.upsertPlexTracks(source.id, [row])
      else if (provider === 'jellyfin') await library.upsertJellyfinTracks(source.id, [row])
      else await library.upsertSubsonicTracks(source.id, [row])
      targets.push({ ref: { provider, sourceId: source.id }, path, title: name, optedIn,
        server: { favorite: false, rating: null }, available: true, reads: 0 })
    }
  }
  const writes: { path: string; field: ProviderSyncField; value: ProviderSyncValue }[] = []
  const service = new ProviderStateSync({
    sources: () => targets.map(target => target.ref), fingerprint: ref => `${ref.provider}:${ref.sourceId}:fixture`,
    setting: library.getProviderSyncSetting, setSetting: library.setProviderSyncSetting,
    tracks: library.getProviderSyncTracks, track: (ref, path) => library.getProviderSyncTracks(ref, path)[0],
    baselines: library.getProviderSyncBaselines, saveBaseline: library.saveProviderSyncBaseline,
    persist: library.persistLibraryDatabase, changed: () => {},
    applyLocal: async (path, field, value) => {
      if (field === 'rating') await library.setTrackRatingForPaths([path], value as number | null)
      else for (const linked of library.getProviderFavoritePaths(path)) {
        if (value) await library.addFavorite(linked)
        else await library.removeFavorite(linked)
      }
    },
    client: async ref => {
      const target = targets.find(target => target.ref.provider === ref.provider && target.ref.sourceId === ref.sourceId)!
      assert.equal(target.optedIn, true, 'opted-out servers must receive no requests')
      return {
        read: async ids => {
          target.reads++
          assert.ok(!ids || ids.every(id => id === '123'))
          return new Map(target.available ? [['123', { ...target.server }]] : [])
        },
        write: async (id, field, value) => {
          assert.equal(id, '123')
          writes.push({ path: target.path, field, value })
          if (field === 'favorite') target.server.favorite = value as boolean
          else target.server.rating = value as number | null
        }
      }
    }
  })
  t.after(() => service.close())
  const enable = async () => {
    for (const target of targets.filter(target => target.optedIn)) {
      const review = await service.review(target.ref)
      await service.apply(review.token, Object.fromEntries(review.differences.map(row => [row.key, 'server'])))
    }
  }
  const refresh = async () => { for (const target of targets) await service.refresh(target.ref) }
  const imported = (rating: (provider: ProviderSyncRef['provider']) => number) => JSON.stringify({
    v: 2, origins: [], plays: [],
    tracks: targets.map(target => ['', '', target.title, 'Fixture Artist', 'Fixture Album', '']),
    ratings: targets.map((target, i) => [i, rating(target.ref.provider), Date.now() + 1000]),
    favorites: targets.map((_, i) => [i, 1000])
  })
  return { targets, writes, service, enable, refresh, imported }
}

test('synthetic sync audit: stats imports honor each server opt-in and field support without echoing changes', async t => {
  const f = await setupProviderMutationAudit(t)
  await f.enable()
  const encoded = f.imported(provider => provider === 'subsonic' ? 4 : 4.5)
  const result = await library.applyListeningStatsTransfer({ counts: encoded })
  assert.equal(result.ratingsApplied, 6)
  assert.equal(result.favoritesAdded, 6)
  assert.deepEqual(f.writes, [], 'import is local; the regular refresh detects its changes')
  await f.refresh()
  assert.equal(f.writes.length, 4, 'Subsonic favorite/rating, Jellyfin favorite, Plex rating')
  for (const target of f.targets) {
    assert.equal(target.server.favorite, target.optedIn && target.ref.provider !== 'plex')
    assert.equal(target.server.rating, target.optedIn && target.ref.provider !== 'jellyfin'
      ? target.ref.provider === 'subsonic' ? 4 : 4.5 : null)
    if (!target.optedIn) assert.equal(target.reads, 0)
  }
  assert.equal(library.getFavoritePaths().length, 6, 'unsupported Plex favorites stay local')
  assert.equal(library.getTrackRatingEntries().length, 6, 'unsupported Jellyfin ratings stay local')
  library.closeDatabase()
  await library.initDatabase()
  await library.applyListeningStatsTransfer({ counts: encoded })
  await f.refresh()
  assert.equal(f.writes.length, 4, 'persisted baselines and repeated import prevent duplicate writes')
  for (const target of f.targets.filter(target => target.optedIn)) {
    if (target.ref.provider === 'jellyfin') target.server.favorite = false
    else target.server.rating = 2
  }
  await f.refresh()
  await f.refresh()
  assert.equal(f.writes.length, 4, 'incoming server changes must not echo back as outgoing edits')
  for (const target of f.targets.filter(target => target.optedIn)) {
    const state = library.getProviderSyncTracks(target.ref)[0]
    if (target.ref.provider === 'jellyfin') assert.equal(state.favorite, false)
    else assert.equal(state.rating, 2)
  }
})

for (const conflict of [false, true]) test(`synthetic sync audit: global rating reset ${conflict ? 'preserves concurrent server edits' : 'clears only opted-in supported server ratings'}`, async t => {
  const f = await setupProviderMutationAudit(t)
  for (const target of f.targets) {
    target.server.rating = target.ref.provider === 'subsonic' ? 4 : 4.5
    await library.setTrackRatingForPaths([target.path], target.server.rating)
    await library.addFavorite(target.path)
    target.server.favorite = true
  }
  await library.setTrackRatingForPaths(['/fixture/local.flac'], 3.5)
  await f.enable()
  if (conflict) f.targets.find(target => target.optedIn && target.ref.provider === 'subsonic')!.server.rating = 5
  const favoritePaths = library.getFavoritePaths()
  assert.equal(await library.resetAllTrackRatings(), 7)
  await f.refresh()
  assert.deepEqual(library.getTrackRatingEntries(), [])
  assert.deepEqual(library.getFavoritePaths(), favoritePaths)
  assert.equal(f.writes.length, conflict ? 1 : 2)
  assert.ok(f.writes.every(write => write.field === 'rating' && write.value === null))
  for (const target of f.targets) {
    const conflicting = conflict && target.optedIn && target.ref.provider === 'subsonic'
    assert.equal(target.server.rating, conflicting ? 5 : target.optedIn && target.ref.provider !== 'jellyfin'
      ? null : target.ref.provider === 'subsonic' ? 4 : 4.5)
    assert.equal(f.service.status().find(status => status.provider === target.ref.provider && status.sourceId === target.ref.sourceId)!.conflicts,
      conflicting ? 1 : 0)
    if (!target.optedIn) assert.equal(target.reads, 0)
  }
  await f.refresh()
  assert.equal(f.writes.length, conflict ? 1 : 2, 'a reset is acknowledged once')
})

test('synthetic sync audit: imported half-stars, missing tracks and disabling sync do not cause silent writes', async t => {
  const f = await setupProviderMutationAudit(t)
  await f.enable()
  const navi = f.targets.find(target => target.optedIn && target.ref.provider === 'subsonic')!
  const plex = f.targets.find(target => target.optedIn && target.ref.provider === 'plex')!
  const jelly = f.targets.find(target => target.optedIn && target.ref.provider === 'jellyfin')!
  await library.applyListeningStatsTransfer({ counts: f.imported(() => 4.5) })
  plex.available = false
  await f.service.disable(jelly.ref)
  const jellyReads = jelly.reads
  await f.refresh()
  assert.deepEqual(f.writes, [{ path: navi.path, field: 'favorite', value: true }])
  assert.equal(navi.server.rating, null, 'Subsonic must not silently round an imported half-star')
  assert.equal(library.getProviderSyncTracks(navi.ref)[0].rating, 4.5)
  assert.equal(f.service.status().find(status => status.provider === 'subsonic' && status.sourceId === navi.ref.sourceId)!.conflicts, 1)
  assert.equal(library.getProviderSyncTracks(plex.ref)[0].rating, 4.5, 'missing server tracks must not clear imported values')
  assert.deepEqual(plex.server, { favorite: false, rating: null })
  assert.equal(jelly.reads, jellyReads, 'disabling before refresh prevents import from reaching that server')
  assert.deepEqual(jelly.server, { favorite: false, rating: null })
})

test('synthetic sync audit: importing a local-file favorite updates unique matches only on enabled servers', async t => {
  const dir = await setupEmptyLibrary(t)
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network access is forbidden in the synthetic sync audit') })
  const localPath = '/fixture/local-song.flac'
  withDirectLibraryDb(dir, db => db.prepare(`INSERT INTO tracks
    (path,title,artist,album,duration,format,source_type,is_available,added_at,modified_at)
    VALUES (?, 'Song', 'Artist', 'Album', 180, 'flac', 'local', 1, 1, 1)`).run(localPath))
  const sources: ProviderSyncRef[] = []
  for (const name of ['On', 'Off']) {
    const source = await library.createSubsonicSource({ name, base_url: `https://${name.toLowerCase()}.invalid`, username: 'fixture', secret_encrypted: 'fixture', enabled: 1 })
    await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ path: `subsonic://${source.id}/track/a`, source_track_id: 'a', title: 'Song', artist: 'Artist', album: 'Album' })])
    sources.push({ provider: 'subsonic' as const, sourceId: source.id })
  }
  const writes: ProviderSyncValue[] = []
  let favorite = false
  const service = new ProviderStateSync({ sources: () => sources, fingerprint: () => 'fixture',
    setting: library.getProviderSyncSetting, setSetting: library.setProviderSyncSetting,
    tracks: library.getProviderSyncTracks, track: (ref, path) => library.getProviderSyncTracks(ref, path)[0],
    baselines: library.getProviderSyncBaselines, saveBaseline: library.saveProviderSyncBaseline,
    persist: library.persistLibraryDatabase, changed: () => {},
    applyLocal: async (path, field, value) => {
      assert.equal(field, 'favorite')
      for (const linked of library.getProviderFavoritePaths(path)) {
        if (value) await library.addFavorite(linked)
        else await library.removeFavorite(linked)
      }
    },
    client: async ref => {
      assert.deepEqual(ref, sources[0], 'opted-out matches receive no requests')
      return { read: async () => new Map([['a', { favorite, rating: null }]]),
        write: async (_id, field, value) => { assert.equal(field, 'favorite'); favorite = value as boolean; writes.push(value) } }
    }
  })
  t.after(() => service.close())
  const review = await service.review(sources[0])
  await service.apply(review.token, {})
  const hash = createHash('sha256').update(localPath).digest('hex').slice(0, 16)
  const result = await library.applyListeningStatsTransfer({ counts: JSON.stringify({ v: 2,
    tracks: [[hash, '', 'Song', 'Artist', 'Album', '']], origins: [], plays: [], ratings: [[0, 4.5, 1000]], favorites: [[0, 1000]] }) })
  assert.equal(result.favoritesAdded, 1)
  for (const ref of sources) await service.refresh(ref)
  assert.deepEqual(writes, [true])
  assert.deepEqual(new Set(library.getFavoritePaths()), new Set([localPath, `subsonic://${sources[0].sourceId}/track/a`]))
  assert.equal(library.getTrackRatingEntries().find(entry => entry.track_path === localPath)!.rating, 4.5)
  assert.equal(library.getProviderSyncTracks(sources[0])[0].rating, null, 'local-file ratings remain independent')
})

for (const provider of ['subsonic', 'jellyfin', 'plex'] as const) {
  test(`disabled source visibility: ${provider} hides browsing without losing stored state`, async t => {
    const dir = await setupEmptyLibrary(t)
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Live network forbidden in visibility tests') })
    const input = { name: 'Remote', base_url: 'https://test.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 }
    const source = provider === 'plex'
      ? await library.savePlexSource({ ...input, account_id: 'account', server_id: 'server', library_id: '1', library_name: 'Music' })
      : provider === 'jellyfin' ? await library.createJellyfinSource(input) : await library.createSubsonicSource(input)
    const update = async (enabled: number) => {
      if (provider === 'plex') await library.updatePlexSource(source.id, { enabled })
      else if (provider === 'jellyfin') await library.updateJellyfinSource(source.id, { enabled })
      else await library.updateSubsonicSource(source.id, { enabled })
    }
    const localPath = '/fixture/local.flac'
    withDirectLibraryDb(dir, db => db.prepare(`INSERT INTO tracks
      (path,title,artist,album,duration,format,source_type,is_available,added_at,modified_at)
      VALUES (?, 'Local song', 'Local artist', 'Local album', 180, 'flac', 'local', 1, 1, 1)`).run(localPath))
    const path = `${provider}://${source.id}/${provider === 'subsonic' ? 'track/' : ''}123`
    const remote = createRemoteTrack({ path, source_track_id: '123', title: 'Remote song', artist: 'Remote artist',
      album: 'Remote album', genre: 'Remote genre', year: 2024 })
    if (provider === 'plex') await library.upsertPlexTracks(source.id, [remote])
    else if (provider === 'jellyfin') await library.upsertJellyfinTracks(source.id, [remote])
    else await library.upsertSubsonicTracks(source.id, [remote])
    await library.addFavorite(path)
    await library.addRecentlyPlayed(path)
    await library.setTrackRatingForPaths([path], 4)
    const manual = await library.createPlaylist('Keep entries')
    await library.addToPlaylist(manual.id, [path, localPath, path])
    const dynamic = await library.createDynamicPlaylist('Visible songs', createDefaultDynamicPlaylistRules())
    const ref = { provider, sourceId: source.id }
    await library.setRemotePlaylistsEnabled(ref, true)
    await library.applyRemotePlaylists(ref, [{ id: 'mix', name: 'Server list', writable: true, tracks: [{ path }] }])
    const serverPlaylist = library.getPlaylists().find(playlist => playlist.remote)!

    assert.equal(library.getTrackPage({ limit: 1 }).total, 2)
    assert.equal(library.getHomeDashboard().newly_added_releases.some(album => album.album === 'Remote album'), true)
    assert.equal(library.getAllTracks().length, 2)

    // An offline source stays browsable with its existing unavailable row.
    await library.setTrackAvailability(path, false, 'source_unavailable')
    assert.equal(library.getAllTracks().find(track => track.path === path)?.is_available, 0)
    assert.equal(library.getAlbums({ includeSingles: true }).some(album => album.album === 'Remote album'), true)
    assert.equal(library.searchTracks('Remote').length, 1)
    assert.equal(library.getPlaylists().some(playlist => playlist.id === serverPlaylist.id), true)
    await library.setTrackAvailability(path, true, null)
    const storedTrack = library.getTrackByPath(path)!
    const originalEntries = library.getPlaylistTrackEntries(manual.id)

    // The source preference alone must invalidate warm pages and Home caches,
    // even before playback availability is updated by the source controller.
    library.getTrackPage({ limit: 1 })
    library.getHomeDashboard()
    await update(0)
    const assertHidden = () => {
      assert.deepEqual(library.getAllTracks().map(track => track.path), [localPath])
      const page = library.getTrackPage({ limit: 1 })
      assert.equal(page.total, 1)
      assert.equal(page.hasMore, false)
      assert.equal(library.getTrackPage({ offset: 1, limit: 1 }).tracks.length, 0)
      assert.equal(library.getTrackCount(), 1)
      assert.equal(library.getTotalTrackDuration(), 180)
      assert.deepEqual(library.getAvailableLibraryTrackPaths(), [localPath])
      assert.deepEqual(library.searchTracks('Remote'), [])
      assert.deepEqual(library.getTracksByArtist('Remote artist'), [])
      assert.deepEqual(library.getTracksByAlbum('Remote album'), [])
      assert.deepEqual(library.getTracksByGenre('Remote genre'), [])
      assert.deepEqual(library.getTracksByYear(2024), [])
      assert.deepEqual(library.getAlbums({ includeSingles: true }).map(album => album.album), ['Local album'])
      assert.deepEqual(library.getArtists().map(artist => artist.artist), ['Local artist'])
      assert.deepEqual(library.getArtists('strict').map(artist => artist.artist), ['Local artist'])
      assert.deepEqual(library.getGenres(), [])
      assert.deepEqual(library.getFavorites(), [])
      assert.deepEqual(library.getRecentlyPlayed(), [])
      assert.deepEqual(library.getPlaylistTracks(dynamic.id).map(track => track.path), [localPath])
      assert.equal(library.getHomeDashboard().newly_added_releases.some(album => album.album === 'Remote album'), false)
      assert.equal(library.getPlaylists().some(playlist => playlist.id === serverPlaylist.id), false)
      assert.deepEqual(library.getPlaylistTrackEntries(manual.id), originalEntries)
      assert.deepEqual(library.getTrackByPath(path), storedTrack)
      assert.equal(library.getFavoritePaths().includes(path), true)
      assert.equal(library.getTrackRatingEntries().find(entry => entry.track_path === path)?.rating, 4)
    }
    assertHidden()
    library.closeDatabase()
    await library.initDatabase()
    assertHidden()
    await update(1)
    assert.equal(library.getTrackPage({ limit: 1 }).total, 2)
    assert.equal(library.getTrackCount(), 2)
    assert.equal(library.getTotalTrackDuration(), 360)
    assert.equal(library.getAllTracks().find(track => track.path === path)?.id, storedTrack.id)
    assert.equal(library.getFavorites()[0].path, path)
    assert.equal(library.getRecentlyPlayed()[0].path, path)
    assert.equal(library.getPlaylistTracks(dynamic.id).length, 2)
    assert.equal(library.getHomeDashboard().newly_added_releases.some(album => album.album === 'Remote album'), true)
    assert.equal(library.getPlaylists().some(playlist => playlist.id === serverPlaylist.id), true)
    assert.deepEqual(library.getPlaylistTrackEntries(manual.id), originalEntries)
    // Removing a source while retaining tracks is a separate existing action.
    await update(0)
    if (provider === 'plex') await library.deletePlexSource(source.id, false)
    else if (provider === 'jellyfin') await library.deleteJellyfinSource(source.id, false)
    else await library.deleteSubsonicSource(source.id, false)
    assert.equal(library.getAllTracks().find(track => track.path === path)?.availability_reason, 'source_deleted')
  })
}

test('disabled source visibility preserves shared albums and other providers with the same source ID', async t => {
  const dir = await setupEmptyLibrary(t)
  const input = { name: 'Remote', base_url: 'https://test.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 }
  const navi = await library.createSubsonicSource(input)
  const jelly = await library.createJellyfinSource(input)
  assert.equal(navi.id, jelly.id)
  withDirectLibraryDb(dir, db => db.prepare(`INSERT INTO tracks
    (path,title,artist,album,album_artist,duration,format,source_type,is_available,added_at,modified_at)
    VALUES ('/fixture/shared.flac', 'Local', 'Shared artist', 'Shared album', 'Shared artist', 180, 'flac', 'local', 1, 1, 1)`).run())
  for (const [provider, source] of [['subsonic', navi], ['jellyfin', jelly]] as const) {
    const track = createRemoteTrack({ path: `${provider}://${source.id}/123`, source_track_id: '123', title: provider,
      album: 'Shared album', artist: 'Shared artist', album_artist: 'Shared artist' })
    if (provider === 'subsonic') await library.upsertSubsonicTracks(source.id, [track])
    else await library.upsertJellyfinTracks(source.id, [track])
  }
  const allIdentities = library.listAlbumIdentityKeys()
  assert.equal(library.getArtists()[0].track_count, 3)
  assert.equal(library.getAlbums({ includeSingles: true })[0].track_count, 3)
  await library.updateSubsonicSource(navi.id, { enabled: 0 })
  const visible = library.getAllTracks()
  assert.deepEqual(new Set(visible.map(track => track.source_type)), new Set(['local', 'jellyfin']))
  const albums = library.getAlbums({ includeSingles: true })
  assert.equal(albums.length, 1)
  assert.equal(albums[0].track_count, 2)
  assert.equal(library.getTracksByAlbum(albums[0].album, albums[0].artist, albums[0].identity_key).length, 2)
  assert.equal(library.getArtists()[0].track_count, 2)
  assert.deepEqual(library.listAlbumIdentityKeys(), allIdentities, 'browsing must not alter stored sync identities')
  await library.updateSubsonicSource(navi.id, { enabled: 1 })
  assert.equal(library.getAlbums({ includeSingles: true })[0].track_count, 3)
})

test('favorite matching does not guess between local copies or different releases', async t => {
  const dir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://test.invalid', username: 'test', secret_encrypted: 'test', enabled: 1 })
  withDirectLibraryDb(dir, db => {
    const insert = db.prepare(`INSERT INTO tracks
      (path,title,artist,album,duration,format,source_type,is_available,added_at,modified_at)
      VALUES (?, 'Song', 'Artist', ?, 180, 'flac', 'local', 1, 1, 1)`)
    insert.run('/one.flac', 'Album'); insert.run('/two.flac', 'Album'); insert.run('/other-release.flac', 'Other album')
  })
  const path = `subsonic://${source.id}/track/a`
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ path, source_track_id: 'a', title: 'Song', artist: 'Artist', album: 'Album' })])
  await library.addFavorite('/one.flac')
  await library.addFavorite('/other-release.flac')
  assert.deepEqual(library.getProviderFavoritePaths(path), [path])
  assert.deepEqual(library.getProviderFavoriteTargets('/one.flac'), [])
  assert.equal(library.getProviderSyncTracks({ provider: 'subsonic', sourceId: source.id })[0].favorite, false)
})

test('Plex library identity survives reconnect and retained removal without duplicate tracks or lost favorites', async t => {
  await setupEmptyLibrary(t)
  const input = { name: 'Home · Music', base_url: 'https://plex.example', username: 'listener', account_id: 'account',
    server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: 'encrypted' }
  const source = await library.savePlexSource(input)
  assert.equal('secret_encrypted' in source, false)
  const path = `plex://${source.id}/123`
  const track = createRemoteTrack({ path, source_track_id: '123', title: 'Song', artist: 'Artist', album: 'Album' })
  await library.upsertPlexTracks(source.id, [track])
  await library.addFavorite(path)
  await library.setTrackRatingForPaths([path], 4.5)
  const before = library.getTrackByPath(path)!
  assert.equal(before.source_type, 'plex')
  const reconnected = await library.savePlexSource({ ...input, base_url: 'https://new-connection.example', secret_encrypted: 'renewed' })
  assert.equal(reconnected.id, source.id)
  await library.markMissingPlexTracksUnavailable(source.id, new Set())
  assert.equal(library.getTrackByPath(path)?.is_available, 0)
  await library.upsertPlexTracks(source.id, [track])
  assert.equal(library.getTrackByPath(path)?.id, before.id)
  assert.equal(library.getTrackByPath(path)?.is_available, 1)
  await library.deletePlexSource(source.id, false)
  assert.equal(library.listPlexSources().length, 0)
  assert.equal(library.getPlexSourceById(source.id), null)
  assert.equal(library.getTrackByPath(path)?.availability_reason, 'source_deleted')
  const restored = await library.savePlexSource(input)
  assert.equal(restored.id, source.id)
  await library.upsertPlexTracks(restored.id, [track])
  assert.equal(library.getTrackByPath(path)?.id, before.id)
  assert.equal(library.getTrackRatingEntries().find(entry => entry.track_path === path)?.rating, 4.5)
  assert.ok(library.getFavorites().some(entry => entry.path === path))
  await library.deletePlexSource(restored.id, true)
  assert.equal(library.getTrackByPath(path), null)
  assert.equal(library.getFavorites().length, 0)
})

test('Plex playlists share one opt-in across libraries and retain their identity as connections change', async t => {
  await setupEmptyLibrary(t)
  const input = { name: 'Music', base_url: 'https://plex.test', username: 'listener', account_id: 'account',
    server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: 'encrypted' }
  const first = await library.savePlexSource(input)
  const second = await library.savePlexSource({ ...input, library_id: '3' })
  const otherAccount = await library.savePlexSource({ ...input, account_id: 'other' })
  const otherServer = await library.savePlexSource({ ...input, server_id: 'other' })
  const ref = (sourceId: number) => ({ provider: 'plex' as const, sourceId })
  assert.equal(library.remotePlaylistsEnabled(ref(first.id)), false)
  assert.deepEqual(library.normalizeRemotePlaylistRef(ref(second.id)), ref(first.id))
  await library.setRemotePlaylistsEnabled(ref(second.id), true)
  assert.equal(library.remotePlaylistsEnabled(ref(first.id)), true)
  assert.equal(library.remotePlaylistsEnabled(ref(otherAccount.id)), false)
  assert.equal(library.remotePlaylistsEnabled(ref(otherServer.id)), false)
  const snapshot = { id: '1', name: 'Across libraries', writable: true, tracks: [
    { path: `plex://${first.id}/10`, remoteEntryId: '100', title: 'First' },
    { path: `plex://${second.id}/20`, remoteEntryId: '101', title: 'Second' },
    { path: `plex://${first.id}/unavailable/30`, remoteEntryId: '102', title: 'Missing library' }
  ] }
  await library.upsertPlexTracks(first.id, [createRemoteTrack({ path: snapshot.tracks[0].path,
    source_track_id: '10', title: 'First', artist: 'Artist', album: 'Album' })])
  await library.applyRemotePlaylists(ref(first.id), [snapshot])
  const playlist = library.getPlaylists()[0]
  assert.equal(library.getPlaylists().length, 1)
  assert.equal(library.getPlaylistTrackEntries(playlist.id)[2].missing, true)
  assert.equal(library.getPlaylistTrackEntries(playlist.id)[2].title, 'Missing library')
  const occurrenceIds = library.getRemotePlaylistLocal(playlist.id)!.tracks.map(track => track.entryId)
  await library.updatePlexSource(first.id, { enabled: 0 })
  assert.equal(library.remotePlaylistsEnabled(ref(first.id)), true, 'another library keeps the server connection usable')
  await library.updatePlexSource(second.id, { enabled: 0 })
  assert.equal(library.getPlaylists().length, 0)
  await library.updatePlexSource(second.id, { enabled: 1, secret_encrypted: 'rotated', base_url: 'https://new.test' })
  assert.equal(library.getPlaylists().length, 1)
  await library.deletePlexSource(first.id, false)
  assert.equal(library.getPlaylists()[0].id, playlist.id)
  assert.deepEqual(library.getRemotePlaylistLocal(playlist.id)!.ref, ref(second.id))
  assert.equal(library.remotePlaylistsEnabled(ref(second.id)), true)
  await library.savePlexSource(input)
  assert.deepEqual(library.getRemotePlaylistLocal(playlist.id)!.ref, ref(first.id))
  assert.equal(library.remotePlaylistsEnabled(ref(first.id)), true)
  library.closeDatabase(); await library.initDatabase()
  assert.deepEqual(library.getRemotePlaylistLocal(playlist.id)!.tracks.map(track => track.entryId), occurrenceIds)
  await library.setRemotePlaylistsEnabled(ref(second.id), false)
  assert.equal(library.getPlaylists().length, 0)
  assert.equal(library.getRemotePlaylistLocal(playlist.id)!.tracks.length, 3)
  await library.setRemotePlaylistsEnabled(ref(first.id), true)
  await library.deletePlexSource(first.id, true)
  assert.equal(library.getPlaylists()[0].id, playlist.id)
  assert.equal(library.getRemotePlaylistLocal(playlist.id)!.tracks.length, 3, 'purging a library must not truncate its server playlists')
  assert.equal(library.getPlaylistTrackEntries(playlist.id)[0].missing, true)
  await library.deletePlexSource(second.id, false)
  assert.equal(library.getRemotePlaylistLocal(playlist.id), null)
  const reconnected = await library.savePlexSource({ ...input, library_id: '3' })
  assert.equal(library.remotePlaylistsEnabled(ref(reconnected.id)), false, 'removing the last connection resets consent')
})

test('server creation destinations enforce opt-in, source ownership and track availability across Plex libraries', async t => {
  await setupEmptyLibrary(t)
  const subsonic = await library.createSubsonicSource({ name: 'Navi', base_url: 'https://navi.test', username: 'user', secret_encrypted: 'secret', enabled: 1 })
  const jellyfin = await library.createJellyfinSource({ name: 'Jelly', base_url: 'https://jelly.test', username: 'user', secret_encrypted: 'secret', enabled: 1 })
  const plexInput = { name: 'Plex', base_url: 'https://plex.test', username: 'listener', account_id: 'account', server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: 'secret' }
  const plex = await library.savePlexSource(plexInput)
  const otherLibrary = await library.savePlexSource({ ...plexInput, library_id: '3' })
  const otherAccount = await library.savePlexSource({ ...plexInput, account_id: 'other' })
  assert.equal(library.getRemotePlaylistDestinations([]).length, 4, 'Plex library connections share one destination')
  assert.ok(library.getRemotePlaylistDestinations([]).every(destination => destination.reason?.includes('Enable Sync playlists')))
  assert.ok(library.getRemotePlaylistDestinations([]).every(destination => destination.reasonKind === 'sync-off'))
  for (const ref of [{ provider: 'subsonic' as const, sourceId: subsonic.id }, { provider: 'jellyfin' as const, sourceId: jellyfin.id },
    { provider: 'plex' as const, sourceId: plex.id }, { provider: 'plex' as const, sourceId: otherAccount.id }]) await library.setRemotePlaylistsEnabled(ref, true)
  assert.ok(library.getRemotePlaylistDestinations([]).every(destination => destination.reason === null))
  const naviPath = `subsonic://${subsonic.id}/track/a`
  const firstPath = `plex://${plex.id}/10`, secondPath = `plex://${otherLibrary.id}/20`
  await library.upsertSubsonicTracks(subsonic.id, [createRemoteTrack({ path: naviPath, source_track_id: 'a', title: 'A', artist: 'Artist', album: 'Album' })])
  await library.upsertPlexTracks(plex.id, [createRemoteTrack({ path: firstPath, source_track_id: '10', title: 'A', artist: 'Artist', album: 'Album' })])
  await library.upsertPlexTracks(otherLibrary.id, [createRemoteTrack({ path: secondPath, source_track_id: '20', title: 'B', artist: 'Artist', album: 'Album' })])
  assert.deepEqual(library.getRemotePlaylistDestinations([naviPath]).filter(destination => !destination.reason).map(destination => destination.provider), ['subsonic'])
  assert.deepEqual(library.getRemotePlaylistDestinations([firstPath, secondPath, firstPath]).filter(destination => !destination.reason).map(destination => destination.sourceId), [plex.id])
  assert.ok(library.getRemotePlaylistDestinations([naviPath, firstPath]).every(destination => !!destination.reason))
  assert.ok(library.getRemotePlaylistDestinations([naviPath, firstPath]).every(destination => destination.reasonKind === 'tracks'))
  assert.ok(library.getRemotePlaylistDestinations(['/local/file.flac']).every(destination => !!destination.reason))
  await library.markPlexTracksAvailability(otherLibrary.id, false, 'missing_upstream')
  assert.ok(library.getRemotePlaylistDestinations([secondPath]).every(destination => !!destination.reason))
  await library.updateJellyfinSource(jellyfin.id, { enabled: 0 })
  assert.match(library.getRemotePlaylistDestinations([]).find(destination => destination.provider === 'jellyfin')!.reason!, /Connect/)
  assert.equal(library.getRemotePlaylistDestinations([]).find(destination => destination.provider === 'jellyfin')!.reasonKind, 'not-in-use')
  assert.equal(library.getRemotePlaylistDestinations([]).find(destination => destination.provider === 'subsonic')!.reasonKind, null)
})

test('Plex provider occurrence IDs preserve duplicate selection and unavailable-track resolution during refresh', async t => {
  await setupEmptyLibrary(t)
  const source = await library.savePlexSource({ name: 'Music', base_url: 'https://plex.test', username: 'listener', account_id: 'account',
    server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: 'encrypted' })
  const ref = { provider: 'plex' as const, sourceId: source.id }
  await library.setRemotePlaylistsEnabled(ref, true)
  const snapshot = { id: '1', name: 'Duplicates', writable: true, tracks: [
    { path: `plex://${source.id}/10`, remoteEntryId: '100' },
    { path: `plex://${source.id}/10`, remoteEntryId: '101' },
    { path: `plex://${source.id}/unavailable/20`, remoteEntryId: '102', title: 'Missing library' }
  ] }
  await library.applyRemotePlaylists(ref, [snapshot])
  const playlistId = library.getPlaylists()[0].id
  const before = library.getRemotePlaylistLocal(playlistId)!
  await library.applyRemotePlaylists(ref, [{ ...snapshot, tracks: [snapshot.tracks[1], snapshot.tracks[0], { path: 'plex://99/20', remoteEntryId: '102' }] }])
  const after = library.getRemotePlaylistLocal(playlistId)!
  assert.deepEqual(after.tracks.map(track => track.entryId), [before.tracks[1].entryId, before.tracks[0].entryId, before.tracks[2].entryId])
  assert.equal(after.tracks[2].path, 'plex://99/20')
  await library.applyRemotePlaylists(ref, [{ ...snapshot, tracks: [snapshot.tracks[1]] }])
  assert.equal(library.getRemotePlaylistLocal(playlistId)!.tracks[0].entryId, before.tracks[1].entryId)
})

test('a server records why it last failed, and forgets it once it works again', async t => {
  await setupEmptyLibrary(t)
  const input = { name: 'Server', base_url: 'https://music.test', username: 'user', secret_encrypted: 'secret', enabled: 1 }
  const subsonic = await library.createSubsonicSource(input)
  const jellyfin = await library.createJellyfinSource(input)
  assert.equal(library.getSubsonicSourceById(subsonic.id)!.last_error_kind, null)
  await library.updateSubsonicSourceStatus(subsonic.id, { status: 'error', error: 'Wrong username or password', errorKind: 'auth' })
  await library.updateJellyfinSourceStatus(jellyfin.id, { status: 'error', error: 'fetch failed', errorKind: 'unreachable' })
  assert.equal(library.listSubsonicSources()[0].last_error_kind, 'auth')
  assert.equal(library.listJellyfinSources()[0].last_error_kind, 'unreachable')
  // An error without a kind keeps the last known one (a source with none counts it as a sync problem).
  await library.updateSubsonicSourceStatus(subsonic.id, { status: 'error', error: 'Something else' })
  assert.equal(library.getSubsonicSourceById(subsonic.id)!.last_error_kind, 'auth', 'keeps the last known kind')
  await library.updateSubsonicSourceStatus(subsonic.id, { status: 'ok', error: null })
  await library.updateJellyfinSourceStatus(jellyfin.id, { status: 'syncing' })
  assert.equal(library.getSubsonicSourceById(subsonic.id)!.last_error_kind, null)
  assert.equal(library.getJellyfinSourceById(jellyfin.id)!.last_error_kind, null)

  const plex = await library.savePlexSource({ name: 'Plex', base_url: 'https://plex.test', username: 'listener', account_id: 'a',
    server_id: 's', library_id: '2', library_name: 'Music', secret_encrypted: 'secret' })
  await library.updatePlexSource(plex.id, { last_status: 'error', last_error: 'Sign in to Plex again.', last_error_kind: 'auth' })
  assert.equal(library.listPlexSources()[0].last_error_kind, 'auth')
  await library.savePlexSource({ name: 'Plex', base_url: 'https://plex.test', username: 'listener', account_id: 'a',
    server_id: 's', library_id: '2', library_name: 'Music', secret_encrypted: 'new secret' })
  assert.equal(library.listPlexSources()[0].last_error_kind, null, 'signing in again clears it')
})

for (const provider of ['subsonic', 'jellyfin', 'plex'] as const) {
  const createSource = () => {
    const input = { name: 'Large server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 }
    return provider === 'subsonic' ? library.createSubsonicSource(input)
      : provider === 'jellyfin' ? library.createJellyfinSource(input)
      : library.savePlexSource({ ...input, account_id: 'test', server_id: 'test', library_id: 'music', library_name: 'Music' })
  }
  const upsert = provider === 'subsonic' ? library.upsertSubsonicTracks
    : provider === 'jellyfin' ? library.upsertJellyfinTracks : library.upsertPlexTracks
  const track = (id: number, index: number) => createRemoteTrack({
    path: `${provider}://${id}/track/${index}`, source_track_id: String(index),
    title: `Track ${index}`, artist: `Artist ${Math.floor(index / 100)}`,
    album_artist: `Artist ${Math.floor(index / 100)}`, album: `Album ${Math.floor(index / 10)}`,
    track_number: index % 10 + 1
  })

  test(`${provider}: 11k-track imports yield between committed batches and keep all counts current`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    assert.deepEqual(library.getRemoteSourceCounts(), [], 'prime the empty counts cache')
    const tracks = Array.from({ length: 11_000 }, (_, index) => track(source.id, index))
    let completed = false
    let partialCount: number | null = null
    let pulse = setImmediate(function check() {
      if (completed) return
      const count = library.getTrackCount()
      if (count > 0 && count < tracks.length) {
        partialCount = count
        // A different writer must never be enlisted into the import's transaction.
        library.beginLibraryWriteTransaction()
        library.rollbackLibraryWriteTransaction()
      }
      pulse = setImmediate(check)
    })
    try {
      assert.deepEqual(await upsert(source.id, tracks), { inserted: 11_000, updated: 0 })
    } finally { completed = true; clearImmediate(pulse) }
    assert.notEqual(partialCount, null, 'the main event loop must run before the import finishes')
    assert.equal(library.getTrackCount(), 11_000)
    assert.equal(library.getAllTracks().length, 11_000)
    assert.equal(library.getRemoteSourceCounts().find(row => row.sourceId === source.id && row.provider === provider)?.tracks, 11_000)
    assert.deepEqual(await upsert(source.id, tracks), { inserted: 0, updated: 0 })
    assert.equal(library.getTrackCount(), 11_000, 'a refresh must not duplicate rows')
    assert.equal(library.getRemoteSourceCounts().find(row => row.sourceId === source.id && row.provider === provider)?.tracks, 11_000)
  })

  test(`${provider}: unchanged catalog and sync bookkeeping perform no track writes or index rebuilds`, async t => {
    const dir = await setupEmptyLibrary(t)
    const source = await createSource()
    const tracks = [track(source.id, 0), track(source.id, 1)]
    await upsert(source.id, tracks, { syncSessionKey: 'first' })
    const raw = openRawLibraryDb(dir)
    raw.prepare('CREATE TABLE sync_write_audit (kind TEXT, path TEXT)').run()
    raw.prepare(`CREATE TRIGGER audit_track_update AFTER UPDATE ON tracks
      BEGIN INSERT INTO sync_write_audit VALUES ('track', NEW.path); END`).run()
    raw.prepare(`CREATE TRIGGER audit_identity_update AFTER UPDATE ON track_album_identities
      BEGIN INSERT INTO sync_write_audit VALUES ('identity', NEW.track_path); END`).run()
    const before = raw.prepare('SELECT * FROM tracks ORDER BY path').all()
    library.getTrackPage()
    library.getHomeDashboard()
    const counts = library.getRemoteSourceCounts()
    const queries: string[] = []
    library.setLibraryQueryDiagnosticsReporter(row => queries.push(row.name))
    t.after(() => library.setLibraryQueryDiagnosticsReporter(null))

    const status = async (last_status: 'syncing' | 'ok') => {
      if (provider === 'subsonic') await library.updateSubsonicSourceStatus(source.id, { status: last_status, checkedAt: 100, syncedAt: 100 })
      else if (provider === 'jellyfin') await library.updateJellyfinSourceStatus(source.id, { status: last_status, checkedAt: 100, syncedAt: 100 })
      else await library.updatePlexSource(source.id, { last_status, last_checked_at: 100, last_sync_at: 100 })
    }
    await status('syncing')
    // Plex refreshes its saved connection before a catalog fetch. That must not
    // throw away metadata caches either; the same holds for the other providers.
    const connection = { base_url: 'https://music.test', secret_encrypted: 'renewed', enabled: 1 }
    if (provider === 'subsonic') await library.updateSubsonicSource(source.id, connection)
    else if (provider === 'jellyfin') await library.updateJellyfinSource(source.id, connection)
    else await library.updatePlexSource(source.id, connection)
    const restore = provider === 'subsonic' ? library.restoreSubsonicTracksFromSourceUnavailable
      : provider === 'jellyfin' ? library.restoreJellyfinTracksFromSourceUnavailable : library.restorePlexTracksFromSourceUnavailable
    await restore(source.id)
    // Null and absent optional fields have the same stored meaning.
    assert.deepEqual(await upsert(source.id, tracks.map(row => ({ ...row, track_total: undefined, disc_total: undefined })),
      { syncSessionKey: 'second' }), { inserted: 0, updated: 0 })
    const markMissing = provider === 'subsonic' ? library.markMissingSubsonicTracksUnavailable
      : provider === 'jellyfin' ? library.markMissingJellyfinTracksUnavailable : library.markMissingPlexTracksUnavailable
    await markMissing(source.id, new Set(tracks.map(row => row.source_track_id)))
    await status('ok')
    await library.setLatestLibrarySyncSummary({ sessionKey: 'second', completedAt: 100, newAlbumIdentityKeys: [] })
    assert.equal(library.getTrackPage().total, 2)
    assert.ok(library.getAllTracks().every(row => !row.is_new), 'badges still read the latest summary without rebuilding identities')
    library.getHomeDashboard()
    assert.strictEqual(library.getRemoteSourceCounts(), counts, 'unchanged counts keep their cached result')
    assert.deepEqual(queries.filter(name => ['rebuildTrackSnapshot', 'buildHomeReleaseSummaries', 'getRemoteSourceCounts'].includes(name)), [])
    assert.deepEqual(raw.prepare('SELECT * FROM sync_write_audit').all(), [])
    assert.deepEqual(raw.prepare('SELECT * FROM tracks ORDER BY path').all(), before)

    queries.length = 0
    assert.deepEqual(await upsert(source.id, [{ ...tracks[0], title: 'Changed title' }, tracks[1]]), { inserted: 0, updated: 1 })
    assert.deepEqual(raw.prepare('SELECT * FROM sync_write_audit').all(), [{ kind: 'track', path: tracks[0].path }],
      'one title edit must not rewrite its peer or unchanged album identities')
    assert.ok(queries.includes('rebuildTrackSnapshot'))
    assert.equal(library.getTrackByPath(tracks[0].path)?.title, 'Changed title')
    assert.deepEqual(raw.prepare('SELECT * FROM tracks WHERE path = ?').get(tracks[1].path), before[1])
    // A visibility change still invalidates cached rows/counts.
    if (provider === 'subsonic') await library.updateSubsonicSource(source.id, { enabled: 0 })
    else if (provider === 'jellyfin') await library.updateJellyfinSource(source.id, { enabled: 0 })
    else await library.updatePlexSource(source.id, { enabled: 0 })
    assert.equal(library.getTrackPage().total, 0)
    assert.equal(library.getRemoteSourceCounts()[0].albums, null)
  })

  test(`${provider}: unchanged metadata still restores a missing track, and repeated absence is a no-op`, async t => {
    const dir = await setupEmptyLibrary(t)
    const source = await createSource()
    const row = track(source.id, 0)
    await upsert(source.id, [row])
    const raw = openRawLibraryDb(dir)
    const markMissing = provider === 'subsonic' ? library.markMissingSubsonicTracksUnavailable
      : provider === 'jellyfin' ? library.markMissingJellyfinTracksUnavailable : library.markMissingPlexTracksUnavailable
    await markMissing(source.id, new Set())
    const missing = raw.prepare('SELECT * FROM tracks').get()
    assert.equal(library.getTrackByPath(row.path)?.availability_reason, 'missing_upstream')
    const counts = library.getRemoteSourceCounts()
    await markMissing(source.id, new Set())
    assert.deepEqual(raw.prepare('SELECT * FROM tracks').get(), missing, 'even modified_at must stay unchanged')
    assert.strictEqual(library.getRemoteSourceCounts(), counts)
    assert.deepEqual(await upsert(source.id, [row]), { inserted: 0, updated: 1 })
    assert.equal(library.getTrackByPath(row.path)?.is_available, 1)
    assert.equal(library.getTrackByPath(row.path)?.availability_reason, null)
    assert.equal(library.getRemoteSourceCounts()[0].tracks, 1)
  })

  test(`${provider}: metadata comparison preserves overrides, history, analysis and normalized credits`, async t => {
    const dir = await setupEmptyLibrary(t)
    const source = await createSource()
    const row = { ...track(source.id, 0), artist_names: ['Artist A', 'Artist B'],
      album_artist_names: ['Artist A', 'Artist B'], genres: ['Rock', 'Pop'], genre: 'Rock' }
    await upsert(source.id, [row], { syncSessionKey: 'first' })
    const raw = openRawLibraryDb(dir)
    raw.prepare('INSERT INTO track_metadata_overrides (track_path, title, updated_at) VALUES (?, ?, ?)').run(row.path, 'My title', 1)
    raw.prepare('UPDATE tracks SET play_count = 5, last_played_at = 123, replaygain_track_gain_scanned = 1, latest_sync_dismissed_at = 50 WHERE path = ?').run(row.path)
    raw.prepare(`INSERT INTO track_loudness (track_path, loudness_lufs, method, analyzed_at) VALUES (?, -12, 'test', 1)`).run(row.path)
    const before = raw.prepare('SELECT * FROM tracks').get()
    assert.deepEqual(await upsert(source.id, [{ ...row, artist_names: ['Artist A ', 'Artist A', 'Artist B'],
      album_artist_names: ['Artist A', 'Artist B', 'Artist B'], genres: ['Rock', 'Pop', 'Rock'] }], { syncSessionKey: 'second' }),
    { inserted: 0, updated: 0 })
    assert.deepEqual(raw.prepare('SELECT * FROM tracks').get(), before)
    assert.equal(library.getTrackByPath(row.path)?.title, 'My title')
    assert.deepEqual(await upsert(source.id, [{ ...row, title: 'New server title', duration: 201, sample_rate: 96_000,
      track_total: 12, disc_total: 2, genres: ['Jazz'], genre: 'Jazz', source_path: 'renamed/file.flac' }]), { inserted: 0, updated: 1 })
    const after = raw.prepare('SELECT * FROM tracks').get() as Record<string, unknown>
    assert.equal(after.title, 'New server title')
    assert.equal(after.genre, 'Jazz')
    assert.equal(after.sample_rate, 96_000)
    assert.equal(after.track_total, 12)
    assert.equal(after.source_path, 'renamed/file.flac')
    assert.equal(after.play_count, 5)
    assert.equal(after.last_played_at, 123)
    assert.equal(after.replaygain_track_gain_scanned, 1)
    assert.equal(after.sync_session_key, 'first')
    assert.equal(after.latest_sync_dismissed_at, 50)
    assert.equal(library.getTrackByPath(row.path)?.title, 'My title')
    assert.equal(library.getTrackLoudness(row.path)?.loudnessLufs, -12)
  })

  test(`${provider}: artwork comparison follows provider preservation rules`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    const row = { ...track(source.id, 0), artwork_hash: 'cached-cover' }
    await upsert(source.id, [row])
    // The Subsonic sync opts into preservation; Plex always preserves a missing cover.
    const syncUpsert = (rows: library.SubsonicTrackUpsertInput[]) => provider === 'subsonic'
      ? library.upsertSubsonicTracks(source.id, rows, { preserveExistingArtwork: true }) : upsert(source.id, rows)
    assert.deepEqual(await syncUpsert([{ ...row, artwork_hash: null }]),
      { inserted: 0, updated: provider === 'jellyfin' ? 1 : 0 })
    assert.equal(library.getTrackByPath(row.path)?.artwork_hash, provider === 'jellyfin' ? null : 'cached-cover')
    assert.deepEqual(await syncUpsert([{ ...row, artwork_hash: 'new-cover' }]), { inserted: 0, updated: 1 })
    assert.deepEqual(await syncUpsert([{ ...row, artwork_hash: 'new-cover' }]), { inserted: 0, updated: 0 })
    if (provider === 'subsonic') {
      assert.deepEqual(await upsert(source.id, [{ ...row, artwork_hash: null }]), { inserted: 0, updated: 1 })
      assert.equal(library.getTrackByPath(row.path)?.artwork_hash, null, 'explicit non-preserving calls can still clear artwork')
    }
  })

  test(`${provider}: a catalog past SQLite's variable limit can still mark missing tracks`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    await upsert(source.id, [track(source.id, 0), track(source.id, 1), track(source.id, 50_000)])
    const markMissing = provider === 'subsonic' ? library.markMissingSubsonicTracksUnavailable
      : provider === 'jellyfin' ? library.markMissingJellyfinTracksUnavailable : library.markMissingPlexTracksUnavailable
    // SQLite allows 32,766 bound variables in one statement.
    await markMissing(source.id, new Set(Array.from({ length: 40_000 }, (_, index) => String(index))))
    assert.equal(library.getTrackByPath(`${provider}://${source.id}/track/0`)?.is_available, 1)
    assert.equal(library.getTrackByPath(`${provider}://${source.id}/track/1`)?.is_available, 1)
    assert.equal(library.getTrackByPath(`${provider}://${source.id}/track/50000`)?.availability_reason, 'missing_upstream')
  })

  test(`${provider}: library reads between import batches keep the pre-import snapshot, and one rebuild follows`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    const before = track(source.id, 0)
    await upsert(source.id, [before])
    assert.equal(library.getTrackPage().total, 1)
    let rebuilds = 0
    library.setLibraryQueryDiagnosticsReporter(row => { if (row.name === 'rebuildTrackSnapshot') rebuilds += 1 })
    t.after(() => library.setLibraryQueryDiagnosticsReporter(null))

    let completed = false
    let reads = 0
    // What the renderer does while a sync runs: a now-playing lookup and a list page.
    let pulse = setImmediate(function read() {
      if (completed) return
      assert.equal(library.getTrackByPath(before.path)?.title, 'Track 0')
      library.getTrackPage()
      reads += 1
      pulse = setImmediate(read)
    })
    try {
      assert.deepEqual(await upsert(source.id, Array.from({ length: 3_000 }, (_, index) => track(source.id, index + 1))),
        { inserted: 3_000, updated: 0 })
    } finally { completed = true; clearImmediate(pulse) }
    assert.ok(reads > 1, 'the import must have yielded to library reads')
    assert.equal(rebuilds, 1, 'rebuilding per batch blocks the main thread for the whole import')
    assert.equal(library.getTrackPage().total, 3_001)
    assert.equal(library.getAllTracks().length, 3_001)
    assert.equal(rebuilds, 1)
  })

  test(`${provider}: removing a source between import batches cannot bring its tracks back`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    let removed: Promise<void> | undefined
    const pulse = setImmediate(() => {
      removed = provider === 'subsonic' ? library.deleteSubsonicSource(source.id, true)
        : provider === 'jellyfin' ? library.deleteJellyfinSource(source.id, true)
        : library.deletePlexSource(source.id, true)
    })
    try {
      await assert.rejects(upsert(source.id, Array.from({ length: 600 }, (_, i) => track(source.id, i))), /server changed during sync/)
      await removed
      assert.equal(library.getTrackCount(), 0)
    } finally { clearImmediate(pulse) }
  })

  test(`${provider}: disabling a source between import batches stops the import`, async t => {
    await setupEmptyLibrary(t)
    const source = await createSource()
    let disabled: Promise<void> | undefined
    const pulse = setImmediate(() => {
      disabled = (async () => {
        if (provider === 'subsonic') {
          await library.updateSubsonicSource(source.id, { enabled: 0 })
          await library.markSubsonicTracksAvailability(source.id, false, 'source_disabled')
        } else if (provider === 'jellyfin') {
          await library.updateJellyfinSource(source.id, { enabled: 0 })
          await library.markJellyfinTracksAvailability(source.id, false, 'source_disabled')
        } else {
          await library.updatePlexSource(source.id, { enabled: 0 })
          await library.markPlexTracksAvailability(source.id, false, 'source_disabled')
        }
      })()
    })
    try {
      await assert.rejects(upsert(source.id, Array.from({ length: 600 }, (_, i) => track(source.id, i))), /server changed during sync/)
      await disabled
      assert.equal(library.getTrackCount(), 0, 'disabled-source tracks stay hidden')
      const retained = library.countTracksRemovedWithSource(provider, source.id)
      assert.ok(retained > 0 && retained <= 200, 'no later batch was imported')
      assert.equal(library.getTrackByPath(`${provider}://${source.id}/track/0`)?.availability_reason, 'source_disabled')
    } finally { clearImmediate(pulse) }
  })
}

test('a caller-owned import transaction stays atomic and can still roll back', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  let yielded = false
  const pulse = setImmediate(() => { yielded = true })
  library.beginLibraryWriteTransaction()
  try {
    await library.upsertSubsonicTracks(source.id, Array.from({ length: 600 }, (_, i) => createRemoteTrack({
      path: `subsonic://${source.id}/track/${i}`, title: `Track ${i}`, artist: 'Artist', album: `Album ${Math.floor(i / 10)}`
    })))
    assert.equal(yielded, false, 'do not yield while the caller holds a transaction')
    assert.equal(library.getTrackCount(), 600)
  } finally { library.rollbackLibraryWriteTransaction(); clearImmediate(pulse) }
  assert.equal(library.getTrackCount(), 0)
})

test('album and artist lists keep their grouping between calls and still follow every change', async t => {
  const dir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const path = (index: number) => `subsonic://${source.id}/track/${index}`
  const track = (index: number, album: string, artist: string) => createRemoteTrack({
    path: path(index), source_track_id: String(index), title: `Track ${index}`, artist, album_artist: artist, album, track_number: index % 2 + 1
  })
  await library.upsertSubsonicTracks(source.id, [
    track(0, 'First', 'Artist A'), track(1, 'First', 'Artist A'), track(2, 'Second', 'Artist B'), track(3, 'Second', 'Artist B')
  ])
  let regroupings = 0
  library.setLibraryQueryDiagnosticsReporter(row => { if (row.name === 'groupVisibleAlbums') regroupings += 1 })
  t.after(() => library.setLibraryQueryDiagnosticsReporter(null))
  const albums = () => library.getAlbums({ includeSingles: true }).map(album => album.album).sort()
  const artists = () => library.getArtists().map(artist => [artist.artist, artist.track_count])

  assert.deepEqual(albums(), ['First', 'Second'])
  assert.deepEqual(artists(), [['Artist A', 2], ['Artist B', 2]])
  library.getAlbums()
  library.getHomeDashboard()
  assert.equal(regroupings, 1, 'albums, artists and Home share one grouping of the library')

  // A play changes what an album reports, not which tracks form it.
  assert.deepEqual(library.getHomeDashboard().recent_releases, [])
  await checkpointHomeSource(path(0), { type: 'track', trackPath: path(0) }, 2_000_000)
  assert.deepEqual(library.getHomeDashboard().recent_releases.map(release => [release.album, release.last_played_at]), [['First', 2_000_000]])
  assert.equal(regroupings, 1)

  // A write from another connection.
  withDirectLibraryDb(dir, db => db.prepare("UPDATE tracks SET album = 'Third' WHERE path IN (?, ?)").run(path(2), path(3)))
  assert.deepEqual(albums(), ['First', 'Third'])
  assert.equal(regroupings, 2)

  // A write that is rolled back.
  library.beginLibraryWriteTransaction()
  await library.upsertSubsonicTracks(source.id, [track(0, 'Fourth', 'Artist C'), track(1, 'Fourth', 'Artist C')])
  assert.deepEqual(albums(), ['Fourth', 'Third'])
  assert.deepEqual(artists(), [['Artist B', 2], ['Artist C', 2]])
  library.rollbackLibraryWriteTransaction()
  assert.deepEqual(albums(), ['First', 'Third'])
  assert.deepEqual(artists(), [['Artist A', 2], ['Artist B', 2]])

  // A server that is turned off, then on.
  await library.updateSubsonicSource(source.id, { enabled: 0 })
  assert.deepEqual(albums(), [])
  assert.deepEqual(artists(), [])
  await library.updateSubsonicSource(source.id, { enabled: 1 })
  assert.deepEqual(albums(), ['First', 'Third'])
  assert.deepEqual(artists(), [['Artist A', 2], ['Artist B', 2]])
})

test('the artist list is kept between calls and follows artist images, tracks and other connections', async t => {
  const dir = await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const path = (index: number) => `subsonic://${source.id}/track/${index}`
  const track = (index: number, artist: string) => createRemoteTrack({
    path: path(index), source_track_id: String(index), title: `Track ${index}`, artist, album_artist: artist, album: `Album by ${artist}`
  })
  await library.upsertSubsonicTracks(source.id, [track(0, 'Artist A'), track(1, 'Artist A'), track(2, 'Artist B')])
  const names = (mode?: library.ArtistBrowseMode) => library.getArtists(mode).map(artist => artist.artist)
  const artistA = () => library.getArtists().find(artist => artist.artist === 'Artist A')

  const first = library.getArtists()
  assert.deepEqual(names(), ['Artist A', 'Artist B'])
  first[0].artist = 'Changed by a caller'
  first.pop()
  assert.deepEqual(library.getArtists().map(artist => [artist.artist, artist.track_count]), [['Artist A', 2], ['Artist B', 1]],
    'a caller cannot change what the next one receives')

  const image = join(dir, 'artist.png')
  await writeFile(image, TINY_PNG_FIXTURE)
  await library.setArtistImageFromFile('Artist A', 'canonical', image)
  assert.ok(artistA()?.artwork_hash?.startsWith('ari:'), 'a chosen artist image shows at once')
  await library.clearArtistImage('Artist A', 'canonical')
  assert.ok(!artistA()?.artwork_hash?.startsWith('ari:'))

  await library.upsertSubsonicTracks(source.id, [track(3, 'Artist C')])
  assert.deepEqual(names(), ['Artist A', 'Artist B', 'Artist C'])
  assert.deepEqual(names('strict'), ['Artist A', 'Artist B', 'Artist C'])

  // A write from another connection: an artist shows its newest track's cover.
  const artworkOf = (name: string, mode?: library.ArtistBrowseMode) =>
    library.getArtists(mode).find(artist => artist.artist === name)?.artwork_hash
  assert.equal(artworkOf('Artist B'), null)
  withDirectLibraryDb(dir, db => db.prepare("UPDATE tracks SET artwork_hash = 'other-connection.jpg' WHERE path = ?").run(path(2)))
  assert.equal(artworkOf('Artist B'), 'other-connection.jpg')
  assert.equal(artworkOf('Artist B', 'strict'), 'other-connection.jpg')

  // A cover that loads later replaces the reference it was listed under.
  await library.upsertSubsonicTracks(source.id, [{ ...track(3, 'Artist C'), artwork_hash: `subsonic-artwork:${source.id}:cover` }])
  assert.equal(artworkOf('Artist C'), `subsonic-artwork:${source.id}:cover`)
  await library.replaceSubsonicArtworkHash(source.id, `subsonic-artwork:${source.id}:cover`, 'loaded-cover.jpg')
  assert.equal(artworkOf('Artist C'), 'loaded-cover.jpg')

  await library.updateSubsonicSource(source.id, { enabled: 0 })
  assert.deepEqual(names(), [])
})

test('an artist card on Home counts the tracks the artist page lists, and leaves when none can play', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const path = (index: number) => `subsonic://${source.id}/track/${index}`
  await library.upsertSubsonicTracks(source.id, [
    createRemoteTrack({ path: path(0), source_track_id: '0', title: 'Solo', artist: 'Artist A', album_artist: 'Artist A', album: 'One' }),
    createRemoteTrack({ path: path(1), source_track_id: '1', title: 'Guest', artist: 'Artist B', artist_names: ['Artist B', 'Artist A'], album_artist: 'Artist B', album: 'Two' }),
    createRemoteTrack({ path: path(2), source_track_id: '2', title: 'Other', artist: 'Artist B', album_artist: 'Artist B', album: 'Two' })
  ])
  for (const [index, artist] of ['artist a', 'artist b'].entries()) {
    await checkpointHomeSource(path(index), { type: 'artist', artist }, 2_000_000 + index * 100_000)
  }
  const cards = library.getHomeDashboard().recent_sources.filter(entry => entry.source.type === 'artist')
  assert.deepEqual(cards.map(card => [card.title, card.detail]), [
    ['Artist B', `${library.getTracksByArtist('Artist B').length} tracks`],
    ['Artist A', `${library.getTracksByArtist('Artist A').length} tracks`]
  ])
  assert.equal(library.getTracksByArtist('Artist A').length, 2, 'a guest credit lists the track under both artists')

  await library.markSubsonicTracksAvailability(source.id, false, 'source_unavailable')
  assert.deepEqual(library.getHomeDashboard().recent_sources.filter(entry => entry.source.type === 'artist'), [])
})

test('covers loading one at a time share a single snapshot rebuild', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  // Navidrome gives every track its own cover ID, so a view loads one cover per track.
  const tracks = Array.from({ length: 20 }, (_, index) => createRemoteTrack({
    path: `subsonic://${source.id}/track/${index}`, source_track_id: String(index), title: `Track ${index}`,
    artist: 'Artist', album: `Album ${index}`, artwork_hash: `subsonic-artwork:${source.id}:cover-${index}`
  }))
  await library.upsertSubsonicTracks(source.id, tracks)
  library.getTrackPage()
  let rebuilds = 0
  library.setLibraryQueryDiagnosticsReporter(row => { if (row.name === 'rebuildTrackSnapshot') rebuilds += 1 })
  t.after(() => library.setLibraryQueryDiagnosticsReporter(null))

  for (const [index, row] of tracks.entries()) {
    const cached = `${String(index).padStart(32, '0')}.jpg`
    assert.equal(await library.replaceSubsonicArtworkHash(source.id, row.artwork_hash!, cached), 1)
    assert.equal(library.getTrackByPath(row.path)?.artwork_hash, cached, 'the cover itself shows at once')
    library.getTrackPage()
  }
  assert.equal(rebuilds, 0, 'rebuilding per cover froze the app while a view loaded')
  // Album grouping reads the artwork hash, so one rebuild follows once covers stop arriving.
  await new Promise(resolve => setTimeout(resolve, 2_200))
  assert.equal(rebuilds, 1)
  library.getTrackPage()
  assert.equal(rebuilds, 1)
})

test('plays and latest-sync badges do not rebuild the library snapshot', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'Server', base_url: 'https://music.test', username: 'test', secret_encrypted: 'test', enabled: 1 })
  const path = `subsonic://${source.id}/track/a`
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ path, source_track_id: 'a', title: 'Song', artist: 'Artist', album: 'Album' })],
    { syncSessionKey: 'first' })
  await library.setLatestLibrarySyncSummary({ sessionKey: 'first', completedAt: 100, newAlbumIdentityKeys: [] })
  assert.equal(library.getTrackByPath(path)?.is_new, true)
  let rebuilds = 0
  library.setLibraryQueryDiagnosticsReporter(row => { if (row.name === 'rebuildTrackSnapshot') rebuilds += 1 })
  t.after(() => library.setLibraryQueryDiagnosticsReporter(null))

  const play = await checkpointHomeSource(path, null, 2_000_000)
  assert.equal(play.qualifiedNow, true)
  await library.markTrackLatestSyncSeen(path)
  const played = library.getTrackByPath(path)
  assert.equal(played?.play_count, 1)
  assert.equal(played?.is_new, false)
  assert.equal(library.getTrackPage().total, 1)
  assert.equal(rebuilds, 0, 'neither column feeds track order or album identity')
})

test('the library database uses write-ahead logging', async t => {
  const dir = await setupEmptyLibrary(t)
  assert.deepEqual(withDirectLibraryDb(dir, db => db.prepare('PRAGMA journal_mode').get()), { journal_mode: 'wal' })
})

test('each server counts the tracks it still has and the albums they belong to', async t => {
  await setupEmptyLibrary(t)
  const input = { name: 'Server', base_url: 'https://music.test', username: 'user', secret_encrypted: 'secret', enabled: 1 }
  const subsonic = await library.createSubsonicSource(input)
  const jellyfin = await library.createJellyfinSource(input)
  const plex = await library.savePlexSource({ name: 'Plex', base_url: 'https://plex.test', username: 'listener', account_id: 'a',
    server_id: 's', library_id: '2', library_name: 'Music', secret_encrypted: 'secret' })
  const track = (provider: string, id: number, key: string, album: string) =>
    createRemoteTrack({ path: `${provider}://${id}/track/${key}`, source_track_id: key, title: key, artist: 'Artist', album })
  const counts = () => Object.fromEntries(library.getRemoteSourceCounts().map(item => [`${item.provider}:${item.sourceId}`, [item.tracks, item.albums]]))

  // Two albums and a single (one track isn't an album, as in the Albums view).
  await library.upsertSubsonicTracks(subsonic.id, [track('subsonic', subsonic.id, 'b1', 'Blue'), track('subsonic', subsonic.id, 'b2', 'Blue'),
    track('subsonic', subsonic.id, 'r1', 'Red'), track('subsonic', subsonic.id, 'r2', 'Red'), track('subsonic', subsonic.id, 'lone', 'Lone')])
  // One track of an album another server also has: that album counts for both.
  await library.upsertJellyfinTracks(jellyfin.id, [track('jellyfin', jellyfin.id, 'b3', 'Blue')])
  await library.upsertPlexTracks(plex.id, [track('plex', plex.id, 'g1', 'Green'), track('plex', plex.id, 'g2', 'Green')])
  assert.deepEqual(counts(), { [`subsonic:${subsonic.id}`]: [5, 2], [`jellyfin:${jellyfin.id}`]: [1, 1], [`plex:${plex.id}`]: [2, 1] })

  // A track the server no longer has doesn't count; one hidden by an outage does.
  await library.markMissingSubsonicTracksUnavailable(subsonic.id, new Set(['b1', 'b2', 'r1', 'lone']))
  await library.markSubsonicTracksUnreachable(subsonic.id)
  assert.deepEqual(counts()[`subsonic:${subsonic.id}`], [4, 2], 'Red still has a track on the server')

  // A server that's off keeps its track count, but its hidden tracks aren't grouped into albums.
  await library.updateJellyfinSource(jellyfin.id, { enabled: 0 })
  assert.deepEqual(counts()[`jellyfin:${jellyfin.id}`], [1, null])

  // A removed Plex library's kept tracks belong to no server.
  await library.deletePlexSource(plex.id, false)
  assert.equal(counts()[`plex:${plex.id}`], undefined)
})

test('a Plex server counts an album once, even when two of its libraries have it', async t => {
  await setupEmptyLibrary(t)
  const addLibrary = (library_id: string, library_name: string) => library.savePlexSource({ name: `Plex · ${library_name}`, base_url: 'https://plex.test',
    username: 'listener', account_id: 'a', server_id: 's', library_id, library_name, secret_encrypted: 'secret' })
  const music = await addLibrary('2', 'Music')
  const live = await addLibrary('3', 'Live')
  const track = (id: number, key: string, album: string) =>
    createRemoteTrack({ path: `plex://${id}/track/${key}`, source_track_id: key, title: key, artist: 'Artist', album })
  await library.upsertPlexTracks(music.id, [track(music.id, 'g1', 'Green'), track(music.id, 'r1', 'Red'), track(music.id, 'r2', 'Red')])
  await library.upsertPlexTracks(live.id, [track(live.id, 'g2', 'Green')])
  const counts = Object.fromEntries(library.getRemoteSourceCounts().map(row => [row.sourceId, row]))
  // Per library: Music has Green and Red, Live has Green. The server has two albums, not three.
  assert.deepEqual([counts[music.id].albums, counts[live.id].albums], [2, 1])
  assert.deepEqual([counts[music.id].serverAlbums, counts[live.id].serverAlbums], [2, 2])
  assert.deepEqual([counts[music.id].tracks, counts[live.id].tracks], [3, 1])
})

for (const provider of ['subsonic', 'jellyfin', 'plex'] as const) {
  test(`${provider}: the Remove window's count is exactly what "Delete them" deletes`, async t => {
    await setupEmptyLibrary(t)
    const input = { name: 'Server', base_url: 'https://music.test', username: 'user', secret_encrypted: 'secret', enabled: 1 }
    const source = provider === 'subsonic' ? await library.createSubsonicSource(input)
      : provider === 'jellyfin' ? await library.createJellyfinSource(input)
        : await library.savePlexSource({ name: 'Plex', base_url: 'https://plex.test', username: 'listener', account_id: 'a',
          server_id: 's', library_id: '2', library_name: 'Music', secret_encrypted: 'secret' })
    const paths = ['here', 'gone'].map(key => `${provider}://${source.id}/track/${key}`)
    const tracks = paths.map((path, i) => createRemoteTrack({ path, source_track_id: ['here', 'gone'][i], title: path, artist: 'Artist', album: 'Album' }))
    if (provider === 'subsonic') {
      await library.upsertSubsonicTracks(source.id, tracks)
      await library.markMissingSubsonicTracksUnavailable(source.id, new Set(['here']))
    } else if (provider === 'jellyfin') {
      await library.upsertJellyfinTracks(source.id, tracks)
      await library.markMissingJellyfinTracksUnavailable(source.id, new Set(['here']))
    } else {
      await library.upsertPlexTracks(source.id, tracks)
      await library.markMissingPlexTracksUnavailable(source.id, new Set(['here']))
    }
    // Details counts the track the server still has; removal also takes the one it no longer has.
    assert.equal(library.getRemoteSourceCounts()[0].tracks, 1)
    assert.equal(library.countTracksRemovedWithSource(provider, source.id), 2)
    if (provider === 'subsonic') await library.deleteSubsonicSource(source.id, true)
    else if (provider === 'jellyfin') await library.deleteJellyfinSource(source.id, true)
    else await library.deletePlexSource(source.id, true)
    assert.deepEqual(paths.map(path => library.getTrackByPath(path)), [null, null], 'both were deleted')
  })
}

for (const provider of ['subsonic', 'jellyfin'] as const) {
  // Replays the library calls runSubsonicSync / syncOneJellyfinSource make: failed ping, passing ping, failed catalog.
  test(`${provider} outage recovery restores only outage-hidden tracks, even when the catalog then fails`, async t => {
    await setupEmptyLibrary(t)
    const input = { name: 'Server', base_url: `https://${provider}.test`, username: 'user', secret_encrypted: 'secret', enabled: 1 }
    const source = provider === 'subsonic' ? await library.createSubsonicSource(input) : await library.createJellyfinSource(input)
    const present = `${provider}://${source.id}/track/here`, removed = `${provider}://${source.id}/track/gone`
    const tracks = [
      createRemoteTrack({ path: present, source_track_id: 'here', title: 'Still here', artist: 'Artist', album: 'Album' }),
      createRemoteTrack({ path: removed, source_track_id: 'gone', title: 'Removed', artist: 'Artist', album: 'Album' })
    ]
    const calls = provider === 'subsonic' ? {
      upsert: () => library.upsertSubsonicTracks(source.id, tracks),
      markMissing: () => library.markMissingSubsonicTracksUnavailable(source.id, new Set(['here'])),
      unreachable: () => library.markSubsonicTracksUnreachable(source.id),
      restore: () => library.restoreSubsonicTracksFromSourceUnavailable(source.id)
    } : {
      upsert: () => library.upsertJellyfinTracks(source.id, tracks),
      markMissing: () => library.markMissingJellyfinTracksUnavailable(source.id, new Set(['here'])),
      unreachable: () => library.markJellyfinTracksUnreachable(source.id),
      restore: () => library.restoreJellyfinTracksFromSourceUnavailable(source.id)
    }
    const state = (path: string) => { const track = library.getTrackByPath(path)!; return [track.is_available, track.availability_reason] }
    await calls.upsert()
    await calls.markMissing()
    assert.deepEqual(state(removed), [0, 'missing_upstream'])

    await calls.unreachable()
    assert.deepEqual(state(present), [0, 'source_unavailable'])
    assert.deepEqual(state(removed), [0, 'missing_upstream'], 'an outage keeps the earlier reason')

    await calls.restore()
    assert.deepEqual(state(present), [1, null], 'a passing ping restores outage-hidden tracks')
    assert.deepEqual(state(removed), [0, 'missing_upstream'], 'reaching the server does not prove a removed track is back')
  })
}

test('Plex outage recovery restores only outage-hidden tracks, even when the catalog then fails', async t => {
  await setupEmptyLibrary(t)
  const credentials: PlexCredentials = {
    account: { clientId: 'client', token: 'account-token', accountId: 'account', username: 'listener' },
    server: { id: 'server', name: 'Home', owned: true, token: 'server-token', connections: [{ uri: 'https://plex.test', local: true, relay: false }] },
    baseUrl: 'https://plex.test'
  }
  const source = await library.savePlexSource({ name: 'Music', base_url: credentials.baseUrl, username: 'listener', account_id: 'account',
    server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: JSON.stringify(credentials) })
  const present = `plex://${source.id}/10`, removed = `plex://${source.id}/20`
  await library.upsertPlexTracks(source.id, [
    createRemoteTrack({ path: present, source_track_id: '10', title: 'Still here', artist: 'Artist', album: 'Album' }),
    createRemoteTrack({ path: removed, source_track_id: '20', title: 'Removed', artist: 'Artist', album: 'Album' })
  ])
  await library.markMissingPlexTracksUnavailable(source.id, new Set(['10']))
  let server: 'offline' | 'incomplete catalog' = 'offline'
  const plex = new PlexSources({ library, artwork: async () => { throw new Error('Outage test must not request artwork') }, encrypt: value => value, decrypt: value => value, openExternal: async () => {}, changed: () => {},
    beginLibrarySync: () => 'sync', finishLibrarySync: async () => {},
    request: { fetch: async url => {
      if (server === 'offline') throw new TypeError('fetch failed')
      if (url.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'server' } })
      if (url.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '2', title: 'Music', type: 'artist' }] } })
      return Response.json({ MediaContainer: { totalSize: 10, size: 0 } })
    } } })
  t.after(() => plex.dispose())
  const state = (path: string) => { const track = library.getTrackByPath(path)!; return [track.is_available, track.availability_reason] }

  await assert.rejects(plex.sync(source.id))
  assert.deepEqual(state(present), [0, 'source_unavailable'])
  assert.deepEqual(state(removed), [0, 'missing_upstream'], 'an outage keeps the earlier reason')

  server = 'incomplete catalog'
  await assert.rejects(plex.sync(source.id), /incomplete/)
  assert.deepEqual(state(present), [1, null], 'reaching the server again restores outage-hidden tracks')
  assert.deepEqual(state(removed), [0, 'missing_upstream'], 'reaching the server does not prove a removed track is back')
})

test('Plex rating sync persists half-stars and opt-in per library while favorites remain independent', async t => {
  await setupEmptyLibrary(t)
  const input = { name: 'Music', base_url: 'https://plex.test', username: 'listener', account_id: 'account',
    server_id: 'server', library_id: '2', library_name: 'Music', secret_encrypted: 'encrypted' }
  const source = await library.savePlexSource(input)
  const other = await library.savePlexSource({ ...input, library_id: '3' })
  const ref = { provider: 'plex' as const, sourceId: source.id }
  const otherRef = { provider: 'plex' as const, sourceId: other.id }
  const path = `plex://${source.id}/123`, otherPath = `plex://${other.id}/456`
  for (const [id, trackPath, trackId] of [[source.id, path, '123'], [other.id, otherPath, '456']] as const) {
    await library.upsertPlexTracks(id, [createRemoteTrack({ path: trackPath, source_track_id: trackId, title: 'Song', artist: 'Artist', album: 'Album' })])
    await library.addFavorite(trackPath)
  }
  await library.setTrackRatingForPaths([path], 4.5)
  assert.equal(library.getProviderSyncSetting(ref), null)
  const credentials: PlexCredentials = { account: { accountId: 'account', clientId: 'client', username: 'listener', token: 'account-token' },
    server: { id: 'server', name: 'Server', token: 'server-token', owned: true, connections: [] }, baseUrl: input.base_url }
  let serverRating = 1
  let requests = 0
  const writes: string[] = []
  const options = { fetch: async (url: URL, init: RequestInit) => {
    requests++
    assert.equal(new Headers(init.headers).get('X-Plex-Token'), 'server-token')
    if (url.pathname === '/:/rate') {
      assert.equal(init.method, 'PUT')
      assert.equal(url.searchParams.get('key'), '123')
      serverRating = Number(url.searchParams.get('rating'))
      writes.push(String(serverRating))
      return new Response(null, { status: 204 })
    }
    assert.ok(['/library/sections/2/all', '/library/metadata/123'].includes(url.pathname))
    return new Response(JSON.stringify({ MediaContainer: { totalSize: 1, Metadata: [
      { type: 'track', ratingKey: '123', librarySectionID: 2, userRating: serverRating }
    ] } }), { headers: { 'Content-Type': 'application/json' } })
  } }
  const service = new ProviderStateSync({
    sources: () => [ref, otherRef], fingerprint: () => 'account/server/library',
    setting: library.getProviderSyncSetting, setSetting: library.setProviderSyncSetting,
    tracks: library.getProviderSyncTracks, track: (ref, path) => library.getProviderSyncTracks(ref, path)[0],
    baselines: library.getProviderSyncBaselines, saveBaseline: library.saveProviderSyncBaseline,
    persist: library.persistLibraryDatabase, changed: () => {},
    client: async target => {
      assert.equal(target.sourceId, source.id, 'an opted-out library receives no requests')
      return { read: ids => fetchPlexUserStates(credentials, '2', options, ids),
        write: (id, field, value) => {
          assert.equal(field, 'rating', 'Plex must never receive a favorite write')
          return writePlexRating(credentials, id, value as number | null, options)
        } }
    },
    applyLocal: async (path, field, value) => {
      assert.equal(field, 'rating', 'incoming Plex state must not edit favorites')
      await library.setTrackRatingForPaths([path], value as number | null)
    }
  })
  t.after(() => service.close())
  await service.refresh(ref)
  assert.equal(requests, 0)
  const review = await service.review(ref)
  assert.equal(review.differences.length, 1)
  await service.apply(review.token, { [review.differences[0].key]: 'local' })
  assert.equal(serverRating, 9)
  assert.deepEqual(writes, ['9'])
  assert.equal(service.enabled(otherRef), false)
  library.closeDatabase()
  await library.initDatabase()
  assert.equal(service.enabled(ref), true)
  assert.equal(library.getProviderSyncBaselines(ref).get(JSON.stringify([path, 'rating'])), 4.5)
  serverRating = 7
  await service.refresh(ref)
  assert.equal(library.getProviderSyncTracks(ref)[0].rating, 3.5)
  await library.removeFavorite(path)
  await service.refresh(ref)
  assert.equal(serverRating, 7)
  assert.deepEqual(writes, ['9'], 'unfavoriting must not clear or replace the rating')
  assert.ok(library.getFavoritePaths().includes(otherPath))
  await service.edit(ref, path, 'rating', null)
  assert.equal(serverRating, 0)
  assert.equal(library.getProviderSyncTracks(ref)[0].rating, null)
  await service.disable(ref)
  serverRating = 9
  await service.refresh(ref)
  assert.equal(library.getProviderSyncTracks(ref)[0].rating, null)
  assert.equal(library.getProviderSyncBaselines(ref).size, 0)
  assert.ok(library.getFavoritePaths().includes(otherPath))
})

test('server playlist opt-in hides existing imports everywhere, persists, and never removes their stored content', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'One', base_url: 'https://one.test', username: 'user', secret_encrypted: 'one', enabled: 1 })
  const other = await library.createSubsonicSource({ name: 'Two', base_url: 'https://two.test', username: 'user', secret_encrypted: 'two', enabled: 1 })
  const ref = { provider: 'subsonic' as const, sourceId: source.id }
  const otherRef = { provider: 'subsonic' as const, sourceId: other.id }
  const local = await library.createPlaylist('Local')
  const path = `subsonic://${source.id}/track/a`
  await library.upsertSubsonicTracks(source.id, [createRemoteTrack({ path, source_track_id: 'a', title: 'Song', artist: 'Artist', album: 'Album' })])
  const snapshot = { id: 'mix', name: 'Server', writable: true, tracks: [{ path }] }
  await library.applyRemotePlaylists(ref, [snapshot], { prune: true })
  await library.applyRemotePlaylists(otherRef, [{ ...snapshot, name: 'Other server', tracks: [] }], { prune: true })
  assert.equal(library.remotePlaylistsEnabled(ref), false)
  assert.deepEqual(library.getPlaylists().map(p => p.id), [local.id])
  assert.equal(library.getCompanionApiPlaylistPage(0, 20).total, 1)
  assert.deepEqual(library.getPlaylistsContainingTrack(path), [])
  await library.setRemotePlaylistsEnabled(ref, true)
  const remote = library.getPlaylists().find(p => p.remote)!
  assert.equal(remote.remote!.writable, true)
  assert.equal(library.getPlaylists().length, 2)
  const entry = library.getPlaylistTrackEntries(remote.id)[0]
  assert.equal(library.getCompanionApiPlaylistPage(0, 20).total, 2)
  assert.deepEqual(library.getPlaylistsContainingTrack(path), [remote.id])
  library.closeDatabase(); await library.initDatabase()
  assert.equal(library.remotePlaylistsEnabled(ref), true)
  assert.equal(library.remotePlaylistsEnabled(otherRef), false)
  await library.setRemotePlaylistsEnabled(ref, false)
  assert.deepEqual(library.getPlaylists().map(p => p.id), [local.id])
  assert.deepEqual(library.getPlaylistTrackEntries(remote.id), [])
  assert.deepEqual(library.getPlaylistTracks(remote.id), [])
  assert.equal(library.getCompanionApiPlaylistTarget(remote.id), null)
  assert.deepEqual(library.getPlaylistsContainingTracks([path]), [])
  assert.equal(library.getRemotePlaylistLocal(remote.id)!.tracks[0].entryId, entry.id)
  await library.setRemotePlaylistsEnabled(ref, true)
  assert.equal(library.getPlaylistTrackEntries(remote.id)[0].id, entry.id)
  assert.equal(library.getProviderSyncSetting(ref), null, 'playlist opt-in must not enable favorites/ratings')
  await library.updateSubsonicSource(source.id, { secret_encrypted: 'different-account-secret' })
  assert.equal(library.remotePlaylistsEnabled(ref), false)
  assert.deepEqual(library.getPlaylists().map(p => p.id), [local.id])
})

test('remote playlist refresh preserves occurrence ids, exact duplicate removal and atomic mirrors', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createSubsonicSource({ name: 'One', base_url: 'https://one.test', username: 'user', secret_encrypted: 'one', enabled: 1 })
  const ref = { provider: 'subsonic' as const, sourceId: source.id }
  await library.setRemotePlaylistsEnabled(ref, true)
  const snapshot = { id: 'mix', name: 'Mix', writable: true, tracks: ['a', 'b', 'a'].map(id => ({ path: `subsonic://${source.id}/track/${id}` })) }
  await library.applyRemotePlaylists(ref, [snapshot], { prune: true })
  const id = library.getPlaylists()[0].id
  const before = library.getRemotePlaylistLocal(id)!
  assert.deepEqual(await library.applyRemotePlaylists(ref, [snapshot], { prune: true }), { created: 0, updated: 0, removed: 0 })
  assert.deepEqual(library.getRemotePlaylistLocal(id)!.tracks, before.tracks)
  const moved = [before.tracks[2], before.tracks[1], before.tracks[0]]
  await library.applyRemotePlaylists(ref, [{ ...snapshot, tracks: moved }])
  assert.deepEqual(library.getRemotePlaylistLocal(id)!.tracks.map(t => t.entryId), moved.map(t => t.entryId))
  await library.applyRemotePlaylists(ref, [{ ...snapshot, tracks: moved.slice(0, 2) }])
  assert.deepEqual(library.getRemotePlaylistLocal(id)!.tracks.map(t => t.entryId), [before.tracks[2].entryId, before.tracks[1].entryId])
  await assert.rejects(library.applyRemotePlaylists(ref, [{ ...snapshot, name: 'Should roll back', tracks: [{ path: null as unknown as string }] }]))
  assert.equal(library.getRemotePlaylistLocal(id)!.name, 'Mix')
  assert.equal(library.getRemotePlaylistLocal(id)!.tracks.length, 2)
  assert.equal(library.getSyncPlaylistsState().playlists.length, 0, 'server mirrors must not become mobile-owned playlists')
})

test('Jellyfin playlist opt-in and delete permission persist independently of Subsonic and favorites', async t => {
  await setupEmptyLibrary(t)
  const source = await library.createJellyfinSource({ name: 'Jellyfin', base_url: 'https://jellyfin.test', username: 'user', secret_encrypted: 'one', enabled: 1 })
  const subsonic = await library.createSubsonicSource({ name: 'Navidrome', base_url: 'https://navidrome.test', username: 'user', secret_encrypted: 'two', enabled: 1 })
  const ref = { provider: 'jellyfin' as const, sourceId: source.id }
  const other = { provider: 'subsonic' as const, sourceId: subsonic.id }
  const local = await library.createPlaylist('Local')
  const snapshot = { id: 'shared', name: 'Shared', writable: true, deletable: false,
    tracks: [{ path: `jellyfin://${source.id}/track/song` }] }
  await library.applyRemotePlaylists(ref, [snapshot])
  await library.applyRemotePlaylists(other, [{ ...snapshot, tracks: [], deletable: undefined }])
  assert.equal(library.remotePlaylistsEnabled(ref), false)
  assert.deepEqual(library.getPlaylists().map(p => p.id), [local.id])
  await library.setRemotePlaylistsEnabled(ref, true)
  const mirror = library.getPlaylists().find(p => p.remote?.provider === 'jellyfin')!
  assert.equal(mirror.remote!.writable, true)
  assert.equal(mirror.remote!.deletable, false)
  library.closeDatabase(); await library.initDatabase()
  assert.equal(library.getRemotePlaylistLocal(mirror.id)!.deletable, false)
  assert.equal(library.remotePlaylistsEnabled(ref), true)
  assert.equal(library.remotePlaylistsEnabled(other), false)
  assert.equal(library.getProviderSyncSetting(ref), null)
  await library.setRemotePlaylistsEnabled(ref, false)
  assert.deepEqual(library.getPlaylists().map(p => p.id), [local.id])
  await library.setRemotePlaylistsEnabled(ref, true)
  const changed = await library.applyRemotePlaylists(ref, [{ ...snapshot, writable: false, deletable: true }])
  assert.equal(changed.updated, 1, 'permission-only changes must update the mirror')
  assert.equal(library.getPlaylists().find(p => p.id === mirror.id)!.remote!.deletable, true)
  assert.equal(library.getRemotePlaylistLocal(mirror.id)!.writable, false)
  await library.setRemotePlaylistsEnabled(other, true)
  assert.equal(library.getPlaylists().find(p => p.remote?.provider === 'subsonic')!.remote!.deletable, true)
  await library.deleteJellyfinSource(source.id, false)
  assert.equal(library.getRemotePlaylistLocal(mirror.id), null)
  assert.equal(library.getPlaylists().length, 2, 'removing Jellyfin must leave local and Subsonic playlists alone')
})

test('Atmos refresh targets old local entries and preserves tags and failed-probe metadata', async (t) => {
  const dir = await setupEmptyLibrary(t)
  const valid = join(dir, 'valid.wav')
  const unknown = join(dir, 'unknown.wav')
  const broken = join(dir, 'broken.m4a')
  await writeTaggedWavFixture(valid, 'Source title', 'Source artist')
  await writeTaggedWavFixture(unknown, 'Unknown channels', 'Source artist')
  await writeFile(broken, 'invalid media')
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  const insert = directDb.prepare(`INSERT INTO tracks
    (path, title, artist, album, duration, format, channels, codec, codec_profile, is_atmos_joc,
     is_iamf, source_type, is_available, bpm, musical_key, added_at, modified_at)
    VALUES (?, 'Keep title', 'Keep artist', 'Keep album', 123, ?, ?, ?, 'Keep profile', ?, ?, ?, ?, 120, 'C', 1, 1)`)
  insert.run(valid, 'm4a', 6, 'eac3', 0, 0, 'local', 1)
  insert.run(unknown, 'm4a', null, null, 0, 0, 'local', 1)
  insert.run(broken, 'm4a', 6, 'E-AC-3', 0, 0, 'local', 1)
  for (const [name, format, channels, codec, atmos, iamf, source, available] of [
    ['stereo', 'm4a', 2, 'aac', 0, 0, 'local', 1],
    ['known-atmos', 'm4a', 6, 'eac3', 1, 0, 'local', 1],
    ['iamf', 'mp4', 12, 'iamf', 0, 1, 'local', 1],
    ['remote', 'm4a', 6, 'eac3', 0, 0, 'subsonic', 1],
    ['unavailable', 'm4a', 6, 'eac3', 0, 0, 'local', 0],
    ['ordinary-flac', 'flac', 2, 'flac', 0, 0, 'local', 1]
  ]) insert.run(join(dir, String(name)), format, channels, codec, atmos, iamf, source, available)
  directDb.close()
  const snapshotDb = new TestSqliteDatabase(join(dir, 'library.db'))
  const beforeBroken = snapshotDb.prepare('SELECT * FROM tracks WHERE path=?').get(broken)
  const notifications: unknown[] = []
  const result = await library.refreshAtmosMetadataOnce({ onComplete: value => notifications.push(value) })
  assert.deepEqual(result, { scanned: 3, updated: 2, errors: 1 })
  assert.deepEqual(notifications, [result])
  const updated = library.getTrackByPath(valid)!
  assert.equal(updated.codec, 'pcm_s16le')
  assert.equal(updated.channels, 1)
  assert.equal(updated.title, 'Keep title')
  assert.equal(updated.artist, 'Keep artist')
  assert.equal(updated.duration, 123)
  assert.equal(updated.bpm, 120)
  assert.equal(updated.musical_key, 'C')
  assert.equal(updated.codec_profile, 'Keep profile')
  assert.deepEqual(snapshotDb.prepare('SELECT * FROM tracks WHERE path=?').get(broken), beforeBroken)
  snapshotDb.close()
  assert.equal(library.getAppMeta('atmos_ffprobe_6_1_refresh_v1_done'), '1')
  assert.equal(await library.refreshAtmosMetadataOnce(), null)
})

test('interrupted Atmos refresh leaves its migration pending', async (t) => {
  await setupEmptyLibrary(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(library.refreshAtmosMetadataOnce({ signal: controller.signal }))
  assert.equal(library.getAppMeta('atmos_ffprobe_6_1_refresh_v1_done'), null)
})

test('external Atmos sample imports and refreshes using the bundled probe', {
  skip: !process.env.ASTRA_ATMOS_TEST_FILE
}, async (t) => {
  const dir = await setupEmptyLibrary(t)
  const musicDir = join(dir, 'music')
  await mkdir(musicDir)
  const file = join(musicDir, 'sample.m4a')
  await copyFile(process.env.ASTRA_ATMOS_TEST_FILE!, file)
  const scan = await library.scanFolder(musicDir)
  assert.equal(scan.errors, 0)
  const imported = library.getTrackByPath(file)!
  assert.equal(imported.codec, 'eac3')
  assert.equal(imported.codec_profile, 'Dolby Digital Plus + Dolby Atmos')
  assert.equal(imported.channels, 6)
  assert.equal(imported.is_atmos_joc, 1)
  const directDb = new TestSqliteDatabase(join(dir, 'library.db'))
  directDb.prepare('UPDATE tracks SET is_atmos_joc=0, codec_profile=NULL WHERE path=?').run(file)
  directDb.close()
  const result = await library.refreshAtmosMetadataOnce()
  assert.deepEqual(result, { scanned: 1, updated: 1, errors: 0 })
  assert.deepEqual(library.getTrackByPath(file), imported)
})
