import { isAtmosJocStream, parseFfprobeAudioMetadata, type FfprobeAudioMetadata } from '../../shared/audio/ffprobeMetadata'
import { ATMOS_METADATA_REFRESH_KEY, runAtmosMetadataRefreshOnce, supportsAtmosMetadataRefresh, type AtmosRefreshResult } from './atmosMetadataRefresh'
import type { RemotePlaylistDestination, RemotePlaylistLink, RemotePlaylistLocal, RemotePlaylistSnapshot } from '../../types/remotePlaylists'
import type { PlexSource } from '../../types/plex'
import * as mm from 'music-metadata'
import { app, powerMonitor } from 'electron'
import { join, extname, basename, dirname, isAbsolute as isAbsolutePath, normalize as normalizePath, resolve as resolvePath, relative as relativePath, sep as pathSep } from 'path'
import { readdir, stat, mkdir, writeFile, readFile, access, rm, mkdtemp, copyFile, open } from 'fs/promises'
import type { Dirent, Stats } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { execFile, type ExecFileOptions } from 'child_process'
import { tmpdir, cpus, availableParallelism } from 'os'
import { createRequire } from 'module'
import { parsePlaylistDocument, type ParsedPlaylistEntry, type PlaylistImportDetectedFormat } from './playlistImport'
import {
  normalizePlaylistPathForLookup,
  resolveImportedPlaylistEntryPaths,
  stripPlaylistEntryOuterQuotes
} from './playlistPathResolver'
import { getMusicMetadataParseOptions, musicMetadataFromFfprobe } from '../utils/musicMetadata'
import { compareBaseLocaleText } from '../../shared/localeSort'
import { collectIamfStreamStats } from '../../shared/iamf/obuWalker'
import { mp4HasIamfTrack, readMp4DurationSeconds } from '../../shared/iamf/mp4'
import {
  buildAlbumIdentityKeyByTrackId,
  buildAlbumIdentityKeyFromTrack as buildFallbackAlbumIdentityKeyFromTrack,
  groupTracksByAlbumIdentity,
  type AlbumGroupingMode
} from '../../shared/library/albumGrouping'
import {
  isAlbumGroupEligible,
  type AlbumEligibilityOptions
} from '../../shared/library/albumEligibility'
import {
  getArtistImageKey,
  isSupportedArtistImageExtension,
  pickBestArtistImageCandidate,
  resolveArtistArtwork,
  type ArtistArtworkSource,
  type ArtistImageCandidate
} from '../../shared/library/artistImages'
import {
  buildArtistIdentityIndex,
  deserializeArtistNames,
  formatArtistNames,
  normalizeArtistDisplay,
  normalizeIdentityKey,
  normalizeArtistNames,
  resolveArtistCredit,
  resolveTrackArtistNames,
  type ArtistIdentityIndex,
  serializeArtistNames
} from '../../shared/library/artistCredits'
import { buildTrackSyncKey, normalizeSyncKeyPart } from '../../shared/sync/identity'
import type {
  SyncFavorite,
  SyncKeyTombstone,
  SyncPlaylist,
  SyncPlaylistEntry,
  SyncUidTombstone
} from '../../types/phoneSync'
import {
  normalizeDynamicPlaylistRules,
  serializeDynamicPlaylistRules,
  dynamicPlaylistConditions,
  type DynamicPlaylistRules,
  type DynamicPlaylistNode,
  type DynamicPlaylistCondition,
  type DynamicPlaylistDateField,
  type DynamicPlaylistNumericField,
  type DynamicPlaylistRulesV2,
  type DynamicPlaylistSortField,
  type DynamicPlaylistTextField,
  type PlaylistKind
} from '../../shared/playlists/dynamicPlaylist'
import { normalizeTrackRating, type TrackRatingEntry, type RatingPreferences, type RatingEditResult } from '../../shared/ratings/trackRating'
import { extractRatingTag } from '../utils/ratingTags'
import { writeRatingToFile } from './ratingFileWriter'
import type { ProviderSyncRef, ProviderSyncTrack, ProviderSyncField, ProviderSyncValue } from '../../types/providerSync'
import {
  LISTENING_STATS_TRANSFER_VERSION,
  createEmptyListeningStatsImportResult,
  createStatsTransferTrackDictionary,
  decodeListeningCountsPayload,
  decodeListeningHistoryPayload,
  encodeListeningCountsPayload,
  encodeListeningHistoryPayload,
  shouldReplaceRating,
  type ListeningCountsPayload,
  type ListeningHistoryPayload,
  type ListeningStatsImportResult,
  type StatsTransferFavoriteTuple,
  type StatsTransferPlayTuple,
  type StatsTransferRatingTuple,
  type StatsTransferSegmentTuple,
  type StatsTransferSessionTuple,
  type StatsTransferTrackIdentity,
  type StatsTransferTrackTuple
} from '../../shared/stats/statsTransfer'
import {
  importOriginId,
  importSessionKey,
  isValidImportSource,
  type ListeningImportFile
} from '../../shared/stats/listeningImportFile'
import {
  isAlbumNewForLatestSync,
  isTrackNewForLatestSync,
  type LatestLibrarySyncSummary
} from './libraryLatestSync'
import { sanitizeLyricsLines } from './lyricsParsing'
import type { HomeDashboard, HomeDashboardQuery, HomeReleaseSummary, HomePlaybackSourceSummary } from '../../types/home'
import type { PlaybackSourceContext } from '../../types/playbackSource'
import { normalizePlaybackSourceContext, playbackSourceKey } from '../../shared/home/playbackSources'
import { getLocalDayKey, HOME_SHELF_ITEM_LIMIT, selectHomeRediscovery } from '../../shared/home/homeDashboard'
import type { LyricsFormat, LyricsLine, LyricsProvider } from '../../types/lyrics'
import type {
  JellyfinSourceLastStatus,
  RemoteSourceCounts,
  SourceErrorKind,
  SubsonicSourceLastStatus,
  TrackSourceType
} from '../../types/subsonic'
import type { IntegrityScanScope } from '../../types/libraryIntegrity'
import type {
  ListeningHistoryStatus,
  ListeningSessionCheckpoint,
  ListeningSessionCheckpointResult,
  ImportedListeningSource,
  ImportedListeningSourceRemoval,
  ListeningStatsActivityBucket,
  ListeningStatsApplyRequest,
  ListeningStatsBucketGranularity,
  ListeningStatsDashboard,
  ListeningStatsExportBundle,
  ListeningStatsExportRequest,
  ListeningStatsQuery,
  ListeningStatsTransferAvailability,
  ListeningStatsRange,
  ListeningStatsRankedAlbum,
  ListeningStatsRankedArtist,
  ListeningStatsRankedTrack,
  ListeningStatsRankingMetric
} from '../../types/listeningStats'
import {
  filterIntegrityTargetsByScope,
  type IntegrityScanTrackTarget
} from './libraryIntegrity'
import { extractReplayGainDb } from '../utils/replayGain'

interface BetterSqliteDatabaseConstructor {
  new(filename: string, options?: { timeout?: number; fileMustExist?: boolean }): BetterSqliteDatabase
}

interface BetterSqliteDatabase {
  inTransaction: boolean
  prepare(sql: string): BetterSqliteStatement
  exec(sql: string): BetterSqliteDatabase
  pragma(sql: string): unknown
  function(name: string, options: { deterministic?: boolean; varargs?: boolean }, fn: (...args: unknown[]) => unknown): BetterSqliteDatabase
  close(): BetterSqliteDatabase
}

interface BetterSqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
  iterate(...params: unknown[]): IterableIterator<unknown>
}

const require = createRequire(import.meta.url)
const BetterSqliteDatabase = require('better-sqlite3') as BetterSqliteDatabaseConstructor

// Supported audio extensions
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.flac', '.wav', '.ogg', '.aac', '.m4a',
  '.opus', '.wma', '.aiff', '.alac', '.ape', '.wv',
  // Eclipsa Audio: standalone IAMF bitstreams, and IAMF-in-MP4 (only .mp4
  // files with an IAMF audio track are indexed — see extractMetadata).
  '.iamf', '.mp4'
])

function isAppleDoubleFileName(fileName: string): boolean {
  return fileName.startsWith('._')
}

function isSupportedAudioFileName(fileName: string): boolean {
  return !isAppleDoubleFileName(fileName) && AUDIO_EXTENSIONS.has(extname(fileName).toLowerCase())
}

const FOLDER_ARTWORK_BASENAME_PRIORITY = [
  'cover',
  'folder',
  'front',
  'album',
  'artwork',
  'albumart'
] as const
const FOLDER_ARTWORK_EXTENSION_PRIORITY = [
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp'
] as const
const FOLDER_ARTWORK_BASENAME_RANK = new Map<string, number>(
  FOLDER_ARTWORK_BASENAME_PRIORITY.map((name, index) => [name, index])
)
const FOLDER_ARTWORK_EXTENSION_RANK = new Map<string, number>(
  FOLDER_ARTWORK_EXTENSION_PRIORITY.map((extension, index) => [extension, index])
)
const LISTENING_HISTORY_GENERATION_META_KEY = 'listening_history_generation_v1'
const LISTENING_HISTORY_STARTED_AT_META_KEY = 'listening_history_started_at_v1'
// Identifies this install as the origin of the play counts it records, so counts from
// several machines can be summed without any of them being counted twice.
const INSTALL_ID_META_KEY = 'install_id_v1'
const PLAY_ORIGIN_BACKFILL_META_KEY = 'track_play_origins_backfilled_v1'
const LISTENING_STATS_TOP_LIMIT = 10

export interface DbTrack {
  id: number
  path: string
  album_identity_key?: string
  is_new: boolean
  title: string
  artist: string
  artist_names: string[]
  album: string
  album_artist: string | null
  album_artist_names: string[]
  duration: number
  track_number: number | null
  track_total: number | null
  disc_number: number | null
  disc_total: number | null
  year: number | null
  genre: string | null
  genres: string[]
  artwork_hash: string | null
  base_artwork_hash?: string | null
  format: string
  sample_rate: number | null
  bit_depth: number | null
  bitrate: number | null
  channels: number | null
  codec: string | null
  codec_profile: string | null
  is_atmos_joc: number | null
  is_iamf?: number | null
  replaygain_track_gain_db: number | null
  replaygain_album_gain_db: number | null
  bpm: number | null
  musical_key: string | null
  source_type: TrackSourceType
  source_id: number | null
  source_track_id: string | null
  source_path: string | null
  is_available: number
  availability_reason: string | null
  file_created_at: number | null
  play_count: number
  last_played_at: number | null
  added_at: number
  modified_at: number
}

export interface LibraryTrackPageRequest {
  offset?: number
  limit?: number
}

export interface LibraryTrackPage {
  tracks: DbTrack[]
  offset: number
  limit: number
  total: number
  nextOffset: number
  hasMore: boolean
}

interface DbTrackRow extends Omit<DbTrack, 'is_new' | 'artist_names' | 'album_artist_names' | 'genres'> {
  artist_names_json: string | null
  album_artist_names_json: string | null
  genre_names_json: string | null
  sync_session_key: string | null
  latest_sync_dismissed_at: number | null
}

export interface SubsonicSourceRow {
  id: number
  name: string
  base_url: string
  username: string
  secret_encrypted: string
  enabled: number
  last_status: SubsonicSourceLastStatus
  last_error: string | null
  last_error_kind: SourceErrorKind | null
  last_sync_at: number | null
  last_checked_at: number | null
  created_at: number
  updated_at: number
}

export interface SubsonicSourcePublic {
  id: number
  name: string
  base_url: string
  username: string
  enabled: number
  last_status: SubsonicSourceLastStatus
  last_error: string | null
  last_error_kind: SourceErrorKind | null
  last_sync_at: number | null
  last_checked_at: number | null
  created_at: number
  updated_at: number
  has_stored_secret: boolean
}

export interface JellyfinSourceRow {
  id: number
  name: string
  base_url: string
  username: string
  secret_encrypted: string
  enabled: number
  last_status: JellyfinSourceLastStatus
  last_error: string | null
  last_error_kind: SourceErrorKind | null
  last_sync_at: number | null
  last_checked_at: number | null
  created_at: number
  updated_at: number
}

export type PlexSourceRow = Omit<PlexSource, 'has_stored_secret'> & { secret_encrypted: string; deleted: number }

function publicPlexSource(row: PlexSourceRow): PlexSource {
  const { secret_encrypted, deleted: _deleted, ...source } = row
  return { ...source, last_error_kind: normalizeSourceErrorKind(source.last_error_kind), has_stored_secret: !!secret_encrypted }
}

function normalizeSourceErrorKind(value: unknown): SourceErrorKind | null {
  return value === 'auth' || value === 'unreachable' || value === 'sync' ? value : null
}
export function listPlexSources(): PlexSource[] {
  return (db?.all<PlexSourceRow>('SELECT * FROM plex_sources WHERE deleted = 0 ORDER BY created_at, id') ?? []).map(publicPlexSource)
}
export function getPlexSourceById(id: number): PlexSourceRow | null {
  return db?.get<PlexSourceRow>('SELECT * FROM plex_sources WHERE id = ? AND deleted = 0', [id]) ?? null
}
export async function savePlexSource(input: Pick<PlexSourceRow, 'name' | 'base_url' | 'username' | 'account_id' | 'server_id' | 'library_id' | 'library_name' | 'secret_encrypted'>): Promise<PlexSource> {
  if (!db) throw new Error('Database not initialized')
  const now = Date.now()
  db.run(`INSERT INTO plex_sources (name, base_url, username, account_id, server_id, library_id, library_name, secret_encrypted, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, server_id, library_id) DO UPDATE SET
      name = excluded.name, base_url = excluded.base_url, username = excluded.username,
      library_name = excluded.library_name, secret_encrypted = excluded.secret_encrypted,
      enabled = 1, deleted = 0, last_status = 'unknown', last_error = NULL, last_error_kind = NULL, updated_at = excluded.updated_at`,
  [input.name, input.base_url, input.username, input.account_id, input.server_id, input.library_id, input.library_name, input.secret_encrypted, now, now])
  // A retained lower-ID library may have been reconnected after its playlist
  // collection moved to another library. Move the existing collection with it.
  const peers = listPlexSources().filter(source => source.account_id === input.account_id && source.server_id === input.server_id).sort((a, b) => a.id - b.id)
  for (const peer of peers.slice(1)) {
    db.run("UPDATE playlists SET remote_source_id = ? WHERE remote_source_type = 'plex' AND remote_source_id = ?", [peers[0].id, peer.id])
    db.run("UPDATE remote_playlist_sync SET source_id = ? WHERE provider = 'plex' AND source_id = ?", [peers[0].id, peer.id])
  }
  await saveDatabase()
  return publicPlexSource(db.get<PlexSourceRow>('SELECT * FROM plex_sources WHERE account_id = ? AND server_id = ? AND library_id = ?',
    [input.account_id, input.server_id, input.library_id])!)
}
export async function updatePlexSource(id: number, input: Partial<Pick<PlexSourceRow,
  'name' | 'base_url' | 'secret_encrypted' | 'enabled' | 'last_status' | 'last_error' | 'last_error_kind' | 'last_sync_at' | 'last_checked_at'>>): Promise<PlexSource> {
  const current = getPlexSourceById(id)
  if (!db || !current) throw new Error('Plex source not found.')
  const allowed = ['name', 'base_url', 'secret_encrypted', 'enabled', 'last_status', 'last_error', 'last_error_kind', 'last_sync_at', 'last_checked_at'] as const
  const keys = allowed.filter(key => input[key] !== undefined)
  if (keys.length) db.run(`UPDATE plex_sources SET ${keys.map(key => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    [...keys.map(key => input[key]!), Date.now(), id],
    // Credential renewal and status don't change the stored library. Visibility does.
    { affectsLibrary: input.enabled !== undefined && input.enabled !== current.enabled })
  await saveDatabase()
  return publicPlexSource(getPlexSourceById(id)!)
}
export async function markPlexTracksAvailability(id: number, available: boolean, reason: string | null): Promise<void> {
  db?.run(`UPDATE tracks SET is_available = ?, availability_reason = ?, modified_at = ? WHERE source_type = 'plex' AND source_id = ?`,
    [available ? 1 : 0, available ? null : reason, Date.now(), id])
  await saveDatabase()
}
/** An outage hides only playable tracks, keeping other reasons, so recovery can't revive a removed track. */
export async function markPlexTracksUnreachable(id: number): Promise<void> {
  const changes = db?.run(`UPDATE tracks SET is_available = 0, availability_reason = 'source_unavailable', modified_at = ?
    WHERE source_type = 'plex' AND source_id = ? AND is_available = 1`, [Date.now(), id]).changes ?? 0
  if (changes > 0) await saveDatabase()
}
/** Undo an outage once the server answers again. Missing, disabled and deleted tracks stay unavailable. */
export async function restorePlexTracksFromSourceUnavailable(id: number): Promise<void> {
  const changes = db?.run(`UPDATE tracks SET is_available = 1, availability_reason = NULL, modified_at = ?
    WHERE source_type = 'plex' AND source_id = ? AND is_available = 0 AND availability_reason = 'source_unavailable'`,
  [Date.now(), id]).changes ?? 0
  if (changes > 0) await saveDatabase()
}
export async function markMissingPlexTracksUnavailable(id: number, seen: Set<string>): Promise<void> {
  if (!db) return
  const rows = db.all<{ path: string; source_track_id: string }>(`SELECT path, source_track_id FROM tracks
    WHERE source_type = 'plex' AND source_id = ?
      AND (is_available IS NOT 0 OR availability_reason IS NOT 'missing_upstream')`, [id])
  beginLibraryWriteTransaction()
  try {
    for (const row of rows) if (!seen.has(row.source_track_id)) db!.run(
      "UPDATE tracks SET is_available = 0, availability_reason = 'missing_upstream', modified_at = ? WHERE path = ?", [Date.now(), row.path])
    commitLibraryWriteTransaction()
  } catch (error) { rollbackLibraryWriteTransaction(); throw error }
  await saveDatabase()
}
/**
 * The tracks that removing a server with "Delete them" deletes: everything it brought in,
 * including tracks it no longer has. A Subsonic or Jellyfin source also takes rows under its
 * path prefix, and the last one of its kind takes tracks from before sources had ids.
 */
function purgedTrackScope(provider: RemoteSourceCounts['provider'], sourceId: number): { where: string; params: unknown[] } {
  if (provider === 'plex') return { where: "source_type = 'plex' AND source_id = ?", params: [sourceId] }
  const exists = !!(provider === 'subsonic' ? getSubsonicSourceById(sourceId) : getJellyfinSourceById(sourceId))
  const others = Number(db?.get<{ count?: unknown }>(`SELECT COUNT(*) AS count FROM ${provider}_sources WHERE id <> ?`, [sourceId])?.count ?? 0)
  const includeUnknownSourceTracks = exists && Number.isFinite(others) && others <= 0
  return {
    where: includeUnknownSourceTracks
      ? `((source_type = '${provider}' AND (source_id = ? OR source_id IS NULL)) OR path LIKE ?)`
      : `((source_type = '${provider}' AND source_id = ?) OR path LIKE ?)`,
    params: [sourceId, `${provider}://${sourceId}/%`]
  }
}

/** How many tracks removing this server with "Delete them" would delete, for the Remove window. */
export function countTracksRemovedWithSource(provider: RemoteSourceCounts['provider'], sourceId: number): number {
  if (!db) return 0
  const scope = purgedTrackScope(provider, sourceId)
  return Number(db.get<{ count?: unknown }>(`SELECT COUNT(*) AS count FROM tracks WHERE ${scope.where}`, scope.params)?.count ?? 0) || 0
}

export async function deletePlexSource(id: number, purge: boolean): Promise<void> {
  if (!db) return
  const group = getPlexPlaylistSources(id)
  const owner = group[0]
  const successor = group.find(source => source.id !== id)
  if (owner?.id === id && successor) {
    // Playlists belong to the account/server, not the removed Music library.
    db.run("UPDATE playlists SET remote_source_id = ? WHERE remote_source_type = 'plex' AND remote_source_id = ?", [successor.id, id])
    db.run("UPDATE remote_playlist_sync SET source_id = ? WHERE provider = 'plex' AND source_id = ?", [successor.id, id])
  } else if (!successor) {
    db.run("DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE remote_source_type = 'plex' AND remote_source_id = ?)", [id])
    db.run("DELETE FROM playlists WHERE remote_source_type = 'plex' AND remote_source_id = ?", [id])
    db.run("DELETE FROM remote_playlist_sync WHERE provider = 'plex' AND source_id = ?", [id])
  }
  if (purge) {
    // Keep full server-owned playlist contents when one of its libraries is
    // purged locally. Local playlists retain the existing purge behavior.
    db.run(`UPDATE playlist_tracks SET track_path = 'plex://' ||
      (SELECT remote_source_id FROM playlists WHERE id = playlist_tracks.playlist_id) || '/unavailable/' ||
      (SELECT source_track_id FROM tracks WHERE path = playlist_tracks.track_path)
      WHERE playlist_id IN (SELECT id FROM playlists WHERE remote_source_type = 'plex')
        AND track_path IN (SELECT path FROM tracks WHERE source_type = 'plex' AND source_id = ?)`, [id])
    const scope = purgedTrackScope('plex', id)
    const paths = db.all<{ path: string }>(`SELECT path FROM tracks WHERE ${scope.where}`, scope.params).map(row => row.path)
    deleteTrackRelatedRows(paths)
    db.run(`DELETE FROM tracks WHERE ${scope.where}`, scope.params)
    rebuildDerivedLibraryState()
    db.run('DELETE FROM plex_sources WHERE id = ?', [id])
  } else {
    db.run("UPDATE tracks SET is_available = 0, availability_reason = 'source_deleted', modified_at = ? WHERE source_type = 'plex' AND source_id = ?", [Date.now(), id])
    // Keep only stable identity so re-adding this library revives its tracks.
    db.run("UPDATE plex_sources SET deleted = 1, enabled = 0, secret_encrypted = '', last_status = 'disabled' WHERE id = ?", [id])
  }
  await saveDatabase()
}

export interface JellyfinSourcePublic {
  id: number
  name: string
  base_url: string
  username: string
  enabled: number
  last_status: JellyfinSourceLastStatus
  last_error: string | null
  last_error_kind: SourceErrorKind | null
  last_sync_at: number | null
  last_checked_at: number | null
  created_at: number
  updated_at: number
  has_stored_secret: boolean
}

export interface SubsonicTrackUpsertInput {
  path: string
  title: string
  artist: string
  artist_names?: readonly string[] | null
  album: string
  album_artist: string | null
  album_artist_names?: readonly string[] | null
  duration: number
  track_number: number | null
  track_total?: number | null
  disc_number: number | null
  disc_total?: number | null
  year: number | null
  genre: string | null
  genres?: readonly string[] | null
  artwork_hash: string | null
  format: string
  sample_rate: number | null
  bit_depth: number | null
  bitrate: number | null
  channels: number | null
  codec: string | null
  codec_profile: string | null
  is_atmos_joc: number | null
  is_iamf?: number | null
  replaygain_track_gain_db: number | null
  replaygain_album_gain_db: number | null
  bpm: number | null
  musical_key: string | null
  source_track_id: string
  source_path: string | null
}

export interface SubsonicRemotePlaylistSyncInput {
  source_playlist_id: string
  name: string
  tracks: Array<{
    path: string
    title?: string | null
    artist?: string | null
    album?: string | null
  }>
}

export interface JellyfinTrackUpsertInput {
  path: string
  title: string
  artist: string
  artist_names?: readonly string[] | null
  album: string
  album_artist: string | null
  album_artist_names?: readonly string[] | null
  duration: number
  track_number: number | null
  track_total?: number | null
  disc_number: number | null
  disc_total?: number | null
  year: number | null
  genre: string | null
  genres?: readonly string[] | null
  artwork_hash: string | null
  format: string
  sample_rate: number | null
  bit_depth: number | null
  bitrate: number | null
  channels: number | null
  codec: string | null
  codec_profile: string | null
  is_atmos_joc: number | null
  is_iamf?: number | null
  replaygain_track_gain_db: number | null
  replaygain_album_gain_db: number | null
  bpm: number | null
  musical_key: string | null
  source_track_id: string
  source_path: string | null
}

export interface LibraryFolder {
  id: number
  path: string
  added_at: number
  hidden: number
}

export interface FolderSubfolderSummary {
  totalSubfolders: number
  excludedSubfolders: number
}

export interface FolderSubdirectoryEntry {
  name: string
  relativePath: string
  excluded: boolean
  hasChildren: boolean
  missing: boolean
  audioFileCount: number
}

export type LyricsCacheStatus = 'hit' | 'not_found'
export type LyricsCacheSource = 'embedded' | 'server' | 'lrclib' | 'xlrcdb'

export interface LyricsCacheEntry {
  trackPath: string
  metadataSignature: string
  status: LyricsCacheStatus
  source: LyricsCacheSource
  provider: LyricsProvider | null
  format: LyricsFormat
  plainLyrics: string | null
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
  updatedAt: number
}

export interface LyricsCacheUpsertInput {
  trackPath: string
  metadataSignature: string
  status: LyricsCacheStatus
  source: LyricsCacheSource
  provider: LyricsProvider | null
  plainLyrics: string | null
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
  updatedAt?: number
}

export interface LyricsTrackOverrideEntry {
  trackPath: string
  format: LyricsFormat
  plainLyrics: string | null
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
  syncOffsetMs: number
  updatedAt: number
}

export interface LyricsTrackManualInput {
  format: LyricsFormat
  plainLyrics: string | null
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
}

export interface Playlist {
  remote?: RemotePlaylistLink
  id: number
  name: string
  kind: PlaylistKind
  created_at: number
  updated_at: number
  last_played_at: number | null
  custom_cover_hash: string | null
  auto_cover_hash: string | null
  track_count: number
  missing_track_count: number
}

export interface CompanionApiPlaylistTarget {
  id: number
  name: string
  kind: PlaylistKind
  remote_source_id: number | null
  artwork_hash: string | null
}

export interface PlaylistTrackEntry {
  id: number
  track_path: string
  position: number
  added_at: number
  missing: boolean
  title: string | null
  artist: string | null
  album: string | null
  track: DbTrack | null
}

export type PlaylistInsertPosition = number | 'end'

export interface PlaylistInsertResult {
  insertedEntryIds: number[]
  insertedTrackPaths: string[]
  skippedTrackPaths: string[]
}

export interface PlaylistMoveResult {
  changed: boolean
}

export interface DynamicPlaylistPreview {
  track_count: number
  tracks: DbTrack[]
}

export interface ArtistRecord {
  artist: string
  track_count: number
  primary_track_count: number
  album_count: number
  artwork_hash: string | null
  artwork_source: ArtistArtworkSource
}

export interface GenreRecord {
  genre: string
  track_count: number
  album_count: number
  artwork_hash: string | null
}

export interface PlaylistImportResult {
  sourceFilePath: string
  detectedFormat: PlaylistImportDetectedFormat
  playlistId: number | null
  playlistName: string | null
  entriesTotal: number
  importedCount: number
  missingEntryCount: number
  matchedByPathCount: number
  matchedByMetadataCount: number
  unmatchedCount: number
  ambiguousMetadataCount: number
  unsupportedEntryCount: number
  warnings: string[]
}

export interface PlaylistExportResult {
  filePath: string
  format: 'm3u' | 'm3u8'
  playlistId: number
  exportedCount: number
  warnings: string[]
}

export interface Album {
  identity_key: string
  album: string
  artist: string
  primary_artist: string | null
  year: number | null
  artwork_hash: string | null
  track_count: number
  is_new: boolean
}

export type AlbumListOptions = AlbumEligibilityOptions

export type MetadataSaveMode = 'virtual' | 'file'

export interface MetadataEditChanges {
  title?: string
  artist?: string
  album?: string
  albumArtist?: string | null
  genre?: string | null
  year?: number | null
  trackNumber?: number | null
  discNumber?: number | null
  artworkPath?: string | null
}

export interface MetadataEditRequest {
  mode: MetadataSaveMode
  trackPaths: string[]
  changes: MetadataEditChanges
}

export interface MetadataEditFailure {
  trackPath: string
  message: string
}

export interface MetadataEditResult {
  mode: MetadataSaveMode
  requested: number
  succeeded: number
  failed: number
  updatedTrackPaths: string[]
  failures: MetadataEditFailure[]
}

export type LibraryScanIssuePhase = 'discovery' | 'scan' | 'backfill' | 'cleanup'

export interface LibraryScanIssue {
  phase: LibraryScanIssuePhase
  path: string
  message: string
  code?: string
}

interface ScanIssueOptions {
  onIssue?: (issue: LibraryScanIssue) => void
}

interface ScanControlOptions extends ScanIssueOptions {
  signal?: AbortSignal
}

type LibraryFolderScanMode = 'incremental' | 'force'

interface ScanWriteOptions extends ScanControlOptions {
  persist?: boolean
  syncSessionKey?: string | null
  session?: LocalScanSession
  onCleanupDiagnostics?: (diagnostics: LibraryCleanupDiagnostics) => void
}

interface FolderScanOptions extends ScanWriteOptions {
  mode?: LibraryFolderScanMode
  diagnostics?: boolean
}

export type LibraryIncrementalReparseReason =
  | 'new_file'
  | 'file_modified'
  | 'replaygain_track_missing'
  | 'replaygain_album_missing'
  | 'file_created_at_missing'
  | 'folder_artwork_backfill'
  | 'folder_artwork_newer'
  | 'force_mode'

export interface LibraryExtensionTimingDiagnostics {
  count: number
  cumulativeMs: number
  medianMs: number
  p95Ms: number
  maxMs: number
}

export interface LibraryFolderScanDiagnostics {
  mode: LibraryFolderScanMode
  totalMs: number
  excludedTrackCleanupMs: number
  excludedTrackCount: number
  discoveryMs: number
  discoveredFileCount: number
  discoveredDirectoryCount: number
  discoveredEntryCount: number
  existingIndexMs: number
  existingRowsVisited: number
  existingFolderRowsIndexed: number
  workerCount: number
  processingWallMs: number
  folderFinalizeMs: number
  probeWorkerLimit: number
  fileStatCount: number
  tagReadCount: number
  cumulativeTagReadMs: number
  probeCount: number
  cumulativeProbeMs: number
  artworkOperationCount: number
  trackWriteCount: number
  cumulativeTrackWriteMs: number
  cumulativeFileStatMs: number
  cumulativeArtworkLookupMs: number
  cumulativeMetadataParseMs: number
  skippedKnownFileCount: number
  metadataParsedFileCount: number
  newFileCount: number
  reparseReasonCounts: Partial<Record<LibraryIncrementalReparseReason, number>>
  metadataTimingByExtension: Record<string, LibraryExtensionTimingDiagnostics>
}

export interface LibraryFolderScanResult {
  added: number
  updated: number
  errors: number
  skippedDirs: string[]
  diagnostics: LibraryFolderScanDiagnostics
}

export interface LibraryCleanupDiagnostics {
  totalMs: number
  queryMs: number
  localTrackCount: number
  filesystemStatCount: number
  filesystemValidationMs: number
  filesystemMissingCount: number
  filesystemErrorCount: number
  appleDoubleTrackDeleteCount: number
  caseDuplicateMergeCount: number
  missingTrackMergeCount: number
  missingTrackDeleteCount: number
  reconcileMs: number
  reconciledReferenceCount: number
}

export interface LibraryArtistImageRefreshDiagnostics {
  totalMs: number
  localTrackCount: number
  canonicalMs: number
  strictMs: number
}

export interface LibraryFolderRemovalDiagnostics {
  totalMs: number
  rowsInspected: number
  rowsMatched: number
  matchingMs: number
  deletionMs: number
  triggerDatabaseMs: number
  exclusionDeleteMs: number
  folderDeleteMs: number
  persistMs: number
  lastCompletedCheckpoint: LibraryFolderRemovalCheckpoint | null
}

export interface LibraryFolderRemovalCheckpoint {
  phase: 'matching_finished' | 'deleting'
  rowsInspected: number
  rowsMatched: number
  deletedCount: number
  elapsedMs: number
}

export class LibraryScanCancelledError extends Error {
  constructor(message = 'Library scan canceled') {
    super(message)
    this.name = 'LibraryScanCancelledError'
  }
}

function throwIfScanCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LibraryScanCancelledError()
  }
}

export function isLibraryScanCancelledError(error: unknown): error is LibraryScanCancelledError {
  return error instanceof LibraryScanCancelledError
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return 'Unknown error'
}

function createLibraryScanIssue(phase: LibraryScanIssuePhase, path: string, error: unknown): LibraryScanIssue {
  const code = getErrorCode(error)
  return {
    phase,
    path,
    code,
    message: getErrorMessage(error),
  }
}

interface LibraryWriteOptions {
  affectsLibrary?: boolean
  /** For track columns the snapshot never reads (play counts, badges). Other caches still clear. */
  keepsTrackSnapshot?: boolean
}

class LibrarySqliteDatabase {
  private readonly database: BetterSqliteDatabase

  constructor(database: BetterSqliteDatabase) {
    this.database = database
  }

  get inTransaction(): boolean {
    return this.database.inTransaction
  }

  run(sql: string, params: unknown[] = [], options: LibraryWriteOptions = {}): { changes: number; lastInsertRowid: number | bigint } {
    if (params.length > 0) {
      const result = this.database.prepare(sql).run(...params)
      // A no-op availability check must not discard the full-library caches.
      if (options.affectsLibrary !== false && (result.changes > 0 || SNAPSHOT_ALWAYS_INVALIDATE_PATTERN.test(sql))) {
        noteLibrarySqlMutation(sql, options.keepsTrackSnapshot === true)
      }
      return result
    }

    // exec can contain several statements; stay conservative if a later one fails.
    if (options.affectsLibrary !== false) noteLibrarySqlMutation(sql, options.keepsTrackSnapshot === true)
    this.database.exec(sql)
    return { changes: 0, lastInsertRowid: 0 }
  }

  /** run() for a loop of writes: the statement is compiled once, with the same cache bookkeeping. */
  prepareRun(sql: string, options: LibraryWriteOptions = {}): (params: unknown[]) => { changes: number; lastInsertRowid: number | bigint } {
    const statement = this.database.prepare(sql)
    return (params) => {
      const result = statement.run(...params)
      if (options.affectsLibrary !== false && (result.changes > 0 || SNAPSHOT_ALWAYS_INVALIDATE_PATTERN.test(sql))) {
        noteLibrarySqlMutation(sql, options.keepsTrackSnapshot === true)
      }
      return result
    }
  }

  exec(sql: string): void {
    noteLibrarySqlMutation(sql)
    this.database.exec(sql)
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    return this.database.prepare(sql).get(...params) as T | undefined
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    return this.database.prepare(sql).all(...params) as T[]
  }

  iterate<T = Record<string, unknown>>(sql: string, params: unknown[] = []): IterableIterator<T> {
    return this.database.prepare(sql).iterate(...params) as IterableIterator<T>
  }

  pragma(sql: string): unknown {
    return this.database.pragma(sql)
  }

  registerFunction(name: string, options: { deterministic?: boolean; varargs?: boolean }, fn: (...args: unknown[]) => unknown): void {
    this.database.function(name, options, fn)
  }

  close(): void {
    this.database.close()
  }
}

let db: LibrarySqliteDatabase | null = null
let dbPath: string = ''
let artworkDir: string = ''
let playlistCoverDir: string = ''
let artistImageDir: string = ''
let replayGainScanEnabled: boolean = true
let ratingPreferences: RatingPreferences = { enabled: false, writeToFiles: false }
const RATING_PREFERENCES_KEY = 'rating-preferences-v1'
const BACKFILL_PARALLEL_MIN_FILES = 80
const BACKFILL_PARALLEL_MIN_WORKERS = 2
const BACKFILL_PARALLEL_MAX_WORKERS = 3
const SQLITE_SAFE_MAX_VARIABLES = 900
const DEFAULT_LIBRARY_TRACK_PAGE_LIMIT = 500
const MAX_LIBRARY_TRACK_PAGE_LIMIT = 2000
const PLAYLIST_COVER_HASH_PREFIX = 'plc:'
const ARTIST_IMAGE_HASH_PREFIX = 'ari:'
const LATEST_LIBRARY_SYNC_SUMMARY_META_KEY = 'library_latest_sync_summary_v1'
const LIBRARY_IDENTITY_ALGORITHM_META_KEY = 'library_identity_algorithm_version'
const LIBRARY_IDENTITY_ALGORITHM_VERSION = '7'
const LIBRARY_QUERY_METRICS_ENV = 'ASTRA_LIBRARY_QUERY_METRICS'

function libraryDiagnosticNow(): number {
  return Number(process.hrtime.bigint()) / 1_000_000
}

function roundDiagnosticMs(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100
}
const EFFECTIVE_TRACK_SELECT_COLUMNS = `
  t.id AS id,
  t.path AS path,
  COALESCE(o.title, t.title) AS title,
  COALESCE(o.artist, t.artist) AS artist,
  CASE
    WHEN o.artist IS NULL THEN t.artist_names_json
    ELSE NULL
  END AS artist_names_json,
  COALESCE(o.album, t.album) AS album,
  COALESCE(o.album_artist, t.album_artist) AS album_artist,
  CASE
    WHEN o.album_artist IS NULL THEN t.album_artist_names_json
    ELSE NULL
  END AS album_artist_names_json,
  t.duration AS duration,
  COALESCE(o.track_number, t.track_number) AS track_number,
  t.track_total AS track_total,
  COALESCE(o.disc_number, t.disc_number) AS disc_number,
  t.disc_total AS disc_total,
  COALESCE(o.year, t.year) AS year,
  COALESCE(o.genre, t.genre) AS genre,
  CASE
    WHEN o.genre IS NULL THEN t.genre_names_json
    ELSE NULL
  END AS genre_names_json,
  CASE
    WHEN COALESCE(o.artwork_cleared, 0) = 1 THEN NULL
    ELSE COALESCE(o.artwork_hash, t.artwork_hash)
  END AS artwork_hash,
  t.artwork_hash AS base_artwork_hash,
  t.format AS format,
  t.sample_rate AS sample_rate,
  t.bit_depth AS bit_depth,
  t.bitrate AS bitrate,
  t.channels AS channels,
  t.codec AS codec,
  t.codec_profile AS codec_profile,
  t.is_atmos_joc AS is_atmos_joc,
  t.is_iamf AS is_iamf,
  t.replaygain_track_gain_db AS replaygain_track_gain_db,
  t.replaygain_album_gain_db AS replaygain_album_gain_db,
  t.bpm AS bpm,
  t.musical_key AS musical_key,
  t.source_type AS source_type,
  t.source_id AS source_id,
  t.source_track_id AS source_track_id,
  t.source_path AS source_path,
  t.is_available AS is_available,
  t.availability_reason AS availability_reason,
  t.file_created_at AS file_created_at,
  t.play_count AS play_count,
  t.last_played_at AS last_played_at,
  t.sync_session_key AS sync_session_key,
  t.latest_sync_dismissed_at AS latest_sync_dismissed_at,
  t.added_at AS added_at,
  t.modified_at AS modified_at
`
const EFFECTIVE_TRACK_FROM_CLAUSE = `
  FROM tracks t
  LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
`

// Visibility is a source preference, independent of reachability and cached audio.
// Retained tracks from deleted sources keep their existing unavailable behavior.
const VISIBLE_TRACK_PREDICATE = `
  NOT EXISTS (SELECT 1 FROM subsonic_sources s
    WHERE tracks.source_type = 'subsonic' AND s.id = tracks.source_id AND s.enabled = 0)
  AND NOT EXISTS (SELECT 1 FROM jellyfin_sources s
    WHERE tracks.source_type = 'jellyfin' AND s.id = tracks.source_id AND s.enabled = 0)
  AND NOT EXISTS (SELECT 1 FROM plex_sources s
    WHERE tracks.source_type = 'plex' AND s.id = tracks.source_id AND s.enabled = 0 AND s.deleted = 0)
`
const VISIBLE_TRACK_FROM_CLAUSE = `
  FROM (SELECT * FROM tracks WHERE ${VISIBLE_TRACK_PREDICATE}) t
  LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
`

interface TrackMetadataOverrideRow {
  title: string | null
  artist: string | null
  album: string | null
  album_artist: string | null
  genre: string | null
  year: number | null
  track_number: number | null
  disc_number: number | null
  artwork_hash: string | null
  artwork_cleared: number | null
}

interface EditableTrackSnapshot {
  path: string
  base: {
    title: string
    artist: string
    album: string
    albumArtist: string | null
    genre: string | null
    year: number | null
    trackNumber: number | null
    trackTotal: number | null
    discNumber: number | null
    discTotal: number | null
    artworkHash: string | null
  }
  effective: {
    title: string
    artist: string
    album: string
    albumArtist: string | null
    genre: string | null
    year: number | null
    trackNumber: number | null
    trackTotal: number | null
    discNumber: number | null
    discTotal: number | null
    artworkHash: string | null
  }
}

type ResolvedMetadataArtworkChange =
  | { kind: 'unchanged' }
  | { kind: 'remove' }
  | { kind: 'replace'; imagePath: string; artworkHash: string }

function isRunningOnBatteryPower(): boolean {
  if (!app.isReady()) return false
  try {
    return powerMonitor.isOnBatteryPower()
  } catch {
    return false
  }
}

interface ScanWorkerLimits {
  fileWorkers?: number
  probeWorkers?: number
}

// One operation owns its file and subprocess budgets across all mapped roots.
export function createLocalScanSession(roots: readonly string[], limits: ScanWorkerLimits = {}) {
  const fileWorkers = limits.fileWorkers ?? Math.min(8, Math.ceil(availableParallelism() / 2))
  const probeWorkers = Math.min(fileWorkers, limits.probeWorkers ?? 6)
  if (![fileWorkers, probeWorkers].every(limit => Number.isInteger(limit) && limit >= 1 && limit <= 8)) {
    throw new RangeError('Local scan worker limits must be integers between 1 and 8')
  }
  const rootKeys = new Set(roots.map(normalizeComparableFsPath))
  const checkAliases = comparableFsPathFoldsCase() && [...rootKeys].some(root => {
    for (let parent = dirname(root); parent !== root; parent = dirname(parent)) {
      if (rootKeys.has(parent)) return true
      if (parent === dirname(parent)) break
    }
    return false
  })
  let available = probeWorkers
  const waiting: Array<() => void> = []
  async function runSubprocess<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfScanCancelled(signal)
    if (available > 0) available--
    else await new Promise<void>(resolve => waiting.push(resolve))
    try {
      throwIfScanCancelled(signal)
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else available++
    }
  }
  return {
    roots, fileWorkers, probeWorkers, runSubprocess, checkAliases,
    indexed: false,
    existing: new Map<string, ExistingTrackScanRow[]>(),
    verified: new Map<string, Pick<Stats, 'dev' | 'ino'>>(),
    // Two overlapping roots can spell the same physical path differently.
    aliases: new Map<string, string[]>(),
    failedStats: new Set<string>(),
    completedRoots: new Set<string>(),
    unreadable: new Set<string>()
  }
}

type LocalScanSession = ReturnType<typeof createLocalScanSession>

function resolveBackfillWorkerCount(fileCount: number): number {
  if (fileCount <= 0) return 1
  if (fileCount < BACKFILL_PARALLEL_MIN_FILES) return 1
  if (isRunningOnBatteryPower()) return 1

  const cpuCount = cpus().length
  if (!Number.isFinite(cpuCount) || cpuCount <= 1) {
    return 1
  }

  const adaptiveConcurrency = Math.max(1, Math.floor(cpuCount / 3))
  return Math.max(
    BACKFILL_PARALLEL_MIN_WORKERS,
    Math.min(BACKFILL_PARALLEL_MAX_WORKERS, adaptiveConcurrency)
  )
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  options: ScanControlOptions = {}
): Promise<void> {
  if (items.length === 0) return

  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  let nextIndex = 0

  async function runWorker(): Promise<void> {
    while (true) {
      throwIfScanCancelled(options.signal)
      const currentIndex = nextIndex
      nextIndex += 1
      if (currentIndex >= items.length) return
      await worker(items[currentIndex], currentIndex)
    }
  }

  const results = await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()))
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function backupExistingSqlJsDatabase(): Promise<void> {
  if (!dbPath || !(await pathExists(dbPath))) return

  const backupPath = `${dbPath}.sqljs-backup`
  if (await pathExists(backupPath)) return

  await copyFile(dbPath, backupPath)
}

// Writes are file-backed with better-sqlite3, so persistence no longer exports
// the entire database into JS memory.
async function saveDatabase(): Promise<void> {
  return
}

export function beginLibraryWriteTransaction(): void {
  if (!db) return
  db.run('BEGIN IMMEDIATE TRANSACTION')
}

export function commitLibraryWriteTransaction(): void {
  if (!db) return
  db.run('COMMIT')
}

export function rollbackLibraryWriteTransaction(): void {
  if (!db) return
  db.run('ROLLBACK')
}

export async function persistLibraryDatabase(): Promise<void> {
  await saveDatabase()
}

function isLibraryQueryMetricsEnabled(): boolean {
  const value = process.env[LIBRARY_QUERY_METRICS_ENV]
  return value === '1' || value?.toLowerCase() === 'true'
}

export interface LibraryQueryDiagnostics {
  name: string
  durationMs: number
  resultCount: number | null
  heapDeltaBytes: number
  rssDeltaBytes: number
}

let libraryQueryDiagnosticsReporter: ((diagnostics: LibraryQueryDiagnostics) => void) | null = null

export function setLibraryQueryDiagnosticsReporter(
  reporter: ((diagnostics: LibraryQueryDiagnostics) => void) | null
): void {
  libraryQueryDiagnosticsReporter = reporter
}

function countQueryResultRows(result: unknown): number | null {
  if (Array.isArray(result)) return result.length
  return null
}

function formatMetricBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`
}

function measureLibraryQuery<T>(name: string, query: () => T): T {
  const consoleMetricsEnabled = isLibraryQueryMetricsEnabled()
  if (!consoleMetricsEnabled && !libraryQueryDiagnosticsReporter) {
    return query()
  }

  const beforeMemory = process.memoryUsage()
  const startedAt = process.hrtime.bigint()
  const result = query()
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000
  const afterMemory = process.memoryUsage()
  const resultCount = countQueryResultRows(result)

  if (consoleMetricsEnabled) {
    console.info('[library:sqlite-query]', {
      name,
      durationMs: Number(durationMs.toFixed(2)),
      resultCount,
      heapBefore: formatMetricBytes(beforeMemory.heapUsed),
      heapAfter: formatMetricBytes(afterMemory.heapUsed),
      heapDelta: formatMetricBytes(afterMemory.heapUsed - beforeMemory.heapUsed),
      rssBefore: formatMetricBytes(beforeMemory.rss),
      rssAfter: formatMetricBytes(afterMemory.rss),
      rssDelta: formatMetricBytes(afterMemory.rss - beforeMemory.rss),
    })
  }
  if (libraryQueryDiagnosticsReporter) {
    try {
      libraryQueryDiagnosticsReporter({
        name,
        durationMs: roundDiagnosticMs(durationMs),
        resultCount,
        heapDeltaBytes: afterMemory.heapUsed - beforeMemory.heapUsed,
        rssDeltaBytes: afterMemory.rss - beforeMemory.rss
      })
    } catch (error) {
      console.warn('Library query diagnostics reporter failed:', error)
    }
  }

  return result
}

function readCount(sql: string): number {
  if (!db) return 0
  const row = db.get<Record<string, unknown>>(sql)
  if (!row) return 0
  const raw = Object.values(row)[0]
  return typeof raw === 'number' ? raw : Number(raw) || 0
}

async function clearArtworkCacheDirectory(): Promise<void> {
  if (!artworkDir) return

  try {
    await rm(artworkDir, { recursive: true, force: true })
    await mkdir(artworkDir, { recursive: true })
  } catch (error) {
    console.warn('Failed to clear artwork cache directory:', artworkDir, error)
  }
}

async function clearPlaylistCoverDirectory(): Promise<void> {
  if (!playlistCoverDir) return

  try {
    await rm(playlistCoverDir, { recursive: true, force: true })
    await mkdir(playlistCoverDir, { recursive: true })
  } catch (error) {
    console.warn('Failed to clear playlist cover directory:', playlistCoverDir, error)
  }
}

async function clearArtistImageDirectory(): Promise<void> {
  if (!artistImageDir) return

  try {
    await rm(artistImageDir, { recursive: true, force: true })
    await mkdir(artistImageDir, { recursive: true })
  } catch (error) {
    console.warn('Failed to clear artist image directory:', artistImageDir, error)
  }
}

function readEffectiveTrackRows(sql: string, params: unknown[] = []): DbTrackRow[] {
  if (!db) return []
  return db.all<DbTrackRow>(sql, params)
}

function iterateEffectiveTrackRows(sql: string, params: unknown[] = []): Iterable<DbTrackRow> {
  if (!db) return []
  return db.iterate<DbTrackRow>(sql, params)
}

function buildAlbumIdentityKeysByPath(
  tracks: readonly DbTrackRow[],
  artistIndex?: ArtistIdentityIndex
): Map<string, string> {
  return buildAlbumIdentityKeyByTrackId(tracks, (track) => track.path, artistIndex)
}

function readAllTrackRowsUnordered(): DbTrackRow[] {
  return readEffectiveTrackRows(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
  `)
}

function hasSqliteTable(name: string): boolean {
  if (!db) return false
  return Boolean(db.get(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    [name]
  ))
}

function ensureDerivedIdentityPathUpdatesCascade(): void {
  if (!db || !hasSqliteTable('track_album_identities')) return
  const foreignKeys = db.all<Record<string, unknown>>('PRAGMA foreign_key_list(track_album_identities)')
  const trackPathForeignKey = foreignKeys.find((row) => row.from === 'track_path' && row.table === 'tracks')
  if (String(trackPathForeignKey?.on_update ?? '').toUpperCase() === 'CASCADE') return

  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()
  try {
    db.run('DROP TABLE IF EXISTS track_album_identities_path_migration')
    db.run(`
      CREATE TABLE track_album_identities_path_migration (
        track_path TEXT PRIMARY KEY NOT NULL,
        album_identity_key TEXT NOT NULL,
        album_key TEXT NOT NULL,
        grouping_mode TEXT NOT NULL,
        display_artist TEXT NOT NULL,
        FOREIGN KEY (track_path) REFERENCES tracks(path) ON UPDATE CASCADE ON DELETE CASCADE
      )
    `)
    db.run(`
      INSERT INTO track_album_identities_path_migration (
        track_path, album_identity_key, album_key, grouping_mode, display_artist
      )
      SELECT identities.track_path, identities.album_identity_key, identities.album_key,
             identities.grouping_mode, identities.display_artist
      FROM track_album_identities identities
      INNER JOIN tracks ON tracks.path = identities.track_path
    `)
    db.run('DROP TABLE track_album_identities')
    db.run('ALTER TABLE track_album_identities_path_migration RENAME TO track_album_identities')
    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (error) {
    if (ownsTransaction && db.inTransaction) rollbackLibraryWriteTransaction()
    throw error
  }
}

function persistDerivedAlbumIdentities(
  tracks: readonly DbTrackRow[],
  identities: readonly DerivedAlbumIdentityRow[]
): void {
  if (!db || !hasSqliteTable('track_album_identities')) return
  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()

  try {
    // One row per track in the library, so compile the statement once.
    const upsertIdentity = db.prepareRun(`
      INSERT INTO track_album_identities (
        track_path, album_identity_key, album_key, grouping_mode, display_artist
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(track_path) DO UPDATE SET
        album_identity_key = excluded.album_identity_key,
        album_key = excluded.album_key,
        grouping_mode = excluded.grouping_mode,
        display_artist = excluded.display_artist
      WHERE album_identity_key IS NOT excluded.album_identity_key
        OR album_key IS NOT excluded.album_key
        OR grouping_mode IS NOT excluded.grouping_mode
        OR display_artist IS NOT excluded.display_artist
    `)
    for (const identity of identities) {
      upsertIdentity([
        identity.trackPath,
        identity.albumIdentityKey,
        identity.albumKey,
        identity.groupingMode,
        identity.displayArtist
      ])
    }
    db.run(`
      DELETE FROM track_album_identities
      WHERE NOT EXISTS (
        SELECT 1 FROM tracks WHERE tracks.path = track_album_identities.track_path
      )
    `)

    if (hasSqliteTable('listening_sessions')) {
      db.run(`
        UPDATE listening_sessions
        SET album_identity_key = (
          SELECT identities.album_identity_key
          FROM tracks
          JOIN track_album_identities identities ON identities.track_path = tracks.path
          WHERE tracks.id = listening_sessions.track_id
        )
        WHERE listening_sessions.track_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM tracks
            JOIN track_album_identities identities ON identities.track_path = tracks.path
            WHERE tracks.id = listening_sessions.track_id
              AND identities.album_identity_key IS NOT listening_sessions.album_identity_key
          )
      `)
    }

    if (hasSqliteTable('app_meta')) {
      const latestSummary = getLatestLibrarySyncSummary()
      if (latestSummary) {
        const keys = new Set<string>()
        const keysByPath = new Map(identities.map((identity) => [identity.trackPath, identity.albumIdentityKey]))
        for (const track of tracks) {
          if (track.sync_session_key !== latestSummary.sessionKey) continue
          const key = keysByPath.get(track.path)
          if (key) keys.add(key)
        }
        const newAlbumIdentityKeys = Array.from(keys).sort((a, b) => a.localeCompare(b))
        // The list holds every new album after a first import (hundreds of KB), so only
        // write it back when it changed.
        const previous = latestSummary.newAlbumIdentityKeys
        if (previous.length !== newAlbumIdentityKeys.length
          || previous.some((key, index) => key !== newAlbumIdentityKeys[index])) {
          const reconciledSummary: LatestLibrarySyncSummary = { ...latestSummary, newAlbumIdentityKeys }
          db.run(
            `UPDATE app_meta SET value = ?, updated_at = ? WHERE key = ?`,
            [JSON.stringify(reconciledSummary), Date.now(), LATEST_LIBRARY_SYNC_SUMMARY_META_KEY]
          )
        }
      }
      if (getAppMeta(LIBRARY_IDENTITY_ALGORITHM_META_KEY) !== LIBRARY_IDENTITY_ALGORITHM_VERSION) {
        db.run(`
          INSERT INTO app_meta (key, value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `, [LIBRARY_IDENTITY_ALGORITHM_META_KEY, LIBRARY_IDENTITY_ALGORITHM_VERSION, Date.now()])
      }
    }

    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (error) {
    if (ownsTransaction && db.inTransaction) rollbackLibraryWriteTransaction()
    throw error
  }
}

function normalizeSqliteAlbumKey(value: unknown): string {
  const album = typeof value === 'string' ? value : String(value ?? '')
  return normalizeKey(normalizeAlbumName(album))
}

function readAlbumIdentityRowsByAlbumKeys(albumKeys: Iterable<string>): DbTrackRow[] {
  if (!db) return []
  const normalizedAlbumKeys = Array.from(new Set(
    Array.from(albumKeys)
      .map((albumKey) => normalizeKey(albumKey))
      .filter((albumKey) => albumKey.length > 0)
  ))
  if (normalizedAlbumKeys.length === 0) return []

  const rows: DbTrackRow[] = []
  for (let offset = 0; offset < normalizedAlbumKeys.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = normalizedAlbumKeys.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    rows.push(...readEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${EFFECTIVE_TRACK_FROM_CLAUSE}
      WHERE astra_normalize_album_key(COALESCE(o.album, t.album)) IN (${placeholders})
    `, chunk))
  }
  return rows
}

function readAlbumIdentityRowsForTracks(tracks: readonly DbTrackRow[]): DbTrackRow[] {
  const albumKeys = tracks.map((track) => normalizeKey(normalizeAlbumName(track.album)))
  return readAlbumIdentityRowsByAlbumKeys(albumKeys)
}

// Cached, library-wide derived state for hot read paths. Album identity keys
// depend on grouping context from the whole library, so computing them per
// query forces full-table scans through the astra_normalize_album_key JS UDF;
// the snapshot computes them once per write generation instead.
interface LibraryTrackSnapshot {
  generation: number
  sortedPaths: string[]
  identityKeysByPath: Map<string, string>
  albumKeysByPath: Map<string, string>
  artistNamesByPath: Map<string, string[]>
  albumArtistNamesByPath: Map<string, string[]>
}

interface DerivedAlbumIdentityRow {
  trackPath: string
  albumIdentityKey: string
  albumKey: string
  groupingMode: AlbumGroupingMode
  displayArtist: string
}

let libraryWriteGeneration = 0
let trackSnapshot: LibraryTrackSnapshot | null = null
let storedTrackSnapshot: LibraryTrackSnapshot | null = null
let homeReleaseSummaryCache: { dataVersion: number; releases: HomeReleaseSummary[] } | null = null

const SNAPSHOT_WRITE_STATEMENT_PATTERN = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/im
const SNAPSHOT_ALWAYS_INVALIDATE_PATTERN = /^\s*(?:CREATE|DROP|ALTER|ROLLBACK)\b/im
// App settings and the latest-sync badge summary aren't inputs to track identity
// or ordering. Badges read that summary when returning tracks, outside the cache.
const SNAPSHOT_SOURCE_TABLE_PATTERN = /\b(?:tracks|track_metadata_overrides|subsonic_sources|jellyfin_sources|plex_sources)\b/i
const HOME_RELEASE_SOURCE_TABLE_PATTERN = /\b(?:tracks|track_metadata_overrides|favorites|subsonic_sources|jellyfin_sources|plex_sources)\b/i
const ARTIST_IMAGE_TABLE_PATTERN = /\bartist_images\b/i

// The artist list is built from every visible track, so it is kept per browse mode until
// the library changes. Home looks artists up in it on every refresh. Besides the tracks
// (the write generation, and data_version for other connections) it reads the
// artist_images table, whose writes clear it.
const artistListCache = new Map<ArtistBrowseMode, { generation: number; dataVersion: number; artists: ArtistRecord[] }>()

// A rebuild blocks the main thread for about a second on a large library. A remote
// import commits in small batches and yields between them, so without this every
// library read landing between two batches paid for a full rebuild. While an import
// runs, reads keep the snapshot from before it, and one rebuild follows the import.
let snapshotRebuildDeferrals = 0
let heldTrackSnapshot: LibraryTrackSnapshot | null = null
let heldStoredTrackSnapshot: LibraryTrackSnapshot | null = null
let pendingSnapshotRebuildTimer: ReturnType<typeof setTimeout> | null = null
let snapshotRebuildCount = 0
const PENDING_SNAPSHOT_REBUILD_DELAY_MS = 2000

/** How many times the library snapshot has been rebuilt, for sync timing. */
export function getLibrarySnapshotRebuildCount(): number {
  return snapshotRebuildCount
}

function invalidateLibraryTrackSnapshot(): void {
  libraryWriteGeneration += 1
  trackSnapshot = null
  storedTrackSnapshot = null
}

function noteLibrarySqlMutation(sql: string, keepsTrackSnapshot = false): void {
  if (SNAPSHOT_ALWAYS_INVALIDATE_PATTERN.test(sql)
    || (SNAPSHOT_WRITE_STATEMENT_PATTERN.test(sql) && HOME_RELEASE_SOURCE_TABLE_PATTERN.test(sql))) {
    homeReleaseSummaryCache = null
  }
  if (SNAPSHOT_WRITE_STATEMENT_PATTERN.test(sql) && ARTIST_IMAGE_TABLE_PATTERN.test(sql)) {
    artistListCache.clear()
  }
  if (SNAPSHOT_ALWAYS_INVALIDATE_PATTERN.test(sql)) {
    invalidateLibraryTrackSnapshot()
    return
  }
  if (!keepsTrackSnapshot && SNAPSHOT_WRITE_STATEMENT_PATTERN.test(sql) && SNAPSHOT_SOURCE_TABLE_PATTERN.test(sql)) {
    invalidateLibraryTrackSnapshot()
  }
}

function beginSnapshotRebuildDeferral(): void {
  if (snapshotRebuildDeferrals === 0) {
    heldStoredTrackSnapshot = getLibraryTrackSnapshot(true)
    const visible = getLibraryTrackSnapshot(false)
    heldTrackSnapshot = visible === heldStoredTrackSnapshot ? null : visible
  }
  snapshotRebuildDeferrals += 1
}

function endSnapshotRebuildDeferral(): void {
  snapshotRebuildDeferrals = Math.max(0, snapshotRebuildDeferrals - 1)
  if (snapshotRebuildDeferrals === 0) {
    heldTrackSnapshot = null
    heldStoredTrackSnapshot = null
  }
}

/** For writes that arrive one at a time in a burst (covers loading): they share one rebuild once they stop. */
function scheduleDerivedLibraryStateRebuild(): void {
  if (pendingSnapshotRebuildTimer) clearTimeout(pendingSnapshotRebuildTimer)
  pendingSnapshotRebuildTimer = setTimeout(() => {
    pendingSnapshotRebuildTimer = null
    if (!db) return
    // An import rebuilds when it ends, but only if it wrote something, so keep this one queued.
    if (snapshotRebuildDeferrals > 0 || db.inTransaction) {
      scheduleDerivedLibraryStateRebuild()
      return
    }
    rebuildDerivedLibraryState()
  }, PENDING_SNAPSHOT_REBUILD_DELAY_MS)
  pendingSnapshotRebuildTimer.unref?.()
}

// The main process is single threaded and all library reads/writes are
// synchronous, so a rebuild can never interleave with a write.
function getLibraryTrackSnapshot(includeDisabledSources = false, force = false): LibraryTrackSnapshot | null {
  if (!db) return null
  const cached = includeDisabledSources ? storedTrackSnapshot : trackSnapshot
  if (cached && cached.generation === libraryWriteGeneration) {
    return cached
  }
  if (snapshotRebuildDeferrals > 0 && !force) {
    const held = includeDisabledSources ? heldStoredTrackSnapshot : heldTrackSnapshot
    if (held) return held
  }
  // Share the usual snapshot when nothing is hidden, without retaining two
  // complete identity maps for the common case.
  if (!includeDisabledSources && !db.get(`SELECT 1 FROM subsonic_sources WHERE enabled = 0
    UNION ALL SELECT 1 FROM jellyfin_sources WHERE enabled = 0
    UNION ALL SELECT 1 FROM plex_sources WHERE enabled = 0 AND deleted = 0 LIMIT 1`)) {
    trackSnapshot = getLibraryTrackSnapshot(true, force)
    return trackSnapshot
  }

  return measureLibraryQuery('rebuildTrackSnapshot', () => {
    snapshotRebuildCount += 1
    const rows = readEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${includeDisabledSources ? EFFECTIVE_TRACK_FROM_CLAUSE : VISIBLE_TRACK_FROM_CLAUSE}
      ${ALL_TRACKS_ORDER_BY_CLAUSE}
    `)
    const artistIndex = buildArtistIdentityIndex(rows)
    const identityGroups = groupTracksByAlbumIdentity(rows, (track) => track.path, artistIndex)
    const identityKeysByPath = new Map<string, string>()
    const derivedIdentityRows: DerivedAlbumIdentityRow[] = []
    for (const group of identityGroups.values()) {
      for (const track of group.tracks) {
        identityKeysByPath.set(track.path, group.identityKey)
        derivedIdentityRows.push({
          trackPath: track.path,
          albumIdentityKey: group.identityKey,
          albumKey: group.albumKey,
          groupingMode: group.groupingMode,
          displayArtist: group.displayArtist
        })
      }
    }
    const sortedPaths: string[] = new Array(rows.length)
    const albumKeysByPath = new Map<string, string>()
    const artistNamesByPath = new Map<string, string[]>()
    const albumArtistNamesByPath = new Map<string, string[]>()
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      sortedPaths[index] = row.path
      albumKeysByPath.set(row.path, normalizeSqliteAlbumKey(row.album))
      artistNamesByPath.set(row.path, resolveTrackArtistNames(row, artistIndex))
      albumArtistNamesByPath.set(row.path, resolveTrackArtistNames(row, artistIndex, true))
    }
    // Browsing a subset must not rewrite historical identities or sync metadata.
    if (includeDisabledSources) persistDerivedAlbumIdentities(rows, derivedIdentityRows)
    const snapshot: LibraryTrackSnapshot = {
      generation: libraryWriteGeneration,
      sortedPaths,
      identityKeysByPath,
      albumKeysByPath,
      artistNamesByPath,
      albumArtistNamesByPath
    }
    if (includeDisabledSources) storedTrackSnapshot = snapshot
    else trackSnapshot = snapshot
    if (snapshotRebuildDeferrals > 0) {
      // A forced rebuild during an import becomes what reads see until it ends.
      if (includeDisabledSources) {
        heldStoredTrackSnapshot = snapshot
        heldTrackSnapshot = null
      } else {
        heldTrackSnapshot = snapshot
      }
    }
    return snapshot
  })
}

function rebuildDerivedLibraryState(): void {
  if (!db) return
  if (pendingSnapshotRebuildTimer) {
    clearTimeout(pendingSnapshotRebuildTimer)
    pendingSnapshotRebuildTimer = null
  }
  invalidateLibraryTrackSnapshot()
  getLibraryTrackSnapshot(true, true)
}

function readEffectiveTrackRowsByPaths(paths: readonly string[]): DbTrackRow[] {
  if (!db || paths.length === 0) return []

  const uniquePaths = Array.from(new Set(paths))
  const rowsByPath = new Map<string, DbTrackRow>()
  for (let offset = 0; offset < uniquePaths.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = uniquePaths.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    for (const row of readEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${EFFECTIVE_TRACK_FROM_CLAUSE}
      WHERE t.path IN (${placeholders})
    `, chunk)) {
      rowsByPath.set(row.path, row)
    }
  }

  const rows: DbTrackRow[] = []
  for (const path of paths) {
    const row = rowsByPath.get(path)
    if (row) rows.push(row)
  }
  return rows
}

function readEffectiveTrackRowsByAlbumKey(albumKey: string): DbTrackRow[] {
  const normalizedAlbumKey = normalizeKey(albumKey)
  if (!normalizedAlbumKey) return []

  const snapshot = getLibraryTrackSnapshot()
  if (snapshot) {
    const matchedPaths = snapshot.sortedPaths.filter((path) => (
      snapshot.albumKeysByPath.get(path) === normalizedAlbumKey
    ))
    return readEffectiveTrackRowsByPaths(matchedPaths)
  }

  return readEffectiveTrackRows(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
    WHERE astra_normalize_album_key(COALESCE(o.album, t.album)) = ?
  `, [normalizedAlbumKey])
}

function normalizeGenreName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function normalizeGenreNames(values: readonly unknown[] | null | undefined): string[] {
  if (!values) return []

  const unique = new Map<string, string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    for (const rawPart of value.split(/[;\u0000]+/)) {
      const display = normalizeGenreName(rawPart)
      if (!display) continue
      const key = display.toLocaleLowerCase()
      if (!key || unique.has(key)) continue
      unique.set(key, display)
    }
  }

  return Array.from(unique.values())
}

function serializeGenreNames(names: readonly unknown[] | null | undefined): string | null {
  const normalized = normalizeGenreNames(names)
  return normalized.length > 0 ? JSON.stringify(normalized) : null
}

function deserializeGenreNames(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim().length === 0) return []

  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? normalizeGenreNames(parsed) : []
  } catch {
    return []
  }
}

function formatGenreNames(names: readonly unknown[] | null | undefined): string {
  return normalizeGenreNames(names).join('; ')
}

function getGenreNamesForTrack(track: Pick<DbTrackRow, 'genre' | 'genre_names_json'>): string[] {
  const storedGenres = deserializeGenreNames(track.genre_names_json)
  if (storedGenres.length > 0) return storedGenres
  return normalizeGenreNames(track.genre ? [track.genre] : [])
}

function resolveGenreStorageFields(values: readonly unknown[] | null | undefined): {
  genre: string | null
  genreNamesJson: string | null
} {
  const genres = normalizeGenreNames(values)
  return {
    genre: genres.length > 0 ? formatGenreNames(genres) : null,
    genreNamesJson: serializeGenreNames(genres)
  }
}

function resolveTrackGenreStorageFields(track: { genre: string | null; genres?: readonly string[] | null }): {
  genre: string | null
  genreNamesJson: string | null
} {
  const sourceGenres = track.genres && track.genres.length > 0 ? track.genres : (track.genre ? [track.genre] : [])
  return resolveGenreStorageFields(sourceGenres)
}

function attachAlbumIdentityKeys(
  tracks: readonly DbTrackRow[],
  libraryTracks?: readonly DbTrackRow[],
  latestSyncSummary: LatestLibrarySyncSummary | null = getLatestLibrarySyncSummary(),
  includeDisabledSources = false
): DbTrack[] {
  if (tracks.length === 0) return []

  if (!libraryTracks) {
    const snapshot = getLibraryTrackSnapshot(includeDisabledSources)
    if (snapshot) {
      return attachAlbumIdentityKeysWithMap(
        tracks,
        snapshot.identityKeysByPath,
        latestSyncSummary,
        snapshot.artistNamesByPath,
        snapshot.albumArtistNamesByPath
      )
    }
  }

  const effectiveLibraryTracks = libraryTracks ?? readAlbumIdentityRowsForTracks(tracks)
  const artistIndex = buildArtistIdentityIndex(effectiveLibraryTracks)
  const albumIdentityKeysByPath = buildAlbumIdentityKeysByPath(effectiveLibraryTracks, artistIndex)
  const artistNamesByPath = new Map(effectiveLibraryTracks.map((track) => [
    track.path,
    resolveTrackArtistNames(track, artistIndex)
  ]))
  const albumArtistNamesByPath = new Map(effectiveLibraryTracks.map((track) => [
    track.path,
    resolveTrackArtistNames(track, artistIndex, true)
  ]))
  return attachAlbumIdentityKeysWithMap(
    tracks,
    albumIdentityKeysByPath,
    latestSyncSummary,
    artistNamesByPath,
    albumArtistNamesByPath
  )
}

function attachAlbumIdentityKeysWithMap(
  tracks: readonly DbTrackRow[],
  albumIdentityKeysByPath: ReadonlyMap<string, string>,
  latestSyncSummary: LatestLibrarySyncSummary | null = getLatestLibrarySyncSummary(),
  artistNamesByPath?: ReadonlyMap<string, string[]>,
  albumArtistNamesByPath?: ReadonlyMap<string, string[]>
): DbTrack[] {
  if (tracks.length === 0) return []

  return tracks.map((track) => {
    const {
      sync_session_key,
      latest_sync_dismissed_at,
      artist_names_json,
      album_artist_names_json,
      genre_names_json,
      ...rest
    } = track
    const artistNames = artistNamesByPath?.get(track.path) ?? deserializeArtistNames(artist_names_json)
    const albumArtistNames = albumArtistNamesByPath?.get(track.path) ?? deserializeArtistNames(album_artist_names_json)
    const genres = getGenreNamesForTrack({ genre: rest.genre, genre_names_json })
    return {
      ...rest,
      artist: rest.artist,
      artist_names: artistNames,
      album_artist: rest.album_artist ?? (albumArtistNames.length > 0 ? formatArtistNames(albumArtistNames) : null),
      album_artist_names: albumArtistNames,
      genre: genres.length > 0 ? formatGenreNames(genres) : rest.genre,
      genres,
      album_identity_key: albumIdentityKeysByPath.get(track.path) ?? buildFallbackAlbumIdentityKeyFromTrack(track),
      is_new: isTrackNewForLatestSync(sync_session_key, latestSyncSummary, latest_sync_dismissed_at)
    }
  })
}

function readEffectiveTracks(sql: string, libraryTracks?: readonly DbTrackRow[], params: unknown[] = [], includeDisabledSources = false): DbTrack[] {
  const tracks = readEffectiveTrackRows(sql, params)
  return attachAlbumIdentityKeys(tracks, libraryTracks, undefined, includeDisabledSources)
}

function normalizeRequiredTextField(value: string, fieldName: 'title' | 'artist' | 'album'): string {
  const normalized = value.trim()
  if (!normalized) {
    throw new Error(`${fieldName} cannot be empty.`)
  }
  return normalized
}

function normalizeOptionalTextField(value: string | null): string | null {
  if (value === null) return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function normalizeOptionalIntegerField(value: number | null, fieldName: 'year' | 'trackNumber' | 'discNumber'): number | null {
  if (value === null) return null
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer.`)
  }
  return value
}

function hasOverrideValues(row: TrackMetadataOverrideRow): boolean {
  return (
    row.title !== null ||
    row.artist !== null ||
    row.album !== null ||
    row.album_artist !== null ||
    row.genre !== null ||
    row.year !== null ||
    row.track_number !== null ||
    row.disc_number !== null ||
    row.artwork_hash !== null ||
    row.artwork_cleared === 1
  )
}

interface CountedDisplayVariant {
  display: string
  count: number
}

interface AlbumGroupAccumulator {
  identityKey: string
  groupingMode: AlbumGroupingMode
  albumKey: string
  artistKey: string
  albumVariants: Map<string, CountedDisplayVariant>
  artistVariants: Map<string, CountedDisplayVariant>
  primaryArtistKeys: Set<string>
  aliasArtistKeys: Set<string>
  artworkCounts: Map<string, number>
  firstArtworkHash: string | null
  year: number | null
  trackCount: number
  tracks: DbTrackRow[]
}

const UNKNOWN_ALBUM_NAME = 'Unknown Album'
const UNKNOWN_ARTIST_NAME = 'Unknown Artist'
const VARIOUS_ARTISTS_NAME = 'Various Artists'

export type ArtistBrowseMode = 'strict' | 'canonical'

function normalizeDisplay(value: string): string {
  return normalizeArtistDisplay(value)
}

function normalizeKey(value: string): string {
  return normalizeIdentityKey(value)
}

function normalizeAlbumName(album: string): string {
  const normalized = normalizeDisplay(album)
  return normalized || UNKNOWN_ALBUM_NAME
}

function splitCollaborators(rawArtist: string): string[] {
  return resolveArtistCredit(rawArtist, buildArtistIdentityIndex([{ artist: rawArtist }]))
}

function splitAlbumArtistCollaborators(rawAlbumArtist: string): string[] {
  const normalized = normalizeDisplay(rawAlbumArtist)
  if (!normalized) return []

  const unified = normalized
    .replace(/\s*;\s*/g, ',')
    .replace(/\s+[x×]\s+/gi, ',')
    .replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/gi, ',')

  const unique = new Map<string, string>()
  for (const part of unified.split(',')) {
    const display = normalizeDisplay(part)
    if (!display) continue
    const key = normalizeKey(display)
    if (!key || unique.has(key)) continue
    unique.set(key, display)
  }

  return Array.from(unique.values())
}

function getParsedTrackArtistNames(track: Pick<DbTrackRow, 'artist_names_json'>): string[] {
  return deserializeArtistNames(track.artist_names_json)
}

function getParsedAlbumArtistNames(track: Pick<DbTrackRow, 'album_artist_names_json'>): string[] {
  return deserializeArtistNames(track.album_artist_names_json)
}

function getResolvedTrackArtistNames(track: Pick<DbTrackRow, 'path' | 'artist' | 'artist_names_json'>): string[] {
  const resolved = trackSnapshot?.generation === libraryWriteGeneration
    ? trackSnapshot.artistNamesByPath.get(track.path)
    : undefined
  if (resolved) return resolved
  const index = buildArtistIdentityIndex([track])
  return resolveTrackArtistNames(track, index)
}

function getResolvedAlbumArtistNames(
  track: Pick<DbTrackRow, 'path' | 'artist' | 'artist_names_json' | 'album_artist' | 'album_artist_names_json'>
): string[] {
  const resolved = trackSnapshot?.generation === libraryWriteGeneration
    ? trackSnapshot.albumArtistNamesByPath.get(track.path)
    : undefined
  if (resolved) return resolved
  const index = buildArtistIdentityIndex([track])
  return resolveTrackArtistNames(track, index, true)
}

function getCanonicalArtistIndexNames(track: Pick<DbTrackRow, 'path' | 'artist' | 'album_artist' | 'artist_names_json' | 'album_artist_names_json'>): string[] {
  const unique = new Map<string, string>()
  const addArtistName = (artistName: string) => {
    const display = normalizeDisplay(artistName)
    const key = normalizeKey(display)
    if (!key || unique.has(key)) return
    unique.set(key, display)
  }

  addArtistName(resolveCanonicalBrowseArtist(track))

  const parsedTrackArtists = getResolvedTrackArtistNames(track)
  for (const artistName of parsedTrackArtists) addArtistName(artistName)

  const parsedAlbumArtists = getResolvedAlbumArtistNames(track)
  if (parsedTrackArtists.length === 0) {
    for (const artistName of parsedAlbumArtists) addArtistName(artistName)
  }

  return Array.from(unique.values())
}

function getPrimaryArtistFromTrackArtist(trackArtist: string): string {
  const contributors = splitCollaborators(trackArtist)
  return contributors[0] ?? UNKNOWN_ARTIST_NAME
}

function getPrimaryArtistFromTrack(track: Pick<DbTrackRow, 'path' | 'artist' | 'artist_names_json'>): string {
  const parsedTrackArtists = getResolvedTrackArtistNames(track)
  if (parsedTrackArtists.length > 0) return parsedTrackArtists[0]
  return getPrimaryArtistFromTrackArtist(track.artist)
}

function getPrimaryArtistFromAlbumArtist(albumArtist: string): string {
  const contributors = splitAlbumArtistCollaborators(albumArtist)
  if (contributors.length > 0) return contributors[0]
  return normalizeDisplay(albumArtist) || UNKNOWN_ARTIST_NAME
}

function resolveStrictBrowseArtist(track: Pick<DbTrack, 'artist' | 'album_artist'>): string {
  const normalizedAlbumArtist = normalizeDisplay(track.album_artist ?? '')
  if (normalizedAlbumArtist) return normalizedAlbumArtist

  const normalizedTrackArtist = normalizeDisplay(track.artist)
  return normalizedTrackArtist || UNKNOWN_ARTIST_NAME
}

function resolveCanonicalBrowseArtist(
  track: Pick<DbTrackRow, 'path' | 'artist' | 'album_artist' | 'artist_names_json' | 'album_artist_names_json'>
): string {
  const normalizedAlbumArtist = normalizeDisplay(track.album_artist ?? '')
  if (normalizedAlbumArtist) {
    const parsedAlbumArtists = getResolvedAlbumArtistNames(track)
    if (parsedAlbumArtists.length > 0) return parsedAlbumArtists[0]
    return getPrimaryArtistFromAlbumArtist(normalizedAlbumArtist)
  }

  const normalizedPrimaryArtist = normalizeDisplay(getPrimaryArtistFromTrack(track))
  return normalizedPrimaryArtist || UNKNOWN_ARTIST_NAME
}

function trackMatchesBrowseArtist(track: DbTrackRow, targetArtistKey: string, mode: ArtistBrowseMode): boolean {
  const browseArtistKey = normalizeKey(
    mode === 'strict' ? resolveStrictBrowseArtist(track) : resolveCanonicalBrowseArtist(track)
  )
  if (browseArtistKey === targetArtistKey) return true

  if (mode === 'strict') {
    return false
  }

  if (getResolvedTrackArtistNames(track).some((name) => normalizeKey(name) === targetArtistKey)) return true
  if (getResolvedAlbumArtistNames(track).some((name) => normalizeKey(name) === targetArtistKey)) return true

  const albumArtistKey = normalizeKey(track.album_artist ?? '')
  if (albumArtistKey && albumArtistKey === targetArtistKey) return true

  const trackArtistKey = normalizeKey(track.artist)
  if (trackArtistKey && trackArtistKey === targetArtistKey) return true

  return false
}

function incrementDisplayVariant(map: Map<string, CountedDisplayVariant>, display: string): void {
  const key = normalizeKey(display)
  if (!key) return
  const existing = map.get(key)
  if (existing) {
    existing.count += 1
    return
  }
  map.set(key, { display, count: 1 })
}

function pickMostFrequentDisplayVariant(
  map: Map<string, CountedDisplayVariant>,
  fallback: string
): string {
  let best: CountedDisplayVariant | null = null
  for (const variant of map.values()) {
    if (!best || variant.count > best.count) {
      best = variant
      continue
    }
    if (
      variant.count === best.count &&
      compareBaseLocaleText(variant.display, best.display) < 0
    ) {
      best = variant
    }
  }
  return best?.display ?? fallback
}

function pickMostFrequentArtworkHash(
  artworkCounts: Map<string, number>,
  fallback: string | null
): string | null {
  let bestHash: string | null = null
  let bestCount = -1

  for (const [hash, count] of artworkCounts.entries()) {
    if (count > bestCount) {
      bestHash = hash
      bestCount = count
      continue
    }
    if (count === bestCount && bestHash && hash.localeCompare(bestHash) < 0) {
      bestHash = hash
    }
  }

  return bestHash ?? fallback
}

function compareTracksByDiscTrackTitle(
  a: Pick<DbTrackRow, 'disc_number' | 'track_number' | 'title' | 'path'>,
  b: Pick<DbTrackRow, 'disc_number' | 'track_number' | 'title' | 'path'>
): number {
  const discA = a.disc_number ?? 0
  const discB = b.disc_number ?? 0
  if (discA !== discB) return discA - discB

  const trackA = a.track_number ?? 0
  const trackB = b.track_number ?? 0
  if (trackA !== trackB) return trackA - trackB

  const titleCompare = compareBaseLocaleText(normalizeDisplay(a.title), normalizeDisplay(b.title))
  if (titleCompare !== 0) return titleCompare

  return a.path.localeCompare(b.path)
}

function compareTracksByAlbumDiscTrackTitle(
  a: Pick<DbTrackRow, 'album' | 'disc_number' | 'track_number' | 'title' | 'path'>,
  b: Pick<DbTrackRow, 'album' | 'disc_number' | 'track_number' | 'title' | 'path'>
): number {
  const albumCompare = compareBaseLocaleText(normalizeAlbumName(a.album), normalizeAlbumName(b.album))
  if (albumCompare !== 0) return albumCompare
  return compareTracksByDiscTrackTitle(a, b)
}

function addAliasArtistKey(aliasArtistKeys: Set<string>, rawValue: string): void {
  const key = normalizeKey(rawValue)
  if (!key) return
  aliasArtistKeys.add(key)
}

function addTrackArtistAliases(group: AlbumGroupAccumulator, track: DbTrackRow, primaryArtist: string): void {
  addAliasArtistKey(group.aliasArtistKeys, primaryArtist)
  addAliasArtistKey(group.aliasArtistKeys, track.artist)

  for (const collaborator of getResolvedTrackArtistNames(track)) {
    addAliasArtistKey(group.aliasArtistKeys, collaborator)
  }
  const normalizedAlbumArtist = normalizeDisplay(track.album_artist ?? '')
  if (normalizedAlbumArtist) {
    addAliasArtistKey(group.aliasArtistKeys, normalizedAlbumArtist)
  }
  for (const artistName of getResolvedAlbumArtistNames(track)) {
    addAliasArtistKey(group.aliasArtistKeys, artistName)
  }
}

function createAlbumGroupAccumulator(
  identityKey: string,
  groupingMode: AlbumGroupingMode,
  albumKey: string,
  initialArtist: string
): AlbumGroupAccumulator {
  const artistKey = normalizeKey(initialArtist) || normalizeKey('Unknown Artist')
  const aliasArtistKeys = new Set<string>()
  if (artistKey) {
    aliasArtistKeys.add(artistKey)
  }

  return {
    identityKey,
    groupingMode,
    albumKey,
    artistKey,
    albumVariants: new Map(),
    artistVariants: new Map(),
    primaryArtistKeys: new Set(),
    aliasArtistKeys,
    artworkCounts: new Map(),
    firstArtworkHash: null,
    year: null,
    trackCount: 0,
    tracks: []
  }
}

function addTrackToAlbumGroup(
  group: AlbumGroupAccumulator,
  track: DbTrackRow,
  albumName: string,
  displayArtist: string,
  primaryArtist: string
): void {
  incrementDisplayVariant(group.albumVariants, albumName)
  incrementDisplayVariant(group.artistVariants, displayArtist)
  group.trackCount += 1
  group.tracks.push(track)

  const primaryArtistKey = normalizeKey(primaryArtist)
  if (primaryArtistKey) {
    group.primaryArtistKeys.add(primaryArtistKey)
  }

  addTrackArtistAliases(group, track, primaryArtist)

  if (track.year !== null && (group.year === null || track.year > group.year)) {
    group.year = track.year
  }

  if (track.artwork_hash) {
    if (group.firstArtworkHash === null) {
      group.firstArtworkHash = track.artwork_hash
    }
    group.artworkCounts.set(track.artwork_hash, (group.artworkCounts.get(track.artwork_hash) ?? 0) + 1)
  }
}

function finalizeAlbumGroup(group: AlbumGroupAccumulator): void {
  if (
    group.groupingMode === 'shared-artwork-compilation'
    || group.groupingMode === 'metadata-compilation'
  ) {
    group.artistVariants = new Map()
    incrementDisplayVariant(group.artistVariants, VARIOUS_ARTISTS_NAME)
    group.artistKey = normalizeKey(VARIOUS_ARTISTS_NAME)
  } else {
    const displayArtist = pickMostFrequentDisplayVariant(group.artistVariants, 'Unknown Artist')
    group.artistKey = normalizeKey(displayArtist) || normalizeKey('Unknown Artist')
  }

  if (group.artistKey) {
    group.aliasArtistKeys.add(group.artistKey)
  }
}

function buildAlbumGroups(tracks: DbTrackRow[]): Map<string, AlbumGroupAccumulator> {
  const groups = new Map<string, AlbumGroupAccumulator>()

  for (const identityGroup of groupTracksByAlbumIdentity(tracks, (track) => track.path).values()) {
    const group = createAlbumGroupAccumulator(
      identityGroup.identityKey,
      identityGroup.groupingMode,
      identityGroup.albumKey,
      identityGroup.displayArtist
    )

    for (const track of identityGroup.tracks) {
      const albumName = normalizeAlbumName(track.album)
      const primaryArtist = normalizeDisplay(getPrimaryArtistFromTrack(track)) || UNKNOWN_ARTIST_NAME
      addTrackToAlbumGroup(group, track, albumName, identityGroup.displayArtist, primaryArtist)
    }

    groups.set(group.identityKey, group)
  }

  for (const group of groups.values()) {
    finalizeAlbumGroup(group)
  }

  return groups
}

interface ResolvedAlbumIdentity {
  identityKey: string
  groupingMode: AlbumGroupingMode
  albumKey: string
  displayArtist: string
}

interface AlbumSummaryAccumulator {
  identityKey: string
  groupingMode: AlbumGroupingMode
  albumKey: string
  displayArtist: string
  albumVariants: Map<string, CountedDisplayVariant>
  artistVariants: Map<string, CountedDisplayVariant>
  artworkCounts: Map<string, number>
  firstArtworkHash: string | null
  year: number | null
  trackCount: number
  availableTrackCount: number
  playCount: number
  favoriteTrackCount: number
  lastPlayedAt: number | null
  latestAddedAt: number
  hasUnplayedLatestSyncTrack: boolean
}

function createAlbumSummaryAccumulator(identity: ResolvedAlbumIdentity): AlbumSummaryAccumulator {
  return {
    identityKey: identity.identityKey,
    groupingMode: identity.groupingMode,
    albumKey: identity.albumKey,
    displayArtist: identity.displayArtist,
    albumVariants: new Map(),
    artistVariants: new Map(),
    artworkCounts: new Map(),
    firstArtworkHash: null,
    year: null,
    trackCount: 0,
    availableTrackCount: 0,
    playCount: 0,
    favoriteTrackCount: 0,
    lastPlayedAt: null,
    latestAddedAt: 0,
    hasUnplayedLatestSyncTrack: false
  }
}

function addTrackToAlbumSummary(
  group: AlbumSummaryAccumulator,
  track: DbTrackRow,
  latestSyncSummary: LatestLibrarySyncSummary | null,
  favoritePaths?: ReadonlySet<string>
): void {
  incrementDisplayVariant(group.albumVariants, normalizeAlbumName(track.album))
  incrementDisplayVariant(group.artistVariants, group.displayArtist)
  group.trackCount += 1
  if (track.is_available !== 0) group.availableTrackCount += 1
  group.playCount += Math.max(0, Math.trunc(track.play_count || 0))
  if (favoritePaths?.has(track.path)) group.favoriteTrackCount += 1
  if (track.last_played_at !== null && (group.lastPlayedAt === null || track.last_played_at > group.lastPlayedAt)) {
    group.lastPlayedAt = track.last_played_at
  }
  group.latestAddedAt = Math.max(group.latestAddedAt, track.added_at || 0)

  if (track.year !== null && (group.year === null || track.year > group.year)) {
    group.year = track.year
  }

  if (track.artwork_hash) {
    if (group.firstArtworkHash === null) {
      group.firstArtworkHash = track.artwork_hash
    }
    group.artworkCounts.set(track.artwork_hash, (group.artworkCounts.get(track.artwork_hash) ?? 0) + 1)
  }

  if (!group.hasUnplayedLatestSyncTrack) {
    group.hasUnplayedLatestSyncTrack = isTrackNewForLatestSync(
      track.sync_session_key,
      latestSyncSummary,
      track.latest_sync_dismissed_at
    )
  }
}

// Which tracks form which album depends only on the visible tracks and their album,
// artist, numbering and artwork fields, which is what the library write generation
// tracks. Every album, artist and Home query needs these groups, and regrouping the
// whole library was most of the cost of each one, so they are kept until the library
// changes. The rows themselves are read fresh on every call: play counts, favorites and
// availability change without changing the grouping.
interface VisibleAlbumGroup {
  identity: ResolvedAlbumIdentity
  tracks: readonly DbTrackRow[]
}
let visibleAlbumGrouping: {
  generation: number
  dataVersion: number
  groups: Array<{ identity: ResolvedAlbumIdentity; paths: string[] }>
  trackCount: number
} | null = null

function groupVisibleTracksByAlbum(tracks: readonly DbTrackRow[]): VisibleAlbumGroup[] {
  if (!db || tracks.length === 0) return []
  // The generation only sees this connection's writes; data_version sees the others.
  const dataVersion = db.get<{ data_version: number }>('PRAGMA data_version')!.data_version
  const kept = visibleAlbumGrouping
  if (kept && kept.generation === libraryWriteGeneration && kept.dataVersion === dataVersion
    && kept.trackCount === tracks.length) {
    const rowsByPath = new Map<string, DbTrackRow>()
    for (const track of tracks) rowsByPath.set(track.path, track)
    const groups: VisibleAlbumGroup[] = []
    let sameTracks = true
    for (const group of kept.groups) {
      const members: DbTrackRow[] = []
      for (const path of group.paths) {
        const row = rowsByPath.get(path)
        if (!row) {
          sameTracks = false
          break
        }
        members.push(row)
      }
      if (!sameTracks) break
      groups.push({ identity: group.identity, tracks: members })
    }
    if (sameTracks) return groups
  }

  const groups = measureLibraryQuery('groupVisibleAlbums', () => {
    const grouped: VisibleAlbumGroup[] = []
    for (const identityGroup of groupTracksByAlbumIdentity(tracks, (track) => track.path).values()) {
      grouped.push({
        identity: {
          identityKey: identityGroup.identityKey,
          groupingMode: identityGroup.groupingMode,
          albumKey: identityGroup.albumKey,
          displayArtist: identityGroup.displayArtist
        },
        tracks: identityGroup.tracks
      })
    }
    return grouped
  })
  visibleAlbumGrouping = {
    generation: libraryWriteGeneration,
    dataVersion,
    groups: groups.map((group) => ({ identity: group.identity, paths: group.tracks.map((track) => track.path) })),
    trackCount: tracks.length
  }
  return groups
}

function collectAlbumSummaryGroups(
  latestSyncSummary: LatestLibrarySyncSummary | null,
  favoritePaths?: ReadonlySet<string>,
  onTrack?: (identityKey: string, track: DbTrackRow) => void
): Map<string, AlbumSummaryAccumulator> {
  const groups = new Map<string, AlbumSummaryAccumulator>()
  const tracks = readEffectiveTrackRows(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${VISIBLE_TRACK_FROM_CLAUSE}
  `)

  for (const { identity, tracks: members } of groupVisibleTracksByAlbum(tracks)) {
    const group = createAlbumSummaryAccumulator(identity)
    for (const track of members) {
      addTrackToAlbumSummary(group, track, latestSyncSummary, favoritePaths)
      onTrack?.(identity.identityKey, track)
    }
    groups.set(identity.identityKey, group)
  }

  return groups
}

function collectEligibleAlbumIdentityKeys(
  options: AlbumListOptions = {}
): Set<string> {
  const albumEligibilityOptions: AlbumEligibilityOptions = {
    includeSingles: options.includeSingles === true
  }
  const groups = collectAlbumSummaryGroups(null)
  const identityKeys = new Set<string>()

  for (const group of groups.values()) {
    if (isAlbumGroupEligible(group, albumEligibilityOptions)) {
      identityKeys.add(group.identityKey)
    }
  }

  return identityKeys
}

/** Listed tracks that are no longer on their server, or that a removed server left behind. */
const GONE_FROM_SOURCE_REASONS = ['missing_upstream', 'source_deleted']
const isRemoteSourceType = (type: string): type is RemoteSourceCounts['provider'] =>
  type === 'subsonic' || type === 'jellyfin' || type === 'plex'
let remoteSourceCountsCache: { generation: number; counts: RemoteSourceCounts[] } | null = null

/**
 * How many tracks and albums each server has in the library, for Settings → Servers.
 * Tracks the server no longer has don't count; tracks unavailable during an outage do.
 * Albums are counted as the Albums view shows them (album identity, singles left out),
 * so a server's albums are those with at least one of its tracks. Grouping albums reads
 * the whole library, so the result is kept until the library next changes.
 */
export function getRemoteSourceCounts(): RemoteSourceCounts[] {
  if (!db) return []
  const generation = libraryWriteGeneration
  if (remoteSourceCountsCache?.generation === generation) return remoteSourceCountsCache.counts
  return measureLibraryQuery('getRemoteSourceCounts', () => {
    const gone = GONE_FROM_SOURCE_REASONS.map(() => '?').join(', ')
    const rows = db!.all<{ source_type: string; source_id: number; tracks: number }>(`
      SELECT source_type, source_id, COUNT(*) AS tracks
      FROM tracks
      WHERE source_type IN ('subsonic', 'jellyfin', 'plex') AND source_id IS NOT NULL
        AND (availability_reason IS NULL OR availability_reason NOT IN (${gone}))
      GROUP BY source_type, source_id
    `, GONE_FROM_SOURCE_REASONS)

    // A Plex server's libraries are one server: each library maps to its server's first library.
    const plexServerOf = new Map<number, string>()
    const firstLibrary = new Map<string, number>()
    for (const source of listPlexSources().sort((a, b) => a.id - b.id)) {
      const server = JSON.stringify([source.account_id, source.server_id])
      if (!firstLibrary.has(server)) firstLibrary.set(server, source.id)
      plexServerOf.set(source.id, `plex:${firstLibrary.get(server)}`)
    }
    const serverOf = (key: string, type: string, id: number) => type === 'plex' ? plexServerOf.get(id) ?? key : key

    // Which sources and servers each album has tracks from (only those that are on are listed).
    const sourcesByAlbum = new Map<string, Set<string>>()
    const serversByAlbum = new Map<string, Set<string>>()
    const groups = collectAlbumSummaryGroups(null, undefined, (identityKey, track) => {
      if (!isRemoteSourceType(track.source_type) || track.source_id == null) return
      if (track.availability_reason && GONE_FROM_SOURCE_REASONS.includes(track.availability_reason)) return
      const key = `${track.source_type}:${track.source_id}`
      let sources = sourcesByAlbum.get(identityKey)
      if (!sources) sourcesByAlbum.set(identityKey, sources = new Set())
      sources.add(key)
      let servers = serversByAlbum.get(identityKey)
      if (!servers) serversByAlbum.set(identityKey, servers = new Set())
      servers.add(serverOf(key, track.source_type, track.source_id))
    })
    const albums = new Map<string, number>()
    const serverAlbums = new Map<string, number>()
    for (const [identityKey, sources] of sourcesByAlbum) {
      const group = groups.get(identityKey)
      if (!group || !isAlbumGroupEligible(group, { includeSingles: false })) continue
      for (const key of sources) albums.set(key, (albums.get(key) ?? 0) + 1)
      for (const key of serversByAlbum.get(identityKey) ?? []) serverAlbums.set(key, (serverAlbums.get(key) ?? 0) + 1)
    }
    const visible = new Set(db!.all<{ key: string }>(`
      SELECT 'subsonic:' || id AS key FROM subsonic_sources WHERE enabled = 1
      UNION ALL SELECT 'jellyfin:' || id FROM jellyfin_sources WHERE enabled = 1
      UNION ALL SELECT 'plex:' || id FROM plex_sources WHERE enabled = 1 AND deleted = 0
    `).map(row => row.key))

    const counts = rows.filter(row => isRemoteSourceType(row.source_type)).map(row => {
      const key = `${row.source_type}:${row.source_id}`
      return { provider: row.source_type as RemoteSourceCounts['provider'], sourceId: Number(row.source_id),
        tracks: Number(row.tracks) || 0, albums: visible.has(key) ? albums.get(key) ?? 0 : null,
        serverAlbums: visible.has(key) ? serverAlbums.get(serverOf(key, row.source_type, Number(row.source_id))) ?? 0 : null }
    })
    remoteSourceCountsCache = { generation, counts }
    return counts
  })
}

// Initialize database
export async function initDatabase(): Promise<void> {
  const userDataPath = app.getPath('userData')
  dbPath = join(userDataPath, 'library.db')
  artworkDir = join(userDataPath, 'artwork')
  playlistCoverDir = join(userDataPath, 'playlist-covers')
  artistImageDir = join(userDataPath, 'artist-images')

  // Create artwork and custom image directories.
  try {
    await mkdir(artworkDir, { recursive: true })
    await mkdir(playlistCoverDir, { recursive: true })
    await mkdir(artistImageDir, { recursive: true })
  } catch (err) {
    console.error('Failed to create media cache directories:', { artworkDir, playlistCoverDir, artistImageDir }, err)
  }

  await backupExistingSqlJsDatabase()

  invalidateLibraryTrackSnapshot()
  db = new LibrarySqliteDatabase(new BetterSqliteDatabase(dbPath, { timeout: 5000 }))
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  // The default rollback journal flushes to disk twice on every commit. Every library
  // write runs on the main thread, and on Windows and Linux each flush waits for the
  // disk. WAL only flushes at checkpoints. A power cut can lose the last few seconds
  // of writes but cannot corrupt the database.
  const journalMode = (db.pragma('journal_mode = WAL') as Array<{ journal_mode?: unknown }> | undefined)?.[0]?.journal_mode
  // NORMAL is only crash-safe together with WAL, so a database that stayed on the
  // rollback journal keeps the default.
  if (journalMode === 'wal') db.pragma('synchronous = NORMAL')
  else console.warn('Library database could not switch to WAL journaling:', journalMode)
  db.registerFunction('astra_normalize_album_key', { deterministic: true }, normalizeSqliteAlbumKey)
  db.registerFunction('astra_dynamic_text_key', { deterministic: true }, normalizeDynamicPlaylistText)

  // Create tables
  db.run(`
    CREATE TABLE IF NOT EXISTS tracks (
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
      track_total INTEGER,
      disc_number INTEGER,
      disc_total INTEGER,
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
      is_iamf INTEGER,
      replaygain_track_gain_db REAL,
      replaygain_album_gain_db REAL,
      replaygain_track_gain_scanned INTEGER NOT NULL DEFAULT 0,
      replaygain_album_gain_scanned INTEGER NOT NULL DEFAULT 0,
      bpm REAL,
      musical_key TEXT,
      source_type TEXT NOT NULL DEFAULT 'local',
      source_id INTEGER,
      source_track_id TEXT,
      source_path TEXT,
      is_available INTEGER NOT NULL DEFAULT 1,
      availability_reason TEXT,
      file_created_at INTEGER,
      file_created_at_scanned INTEGER NOT NULL DEFAULT 0,
      scanned_mtime_ms REAL,
      scanned_size INTEGER,
      play_count INTEGER NOT NULL DEFAULT 0,
      last_played_at INTEGER,
      sync_session_key TEXT,
      latest_sync_dismissed_at INTEGER,
      added_at INTEGER NOT NULL,
      modified_at INTEGER NOT NULL
    )
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS track_metadata_overrides (
      track_path TEXT PRIMARY KEY NOT NULL,
      title TEXT,
      artist TEXT,
      album TEXT,
      album_artist TEXT,
      genre TEXT,
      year INTEGER,
      track_number INTEGER,
      disc_number INTEGER,
      artwork_hash TEXT,
      artwork_cleared INTEGER,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (track_path) REFERENCES tracks(path) ON DELETE CASCADE
    )
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS track_album_identities (
      track_path TEXT PRIMARY KEY NOT NULL,
      album_identity_key TEXT NOT NULL,
      album_key TEXT NOT NULL,
      grouping_mode TEXT NOT NULL,
      display_artist TEXT NOT NULL,
      FOREIGN KEY (track_path) REFERENCES tracks(path) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `)
  ensureDerivedIdentityPathUpdatesCascade()

  db.run(`
    CREATE TRIGGER IF NOT EXISTS trg_track_metadata_overrides_cleanup
    AFTER DELETE ON tracks
    FOR EACH ROW
    BEGIN
      DELETE FROM track_metadata_overrides WHERE track_path = OLD.path;
    END;
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS lyrics_cache (
      track_path TEXT PRIMARY KEY NOT NULL,
      metadata_signature TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      provider TEXT,
      plain_lyrics TEXT,
      synced_lyrics TEXT,
      synced_lines_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  db.run(`
    CREATE TRIGGER IF NOT EXISTS trg_lyrics_cache_cleanup
    AFTER DELETE ON tracks
    FOR EACH ROW
    BEGIN
      DELETE FROM lyrics_cache WHERE track_path = OLD.path;
    END;
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS lyrics_track_overrides (
      track_path TEXT PRIMARY KEY NOT NULL,
      format TEXT,
      plain_lyrics TEXT,
      synced_lyrics TEXT,
      synced_lines_json TEXT NOT NULL,
      sync_offset_ms INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (track_path) REFERENCES tracks(path) ON DELETE CASCADE
    )
  `)

  db.run(`
    CREATE TRIGGER IF NOT EXISTS trg_lyrics_track_overrides_cleanup
    AFTER DELETE ON tracks
    FOR EACH ROW
    BEGIN
      DELETE FROM lyrics_track_overrides WHERE track_path = OLD.path;
    END;
  `)

  // Per-track loudness analysis results. Deliberately a separate table from
  // tracks: per-play writes here must not invalidate the library track snapshot.
  db.run(`
    CREATE TABLE IF NOT EXISTS track_loudness (
      track_path TEXT PRIMARY KEY NOT NULL,
      loudness_lufs REAL NOT NULL,
      peak_linear REAL,
      method TEXT NOT NULL,
      file_size INTEGER,
      file_mtime_ms INTEGER,
      analyzed_at INTEGER NOT NULL
    )
  `)

  db.run(`
    CREATE TRIGGER IF NOT EXISTS trg_track_loudness_cleanup
    AFTER DELETE ON tracks
    FOR EACH ROW
    BEGIN
      DELETE FROM track_loudness WHERE track_path = OLD.path;
    END;
  `)

  // User-assigned track ratings (half-star steps, 0.5-5). Like favorites,
  // deliberately NOT cleaned up by an AFTER DELETE trigger: remote resyncs
  // delete and re-insert tracks, and ratings must survive that round trip.
  // updated_at is the hook for a future mobile sync; note an unrate cannot be
  // synced without tombstones (accepted for now).
  db.run(`
    CREATE TABLE IF NOT EXISTS track_ratings (
      track_path TEXT PRIMARY KEY NOT NULL,
      rating REAL NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  // A separate row survives an explicit clear. No row means the file may supply
  // the rating. Like track_ratings, this survives temporary track deletion.
  db.run(`CREATE TABLE IF NOT EXISTS track_rating_overrides (
    track_path TEXT PRIMARY KEY NOT NULL,
    updated_at INTEGER NOT NULL
  )`)

  // Play counts broken down by the install that produced them, so stats imported from
  // another machine ADD to the local count instead of one overwriting the other, while
  // re-importing the same file stays a no-op (each origin merges with MAX, not addition).
  // tracks.play_count is the denormalized sum over these rows and stays the read path for
  // sorting, the tracklist column, and dynamic playlists.
  // Path-keyed and trigger-free for the same reason as ratings and favorites: a remote
  // resync deletes and re-inserts track rows, and counts must survive that.
  db.run(`
    CREATE TABLE IF NOT EXISTS track_play_origins (
      track_path TEXT NOT NULL,
      origin_id TEXT NOT NULL,
      play_count INTEGER NOT NULL DEFAULT 0,
      last_played_at INTEGER,
      PRIMARY KEY (track_path, origin_id)
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_track_play_origins_path ON track_play_origins(track_path)')

  // Schema migration: existing libraries may not have channels yet.
  try {
    db.run('ALTER TABLE tracks ADD COLUMN channels INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN artist_names_json TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN album_artist_names_json TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN genre_names_json TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN track_total INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN disc_total INTEGER')
  } catch {
    // Column already exists.
  }

  // Schema migration: extended codec metadata for pre-play Atmos/multichannel indicators.
  try {
    db.run('ALTER TABLE tracks ADD COLUMN codec TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN codec_profile TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN is_atmos_joc INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN is_iamf INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN replaygain_track_gain_db REAL')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN replaygain_album_gain_db REAL')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN replaygain_track_gain_scanned INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN replaygain_album_gain_scanned INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN bpm REAL')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN musical_key TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run(`ALTER TABLE tracks ADD COLUMN source_type TEXT NOT NULL DEFAULT 'local'`)
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN source_id INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN source_track_id TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN source_path TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN is_available INTEGER NOT NULL DEFAULT 1')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN availability_reason TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN file_created_at INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN file_created_at_scanned INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }
  const trackColumns = new Set(db.all<{ name: string }>('PRAGMA table_info(tracks)').map(row => row.name))
  if (!trackColumns.has('scanned_mtime_ms')) db.run('ALTER TABLE tracks ADD COLUMN scanned_mtime_ms REAL')
  if (!trackColumns.has('scanned_size')) db.run('ALTER TABLE tracks ADD COLUMN scanned_size INTEGER')
  // Existing non-null values were necessarily obtained by an earlier scan or
  // backfill. Null remains unchecked once after migration, then the explicit
  // flags distinguish a legitimate absent tag/timestamp from unfinished work.
  db.run(`
    UPDATE tracks
    SET replaygain_track_gain_scanned = 1
    WHERE replaygain_track_gain_db IS NOT NULL
      AND replaygain_track_gain_scanned = 0
  `)
  db.run(`
    UPDATE tracks
    SET replaygain_album_gain_scanned = 1
    WHERE replaygain_album_gain_db IS NOT NULL
      AND replaygain_album_gain_scanned = 0
  `)
  db.run(`
    UPDATE tracks
    SET file_created_at_scanned = 1
    WHERE file_created_at IS NOT NULL
      AND file_created_at_scanned = 0
  `)
  try {
    db.run('ALTER TABLE tracks ADD COLUMN sync_session_key TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN latest_sync_dismissed_at INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE tracks ADD COLUMN last_played_at INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE track_metadata_overrides ADD COLUMN artwork_hash TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE track_metadata_overrides ADD COLUMN artwork_cleared INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE lyrics_track_overrides ADD COLUMN sync_offset_ms INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE lyrics_track_overrides ADD COLUMN format TEXT')
  } catch {
    // Column already exists.
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE NOT NULL,
      added_at INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      scan_mount_path TEXT
    )
  `)
  try {
    db.run('ALTER TABLE folders ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists.
  }

  if (!db.all<{ name: string }>('PRAGMA table_info(folders)').some(row => row.name === 'scan_mount_path')) {
    db.run('ALTER TABLE folders ADD COLUMN scan_mount_path TEXT')
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS folder_exclusions (
      folder_id INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      absolute_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(folder_id, relative_path)
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_folder_exclusions_folder ON folder_exclusions(folder_id)')
  db.run('CREATE INDEX IF NOT EXISTS idx_folder_exclusions_absolute ON folder_exclusions(absolute_path)')

  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_source_scope ON tracks(source_type, source_id)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_source_track ON tracks(source_type, source_id, source_track_id)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_sync_session_key ON tracks(sync_session_key)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_play_count ON tracks(play_count DESC)')
  db.run('CREATE INDEX IF NOT EXISTS idx_tracks_last_played ON tracks(last_played_at DESC)')
  db.run('CREATE INDEX IF NOT EXISTS idx_lyrics_cache_updated_at ON lyrics_cache(updated_at)')
  db.run('CREATE INDEX IF NOT EXISTS idx_lyrics_track_overrides_updated_at ON lyrics_track_overrides(updated_at)')

  db.run(`
    CREATE TABLE IF NOT EXISTS subsonic_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      username TEXT NOT NULL,
      secret_encrypted TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_error TEXT,
      last_error_kind TEXT,
      last_sync_at INTEGER,
      last_checked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_subsonic_sources_enabled ON subsonic_sources(enabled)')

  db.run(`
    CREATE TABLE IF NOT EXISTS jellyfin_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      username TEXT NOT NULL,
      secret_encrypted TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_error TEXT,
      last_error_kind TEXT,
      last_sync_at INTEGER,
      last_checked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_jellyfin_sources_enabled ON jellyfin_sources(enabled)')

  db.run(`CREATE TABLE IF NOT EXISTS plex_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, base_url TEXT NOT NULL,
    username TEXT NOT NULL, account_id TEXT NOT NULL, server_id TEXT NOT NULL,
    library_id TEXT NOT NULL, library_name TEXT NOT NULL, secret_encrypted TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT NOT NULL DEFAULT 'unknown',
    last_error TEXT, last_error_kind TEXT, last_sync_at INTEGER, last_checked_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(account_id, server_id, library_id)
  )`)
  // Schema migration: why a server last failed (sign-in, unreachable, sync), for existing databases.
  for (const table of ['subsonic_sources', 'jellyfin_sources', 'plex_sources']) {
    try { db.run(`ALTER TABLE ${table} ADD COLUMN last_error_kind TEXT`) } catch { /* Column already exists. */ }
  }


  db.run(`CREATE TABLE IF NOT EXISTS remote_playlist_sync (provider TEXT NOT NULL, source_id INTEGER NOT NULL,
    fingerprint TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (provider, source_id))`)

  db.run(`CREATE TABLE IF NOT EXISTS provider_state_sync (
    provider TEXT NOT NULL, source_id INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (provider, source_id)
  )`)
  db.run(`CREATE TABLE IF NOT EXISTS provider_state_baselines (
    provider TEXT NOT NULL, source_id INTEGER NOT NULL, track_path TEXT NOT NULL,
    field TEXT NOT NULL, value_json TEXT NOT NULL,
    PRIMARY KEY (provider, source_id, track_path, field)
  )`)

  db.run(`UPDATE tracks SET source_type = 'local' WHERE source_type IS NULL OR TRIM(source_type) = ''`)
  db.run('UPDATE tracks SET is_available = 1 WHERE is_available IS NULL')

  // Favorites table
  db.run(`
    CREATE TABLE IF NOT EXISTS favorites (
      track_path TEXT PRIMARY KEY NOT NULL,
      added_at INTEGER NOT NULL
    )
  `)

  // Recently played table
  db.run(`
    CREATE TABLE IF NOT EXISTS recently_played (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_path TEXT NOT NULL,
      played_at INTEGER NOT NULL
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_recently_played_time ON recently_played(played_at DESC)')

  // Detailed local listening history. Sessions retain a metadata snapshot so
  // personal history remains intelligible after a track leaves the library;
  // segments represent only continuous wall-clock time spent in `playing`.
  db.run(`
    CREATE TABLE IF NOT EXISTS listening_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      generation TEXT NOT NULL,
      session_key TEXT NOT NULL,
      track_id INTEGER,
      track_path TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      album_artist TEXT,
      album_identity_key TEXT NOT NULL,
      artwork_hash TEXT,
      source_type TEXT NOT NULL,
      duration_seconds REAL NOT NULL DEFAULT 0,
      source_playlist_id INTEGER,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      listened_seconds REAL NOT NULL DEFAULT 0,
      qualified_at INTEGER,
      UNIQUE(generation, session_key),
      FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE SET NULL,
      FOREIGN KEY (source_playlist_id) REFERENCES playlists(id) ON DELETE SET NULL
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_listening_sessions_started ON listening_sessions(started_at)')
  db.run('CREATE INDEX IF NOT EXISTS idx_listening_sessions_qualified ON listening_sessions(qualified_at)')
  db.run('CREATE INDEX IF NOT EXISTS idx_listening_sessions_track ON listening_sessions(track_id)')

  db.run(`
    CREATE TABLE IF NOT EXISTS listening_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      segment_key TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      last_observed_at INTEGER NOT NULL,
      ended_at INTEGER,
      listened_seconds REAL NOT NULL DEFAULT 0,
      UNIQUE(session_id, segment_key),
      FOREIGN KEY (session_id) REFERENCES listening_sessions(id) ON DELETE CASCADE
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_listening_segments_time ON listening_segments(started_at, last_observed_at)')

  // Playlists table
  db.run(`
    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_played_at INTEGER,
      custom_cover_hash TEXT,
      kind TEXT NOT NULL DEFAULT 'normal',
      dynamic_rules_json TEXT,
      remote_source_type TEXT,
      remote_source_id INTEGER,
      remote_playlist_id TEXT
    )
  `)
  try {
    db.run('ALTER TABLE playlists ADD COLUMN last_played_at INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlists ADD COLUMN custom_cover_hash TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run("ALTER TABLE playlists ADD COLUMN kind TEXT NOT NULL DEFAULT 'normal'")
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlists ADD COLUMN dynamic_rules_json TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlists ADD COLUMN remote_source_type TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlists ADD COLUMN remote_source_id INTEGER')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlists ADD COLUMN remote_playlist_id TEXT')
  } catch {
    // Column already exists.
  }
  try { db.run('ALTER TABLE playlists ADD COLUMN remote_writable INTEGER NOT NULL DEFAULT 0') } catch { /* Existing column. */ }
  try { db.run('ALTER TABLE playlists ADD COLUMN remote_deletable INTEGER') } catch { /* Existing column. */ }
  db.run("UPDATE playlists SET kind = 'normal' WHERE kind IS NULL OR kind NOT IN ('normal', 'dynamic')")
  db.run("UPDATE playlists SET dynamic_rules_json = NULL WHERE kind <> 'dynamic'")
  db.run('CREATE INDEX IF NOT EXISTS idx_playlists_last_played ON playlists(last_played_at DESC)')
  db.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_playlists_remote_source
    ON playlists(remote_source_type, remote_source_id, remote_playlist_id)
    WHERE remote_source_type IS NOT NULL
      AND remote_source_id IS NOT NULL
      AND remote_playlist_id IS NOT NULL
  `)

  // Artist images table
  db.run(`
    CREATE TABLE IF NOT EXISTS artist_images (
      browse_mode TEXT NOT NULL,
      artist_key TEXT NOT NULL,
      artist_name TEXT NOT NULL,
      manual_image_hash TEXT,
      detected_image_hash TEXT,
      detected_source_path TEXT,
      detected_source_mtime INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (browse_mode, artist_key)
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_artist_images_browse_mode ON artist_images(browse_mode)')

  // Playlist tracks table
  db.run(`
    CREATE TABLE IF NOT EXISTS playlist_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      track_path TEXT NOT NULL,
      position INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      fallback_title TEXT,
      fallback_artist TEXT,
      fallback_album TEXT,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
    )
  `)
  try {
    db.run('ALTER TABLE playlist_tracks ADD COLUMN fallback_title TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlist_tracks ADD COLUMN fallback_artist TEXT')
  } catch {
    // Column already exists.
  }
  try {
    db.run('ALTER TABLE playlist_tracks ADD COLUMN fallback_album TEXT')
  } catch {
    // Column already exists.
  }
  try { db.run('ALTER TABLE playlist_tracks ADD COLUMN remote_entry_id TEXT') } catch { /* Existing column. */ }
  db.run('CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist ON playlist_tracks(playlist_id, position)')
  // Playlist rows are ordered occurrences, not unique memberships. Older
  // databases may still carry the legacy membership constraint, so remove it
  // before any imports or path-repair work can create repeated occurrences.
  db.run('DROP INDEX IF EXISTS idx_playlist_tracks_membership')

  // Desktop<->mobile LAN sync (phoneSync.ts): playlist sync identity, deletion
  // tombstones, and incoming favorites that haven't matched a local track yet.
  db.run(`
    CREATE TABLE IF NOT EXISTS favorite_tombstones (
      sync_key TEXT PRIMARY KEY NOT NULL,
      deleted_at INTEGER NOT NULL
    )
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS favorite_sync_pending (
      sync_key TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      added_at INTEGER NOT NULL
    )
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS playlist_tombstones (
      sync_uid TEXT PRIMARY KEY NOT NULL,
      deleted_at INTEGER NOT NULL
    )
  `)
  try {
    db.run('ALTER TABLE playlists ADD COLUMN sync_uid TEXT')
  } catch {
    // Column already exists.
  }
  db.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_playlists_sync_uid
    ON playlists(sync_uid)
    WHERE sync_uid IS NOT NULL
  `)

  // Generic app metadata table (schema/migration flags, etc.)
  db.run(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  if (getAppMeta('rating-origins-migrated-v1') !== '1') {
    db.run('INSERT OR IGNORE INTO track_rating_overrides SELECT track_path, updated_at FROM track_ratings')
    db.run('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)', ['rating-origins-migrated-v1', '1', Date.now()])
  }
  ratingPreferences = { enabled: false, writeToFiles: false }
  try {
    const stored = JSON.parse(getAppMeta(RATING_PREFERENCES_KEY) ?? 'null')
    if (stored) ratingPreferences = { enabled: stored.enabled === true, writeToFiles: stored.writeToFiles === true }
  } catch { /* A malformed preference never grants file-write permission. */ }

  db.run(`
    CREATE TABLE IF NOT EXISTS home_playback_sources (
      source_key TEXT PRIMARY KEY NOT NULL,
      source_json TEXT NOT NULL,
      track_id INTEGER REFERENCES tracks(id) ON DELETE CASCADE,
      last_played_at INTEGER NOT NULL
    )
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_home_sources_recent ON home_playback_sources(last_played_at DESC)')
  db.run('CREATE INDEX IF NOT EXISTS idx_home_sources_track ON home_playback_sources(track_id)')
  if (!db.get("SELECT 1 FROM app_meta WHERE key = 'home_sources_migrated_v1'")) {
    beginLibraryWriteTransaction()
    try {
      for (const playlist of db.all<{ id: number; last_played_at: number }>(
        'SELECT id, last_played_at FROM playlists WHERE last_played_at IS NOT NULL'
      )) {
        upsertHomePlaybackSource({ type: 'playlist', playlistId: playlist.id }, null, playlist.last_played_at)
      }
      writeAppMetaValue('home_sources_migrated_v1', '1')
      commitLibraryWriteTransaction()
    } catch (error) {
      rollbackLibraryWriteTransaction()
      throw error
    }
  }

  // Older versions recorded completion for these whole-library backfills but
  // could not distinguish "checked and absent" from "not checked" per row.
  // Carry the completed migration state into the new per-track flags so an
  // upgrade does not force one unnecessary full metadata pass.
  const replayGainBackfillCompleted = db.get<{ value?: unknown }>(
    "SELECT value FROM app_meta WHERE key = 'replaygain_backfill_v3_done' LIMIT 1"
  )?.value === '1'
  if (replayGainBackfillCompleted) {
    db.run(`
      UPDATE tracks
      SET replaygain_track_gain_scanned = 1,
          replaygain_album_gain_scanned = 1
      WHERE source_type = 'local'
        AND (
          replaygain_track_gain_scanned = 0
          OR replaygain_album_gain_scanned = 0
        )
    `)
  }
  const fileCreatedAtBackfillCompleted = db.get<{ value?: unknown }>(
    "SELECT value FROM app_meta WHERE key = 'file_created_at_backfill_v1_done' LIMIT 1"
  )?.value === '1'
  if (fileCreatedAtBackfillCompleted) {
    db.run(`
      UPDATE tracks
      SET file_created_at_scanned = 1
      WHERE source_type = 'local'
        AND file_created_at_scanned = 0
    `)
  }

  // Last, because it reads its completion flag out of app_meta.
  backfillTrackPlayOrigins()

  // Upgrade-time repair for histories and path-keyed user data orphaned by a
  // folder reorganization in an older Astra version.
  reconcileMissingTrackReferencesByMetadata()

  rebuildDerivedLibraryState()
  await saveDatabase()
}

// Close database
export function closeDatabase(): void {
  if (pendingSnapshotRebuildTimer) {
    clearTimeout(pendingSnapshotRebuildTimer)
    pendingSnapshotRebuildTimer = null
  }
  if (db) {
    db.close()
    db = null
  }
  invalidateLibraryTrackSnapshot()
  heldTrackSnapshot = null
  heldStoredTrackSnapshot = null
  visibleAlbumGrouping = null
  artistListCache.clear()
  homeReleaseSummaryCache = null
}

export function setReplayGainScanEnabled(enabled: boolean): void {
  replayGainScanEnabled = Boolean(enabled)
}

export function getRatingPreferences(): RatingPreferences {
  return { ...ratingPreferences }
}

export async function initializeRatingPreferences(legacyEnabled: unknown): Promise<RatingPreferences> {
  if (getAppMeta(RATING_PREFERENCES_KEY) === null) {
    await setRatingPreferences({ enabled: legacyEnabled === true, writeToFiles: false })
  }
  return getRatingPreferences()
}

export async function setRatingPreferences(value: RatingPreferences): Promise<RatingPreferences> {
  if (!value || typeof value.enabled !== 'boolean' || typeof value.writeToFiles !== 'boolean') {
    throw new Error('Invalid rating preferences.')
  }
  await setAppMeta(RATING_PREFERENCES_KEY, JSON.stringify(value))
  ratingPreferences = { enabled: value.enabled, writeToFiles: value.writeToFiles }
  return getRatingPreferences()
}

export function getAppMeta(key: string): string | null {
  if (!db) return null
  const row = db.get<{ value?: unknown }>('SELECT value FROM app_meta WHERE key = ? LIMIT 1', [key])
  return typeof row?.value === 'string' ? row.value : null
}

export async function setAppMeta(key: string, value: string): Promise<void> {
  if (!db) return
  const now = Date.now()
  db.run(
    `INSERT INTO app_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, now]
  )
  await saveDatabase()
}

export function getLatestLibrarySyncSummary(): LatestLibrarySyncSummary | null {
  const rawValue = getAppMeta(LATEST_LIBRARY_SYNC_SUMMARY_META_KEY)
  if (!rawValue) return null

  try {
    const parsed = JSON.parse(rawValue) as {
      sessionKey?: unknown
      completedAt?: unknown
      newAlbumIdentityKeys?: unknown
    }

    const sessionKey = typeof parsed.sessionKey === 'string' ? parsed.sessionKey.trim() : ''
    const completedAt = typeof parsed.completedAt === 'number' && Number.isFinite(parsed.completedAt)
      ? parsed.completedAt
      : Number.NaN
    if (!sessionKey || !Number.isFinite(completedAt)) {
      return null
    }

    const keys = Array.isArray(parsed.newAlbumIdentityKeys)
      ? parsed.newAlbumIdentityKeys
      : []
    const newAlbumIdentityKeys = Array.from(new Set(
      keys
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    )).sort((a, b) => a.localeCompare(b))

    return {
      sessionKey,
      completedAt,
      newAlbumIdentityKeys
    }
  } catch {
    return null
  }
}

export async function setLatestLibrarySyncSummary(summary: LatestLibrarySyncSummary): Promise<void> {
  await setAppMeta(LATEST_LIBRARY_SYNC_SUMMARY_META_KEY, JSON.stringify(summary))
}

function normalizeSubsonicLastStatus(value: unknown): SubsonicSourceLastStatus {
  if (value === 'ok') return 'ok'
  if (value === 'error') return 'error'
  if (value === 'disabled') return 'disabled'
  if (value === 'syncing') return 'syncing'
  return 'unknown'
}

function normalizeJellyfinLastStatus(value: unknown): JellyfinSourceLastStatus {
  if (value === 'ok') return 'ok'
  if (value === 'error') return 'error'
  if (value === 'disabled') return 'disabled'
  if (value === 'syncing') return 'syncing'
  return 'unknown'
}

function toSubsonicSourcePublic(row: SubsonicSourceRow): SubsonicSourcePublic {
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    username: row.username,
    enabled: row.enabled,
    last_status: normalizeSubsonicLastStatus(row.last_status),
    last_error: row.last_error,
    last_error_kind: normalizeSourceErrorKind(row.last_error_kind),
    last_sync_at: row.last_sync_at,
    last_checked_at: row.last_checked_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_stored_secret: typeof row.secret_encrypted === 'string' && row.secret_encrypted.trim().length > 0
  }
}

function toJellyfinSourcePublic(row: JellyfinSourceRow): JellyfinSourcePublic {
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    username: row.username,
    enabled: row.enabled,
    last_status: normalizeJellyfinLastStatus(row.last_status),
    last_error: row.last_error,
    last_error_kind: normalizeSourceErrorKind(row.last_error_kind),
    last_sync_at: row.last_sync_at,
    last_checked_at: row.last_checked_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_stored_secret: typeof row.secret_encrypted === 'string' && row.secret_encrypted.trim().length > 0
  }
}

export function getProviderSyncSetting(ref: ProviderSyncRef): { fingerprint: string; enabled: number } | null {
  return db?.get<{ fingerprint: string; enabled: number }>(
    'SELECT fingerprint, enabled FROM provider_state_sync WHERE provider = ? AND source_id = ?',
    [ref.provider, ref.sourceId]) ?? null
}

export async function setProviderSyncSetting(ref: ProviderSyncRef, fingerprint: string, enabled: boolean): Promise<void> {
  if (!db) throw new Error('Database not initialized')
  const previous = getProviderSyncSetting(ref)
  if (previous?.fingerprint !== fingerprint || !enabled) {
    db.run('DELETE FROM provider_state_baselines WHERE provider = ? AND source_id = ?', [ref.provider, ref.sourceId])
  }
  db.run(`INSERT INTO provider_state_sync (provider, source_id, fingerprint, enabled) VALUES (?, ?, ?, ?)
    ON CONFLICT(provider, source_id) DO UPDATE SET fingerprint = excluded.fingerprint, enabled = excluded.enabled`,
  [ref.provider, ref.sourceId, fingerprint, enabled ? 1 : 0])
  await saveDatabase()
}

export function getProviderSyncTracks(ref: ProviderSyncRef, path?: string): ProviderSyncTrack[] {
  if (!db) return []
  const links = getProviderFavoriteLinks().localByRemote
  return db.all<{ path: string; id: string; title: string; artist: string; favorite: number; rating: number | null; baseline: string | null }>(`
    SELECT t.path, t.source_track_id AS id, COALESCE(t.title, t.path) AS title,
      COALESCE(t.artist, '') AS artist, CASE WHEN f.track_path IS NULL THEN 0 ELSE 1 END AS favorite, r.rating,
      b.value_json AS baseline
    FROM tracks t LEFT JOIN favorites f ON f.track_path = t.path
    LEFT JOIN track_ratings r ON r.track_path = t.path
    LEFT JOIN provider_state_baselines b ON b.provider = t.source_type AND b.source_id = t.source_id
      AND b.track_path = t.path AND b.field = 'favorite'
    WHERE t.source_type = ? AND t.source_id = ? AND t.source_track_id IS NOT NULL
      ${path === undefined ? '' : 'AND t.path = ?'}`, path === undefined ? [ref.provider, ref.sourceId] : [ref.provider, ref.sourceId, path])
    .map(({ baseline, ...row }) => {
      const localPath = links.get(row.path)
      const favorite = row.favorite === 1
      if (!localPath) return { ...row, favorite }
      const localFavorite = Boolean(db!.get('SELECT 1 FROM favorites WHERE track_path = ?', [localPath]))
      const favoriteMixed = favorite !== localFavorite
      // At first connection preserve either Astra copy's favorite. Afterwards,
      // the value differing from the acknowledged baseline is the newer edit.
      return { ...row, favoriteMixed, favorite: favoriteMixed ? baseline !== 'true' : favorite }
    })
}

interface ProviderFavoriteLink extends ProviderSyncRef { path: string }
interface ProviderFavoriteLinks {
  generation: number
  localByRemote: Map<string, string>
  remoteByLocal: Map<string, ProviderFavoriteLink[]>
}
let providerFavoriteLinks: ProviderFavoriteLinks | null = null

function getProviderFavoriteLinks(): ProviderFavoriteLinks {
  if (providerFavoriteLinks?.generation === libraryWriteGeneration) return providerFavoriteLinks
  type Row = { path: string; title: string; artist: string; album: string; duration: number;
    source_type: string; source_id: number | null }
  const groups = new Map<string, Row[]>()
  const rows = db?.all<Row>(`SELECT t.path, COALESCE(o.title, t.title) AS title,
    COALESCE(o.artist, t.artist) AS artist, COALESCE(o.album, t.album) AS album,
    t.duration, t.source_type, t.source_id FROM tracks t
    LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
    WHERE t.is_available = 1 AND t.source_type IN ('local', 'subsonic', 'jellyfin')`) ?? []
  for (const row of rows) {
    if (!(row.duration > 0) || [row.title, row.artist, row.album].some(value =>
      !value?.trim() || /^\[?unknown(?: artist| album)?\]?$/i.test(value.trim()))) continue
    const key = buildTrackSyncKey(row.title, row.artist, row.album)
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  const links: ProviderFavoriteLinks = { generation: libraryWriteGeneration, localByRemote: new Map(), remoteByLocal: new Map() }
  for (const group of groups.values()) {
    const local = group.filter(row => row.source_type === 'local')
    const remote = group.filter(row => row.source_type !== 'local')
    for (const target of remote) {
      const candidates = local.filter(row => Math.abs(row.duration - target.duration) <= 2)
      if (candidates.length !== 1) continue
      const match = candidates[0]
      if (remote.filter(row => row.source_type === target.source_type && row.source_id === target.source_id
        && Math.abs(row.duration - match.duration) <= 2).length !== 1) continue
      links.localByRemote.set(target.path, match.path)
      const matches = links.remoteByLocal.get(match.path) ?? []
      matches.push({ provider: target.source_type as ProviderSyncRef['provider'], sourceId: target.source_id!, path: target.path })
      links.remoteByLocal.set(match.path, matches)
    }
  }
  providerFavoriteLinks = links
  return links
}

export function getProviderFavoriteTargets(localPath: string): ProviderFavoriteLink[] {
  return getProviderFavoriteLinks().remoteByLocal.get(localPath) ?? []
}

export function getProviderFavoritePaths(remotePath: string): string[] {
  const localPath = getProviderFavoriteLinks().localByRemote.get(remotePath)
  return localPath ? [remotePath, localPath] : [remotePath]
}

export function getProviderSyncBaselines(ref: ProviderSyncRef): Map<string, ProviderSyncValue> {
  const rows = db?.all<{ track_path: string; field: string; value_json: string }>(
    'SELECT track_path, field, value_json FROM provider_state_baselines WHERE provider = ? AND source_id = ?',
    [ref.provider, ref.sourceId]) ?? []
  return new Map(rows.map(row => [JSON.stringify([row.track_path, row.field]), JSON.parse(row.value_json) as ProviderSyncValue]))
}

export function saveProviderSyncBaseline(ref: ProviderSyncRef, path: string, field: ProviderSyncField, value: ProviderSyncValue): void {
  if (!db) throw new Error('Database not initialized')
  db.run(`INSERT INTO provider_state_baselines (provider, source_id, track_path, field, value_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider, source_id, track_path, field) DO UPDATE SET value_json = excluded.value_json`,
  [ref.provider, ref.sourceId, path, field, JSON.stringify(value)])
}

export function listSubsonicSources(): SubsonicSourcePublic[] {
  if (!db) return []
  return db.all<SubsonicSourceRow>(`
    SELECT
      id,
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    FROM subsonic_sources
    ORDER BY created_at ASC, id ASC
  `).map(toSubsonicSourcePublic)
}

export function getSubsonicSourceById(sourceId: number): SubsonicSourceRow | null {
  if (!db) return null
  const row = db.get<SubsonicSourceRow>(`
    SELECT
      id,
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    FROM subsonic_sources
    WHERE id = ?
    LIMIT 1
  `, [sourceId]) ?? null
  if (!row) return null
  row.last_status = normalizeSubsonicLastStatus(row.last_status)
  return row
}

export async function createSubsonicSource(input: {
  name: string
  base_url: string
  username: string
  secret_encrypted: string
  enabled: number
  last_status?: SubsonicSourceLastStatus
}): Promise<SubsonicSourcePublic> {
  if (!db) {
    throw new Error('Database not initialized')
  }
  const now = Date.now()
  db.run(
    `INSERT INTO subsonic_sources (
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    [
      input.name.trim(),
      input.base_url.trim(),
      input.username.trim(),
      input.secret_encrypted,
      input.enabled ? 1 : 0,
      normalizeSubsonicLastStatus(input.last_status),
      now,
      now
    ]
  )

  const sourceId = Number(db.get<{ id?: unknown }>('SELECT last_insert_rowid() as id')?.id ?? 0)
  const source = getSubsonicSourceById(sourceId)
  if (!source) {
    throw new Error('Failed to create Subsonic source.')
  }
  await saveDatabase()
  return toSubsonicSourcePublic(source)
}

export async function updateSubsonicSource(
  sourceId: number,
  input: {
    name?: string
    base_url?: string
    username?: string
    secret_encrypted?: string
    enabled?: number
    last_status?: SubsonicSourceLastStatus
    last_error?: string | null
    last_error_kind?: SourceErrorKind | null
    last_sync_at?: number | null
    last_checked_at?: number | null
  },
  options: { persist?: boolean } = {}
): Promise<SubsonicSourcePublic> {
  if (!db) {
    throw new Error('Database not initialized')
  }
  const current = getSubsonicSourceById(sourceId)
  if (!current) {
    throw new Error('Subsonic source not found.')
  }

  const now = Date.now()
  db.run(
    `UPDATE subsonic_sources
     SET name = ?,
         base_url = ?,
         username = ?,
         secret_encrypted = ?,
         enabled = ?,
         last_status = ?,
         last_error = ?,
         last_error_kind = ?,
         last_sync_at = ?,
         last_checked_at = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      input.name !== undefined ? input.name.trim() : current.name,
      input.base_url !== undefined ? input.base_url.trim() : current.base_url,
      input.username !== undefined ? input.username.trim() : current.username,
      input.secret_encrypted !== undefined ? input.secret_encrypted : current.secret_encrypted,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled,
      input.last_status !== undefined ? normalizeSubsonicLastStatus(input.last_status) : normalizeSubsonicLastStatus(current.last_status),
      input.last_error !== undefined ? input.last_error : current.last_error,
      input.last_error_kind !== undefined ? input.last_error_kind : current.last_error_kind ?? null,
      input.last_sync_at !== undefined ? input.last_sync_at : current.last_sync_at,
      input.last_checked_at !== undefined ? input.last_checked_at : current.last_checked_at,
      now,
      sourceId
    ],
    { affectsLibrary: input.enabled !== undefined && (input.enabled ? 1 : 0) !== current.enabled }
  )

  const next = getSubsonicSourceById(sourceId)
  if (!next) {
    throw new Error('Failed to update Subsonic source.')
  }

  if (next.base_url !== current.base_url || next.username !== current.username || next.secret_encrypted !== current.secret_encrypted) {
    db.run('DELETE FROM lyrics_cache WHERE track_path LIKE ?', [`subsonic://${sourceId}/track/%`])
  }

  if (options.persist !== false) {
    await saveDatabase()
  }

  return toSubsonicSourcePublic(next)
}

export function listJellyfinSources(): JellyfinSourcePublic[] {
  if (!db) return []
  return db.all<JellyfinSourceRow>(`
    SELECT
      id,
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    FROM jellyfin_sources
    ORDER BY created_at ASC, id ASC
  `).map(toJellyfinSourcePublic)
}

export function getJellyfinSourceById(sourceId: number): JellyfinSourceRow | null {
  if (!db) return null
  const row = db.get<JellyfinSourceRow>(`
    SELECT
      id,
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    FROM jellyfin_sources
    WHERE id = ?
    LIMIT 1
  `, [sourceId]) ?? null
  if (!row) return null
  row.last_status = normalizeJellyfinLastStatus(row.last_status)
  return row
}

export async function createJellyfinSource(input: {
  name: string
  base_url: string
  username: string
  secret_encrypted: string
  enabled: number
  last_status?: JellyfinSourceLastStatus
}): Promise<JellyfinSourcePublic> {
  if (!db) {
    throw new Error('Database not initialized')
  }
  const now = Date.now()
  db.run(
    `INSERT INTO jellyfin_sources (
      name,
      base_url,
      username,
      secret_encrypted,
      enabled,
      last_status,
      last_error,
      last_error_kind,
      last_sync_at,
      last_checked_at,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    [
      input.name.trim(),
      input.base_url.trim(),
      input.username.trim(),
      input.secret_encrypted,
      input.enabled ? 1 : 0,
      normalizeJellyfinLastStatus(input.last_status),
      now,
      now
    ]
  )

  const sourceId = Number(db.get<{ id?: unknown }>('SELECT last_insert_rowid() as id')?.id ?? 0)
  const source = getJellyfinSourceById(sourceId)
  if (!source) {
    throw new Error('Failed to create Jellyfin source.')
  }
  await saveDatabase()
  return toJellyfinSourcePublic(source)
}

export async function updateJellyfinSource(
  sourceId: number,
  input: {
    name?: string
    base_url?: string
    username?: string
    secret_encrypted?: string
    enabled?: number
    last_status?: JellyfinSourceLastStatus
    last_error?: string | null
    last_error_kind?: SourceErrorKind | null
    last_sync_at?: number | null
    last_checked_at?: number | null
  },
  options: { persist?: boolean } = {}
): Promise<JellyfinSourcePublic> {
  if (!db) {
    throw new Error('Database not initialized')
  }
  const current = getJellyfinSourceById(sourceId)
  if (!current) {
    throw new Error('Jellyfin source not found.')
  }

  const now = Date.now()
  db.run(
    `UPDATE jellyfin_sources
     SET name = ?,
         base_url = ?,
         username = ?,
         secret_encrypted = ?,
         enabled = ?,
         last_status = ?,
         last_error = ?,
         last_error_kind = ?,
         last_sync_at = ?,
         last_checked_at = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      input.name !== undefined ? input.name.trim() : current.name,
      input.base_url !== undefined ? input.base_url.trim() : current.base_url,
      input.username !== undefined ? input.username.trim() : current.username,
      input.secret_encrypted !== undefined ? input.secret_encrypted : current.secret_encrypted,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled,
      input.last_status !== undefined ? normalizeJellyfinLastStatus(input.last_status) : normalizeJellyfinLastStatus(current.last_status),
      input.last_error !== undefined ? input.last_error : current.last_error,
      input.last_error_kind !== undefined ? input.last_error_kind : current.last_error_kind ?? null,
      input.last_sync_at !== undefined ? input.last_sync_at : current.last_sync_at,
      input.last_checked_at !== undefined ? input.last_checked_at : current.last_checked_at,
      now,
      sourceId
    ],
    { affectsLibrary: input.enabled !== undefined && (input.enabled ? 1 : 0) !== current.enabled }
  )

  const next = getJellyfinSourceById(sourceId)
  if (!next) {
    throw new Error('Failed to update Jellyfin source.')
  }

  if (options.persist !== false) {
    await saveDatabase()
  }

  return toJellyfinSourcePublic(next)
}

function deleteTrackRelatedRows(trackPaths: string[]): void {
  if (!db || trackPaths.length === 0) return
  for (let offset = 0; offset < trackPaths.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = trackPaths.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    db.run(`DELETE FROM playlist_tracks WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM favorites WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM track_ratings WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM track_rating_overrides WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE} WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM recently_played WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM track_metadata_overrides WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM lyrics_cache WHERE track_path IN (${placeholders})`, chunk)
    db.run(`DELETE FROM lyrics_track_overrides WHERE track_path IN (${placeholders})`, chunk)
  }
}

function deleteTrackRelatedRowsByPathPattern(trackPathPattern: string): void {
  if (!db || trackPathPattern.trim().length === 0) return
  db.run('DELETE FROM playlist_tracks WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM favorites WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM track_ratings WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM track_rating_overrides WHERE track_path LIKE ?', [trackPathPattern])
  db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE} WHERE track_path LIKE ?`, [trackPathPattern])
  db.run('DELETE FROM recently_played WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM track_metadata_overrides WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM lyrics_cache WHERE track_path LIKE ?', [trackPathPattern])
  db.run('DELETE FROM lyrics_track_overrides WHERE track_path LIKE ?', [trackPathPattern])
}

// Tables keyed by track_path with a PK/UNIQUE constraint on it. track_loudness
// is deliberately absent from deleteTrackRelatedRows (its delete trigger covers
// that path) but must move here or a path rewrite would orphan its rows.
const UNIQUE_TRACK_PATH_KEYED_TABLES = [
  'track_metadata_overrides',
  'lyrics_cache',
  'lyrics_track_overrides',
  'track_loudness',
  'track_ratings',
  'track_rating_overrides',
  'favorites'
] as const

// Keyed on (track_path, origin_id) rather than track_path alone, so it needs its own
// rename handling instead of riding UNIQUE_TRACK_PATH_KEYED_TABLES.
const PLAY_ORIGIN_TABLE = 'track_play_origins'

function moveTrackChildRows(oldPath: string, newPath: string): void {
  if (!db || oldPath === newPath) return
  // Every playlist row is an occurrence, so carry all of them to the repaired
  // path even when the target track already appears in the same playlist.
  db.run('UPDATE playlist_tracks SET track_path = ? WHERE track_path = ?', [newPath, oldPath])
  // Move ownership together with its value (including an explicit clear).
  // A newly scanned tag rating must not outrank an Astra edit at the old path.
  db.run(`DELETE FROM track_ratings WHERE track_path = ?
    AND EXISTS (SELECT 1 FROM track_rating_overrides WHERE track_path = ?)
    AND NOT EXISTS (SELECT 1 FROM track_rating_overrides WHERE track_path = ?)`, [newPath, oldPath, newPath])
  for (const table of UNIQUE_TRACK_PATH_KEYED_TABLES) {
    db.run(`UPDATE OR IGNORE ${table} SET track_path = ? WHERE track_path = ?`, [newPath, oldPath])
    // Leftovers exist only when the target path already had a row (PK/UNIQUE
    // conflict) — the surviving path's data wins.
    db.run(`DELETE FROM ${table} WHERE track_path = ?`, [oldPath])
  }
  moveHomeTrackSource(oldPath, newPath)
  movePlayOriginRows(oldPath, newPath)
  db.run('UPDATE recently_played SET track_path = ? WHERE track_path = ?', [newPath, oldPath])
}

/**
 * Folds one path's play origins into another's. Unlike the other child tables, a collision
 * here is summed rather than resolved in the survivor's favour: both rows are the same
 * install's plays of the same physical file recorded under two path spellings, so dropping
 * one would lose real plays.
 */
function movePlayOriginRows(oldPath: string, newPath: string): void {
  if (!db || oldPath === newPath) return
  db.run(`
    INSERT INTO ${PLAY_ORIGIN_TABLE} (track_path, origin_id, play_count, last_played_at)
    SELECT ?, origin_id, play_count, last_played_at FROM ${PLAY_ORIGIN_TABLE} WHERE track_path = ?
    ON CONFLICT(track_path, origin_id) DO UPDATE SET
      play_count = ${PLAY_ORIGIN_TABLE}.play_count + excluded.play_count,
      last_played_at = CASE
        WHEN excluded.last_played_at IS NULL THEN ${PLAY_ORIGIN_TABLE}.last_played_at
        WHEN ${PLAY_ORIGIN_TABLE}.last_played_at IS NULL THEN excluded.last_played_at
        ELSE MAX(${PLAY_ORIGIN_TABLE}.last_played_at, excluded.last_played_at)
      END
  `, [newPath, oldPath])
  db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE} WHERE track_path = ?`, [oldPath])
}

/** Rewrites tracks.play_count / last_played_at from the per-origin rows. */
function recomputePlayCountsFromOrigins(trackPaths: readonly string[]): number {
  if (!db || trackPaths.length === 0) return 0
  let updated = 0
  for (let offset = 0; offset < trackPaths.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = trackPaths.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    db.run(`
      UPDATE tracks SET
        play_count = COALESCE((
          SELECT SUM(o.play_count) FROM ${PLAY_ORIGIN_TABLE} o WHERE o.track_path = tracks.path
        ), 0),
        last_played_at = (
          SELECT MAX(o.last_played_at) FROM ${PLAY_ORIGIN_TABLE} o WHERE o.track_path = tracks.path
        )
      WHERE tracks.path IN (${placeholders})
        AND (
          tracks.play_count IS NOT COALESCE((
            SELECT SUM(o.play_count) FROM ${PLAY_ORIGIN_TABLE} o WHERE o.track_path = tracks.path
          ), 0)
          OR tracks.last_played_at IS NOT (
            SELECT MAX(o.last_played_at) FROM ${PLAY_ORIGIN_TABLE} o WHERE o.track_path = tracks.path
          )
        )
    `, chunk, { keepsTrackSnapshot: true })
    updated += Number(db.get<{ changed?: unknown }>('SELECT changes() AS changed')?.changed) || 0
  }
  return updated
}

function refreshListeningSessionAlbumIdentities(trackPaths: readonly string[]): number {
  if (!db || trackPaths.length === 0) return 0
  const uniquePaths = new Set(trackPaths)
  const allTracks = readAllTrackRowsUnordered()
  const albumIdentityKeyByPath = buildAlbumIdentityKeysByPath(allTracks)
  let updated = 0

  for (const track of allTracks) {
    if (!uniquePaths.has(track.path)) continue
    const albumIdentityKey = albumIdentityKeyByPath.get(track.path)
      ?? buildFallbackAlbumIdentityKeyFromTrack(track)
    updated += db.run(`
      UPDATE listening_sessions
      SET album_identity_key = ?
      WHERE track_id = ?
        AND album_identity_key IS NOT ?
    `, [albumIdentityKey, track.id, albumIdentityKey]).changes
  }

  return updated
}

// Rewrite a track's path in place (casing repair after a folder rename),
// carrying every path-keyed child row along so ratings, favorites and playlist
// membership survive. Callers must ensure no other tracks row occupies newPath.
function renameTrackPath(oldPath: string, newPath: string): void {
  if (!db || oldPath === newPath) return
  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()
  try {
    // track_metadata_overrides / lyrics_track_overrides hold FKs on
    // tracks(path); with immediate enforcement neither parent-first nor
    // child-first rewrites can succeed, so defer checks until COMMIT.
    db.pragma('defer_foreign_keys = ON')
    // Derived identities are rebuilt from source metadata after the rename.
    db.run('DELETE FROM track_album_identities WHERE track_path IN (?, ?)', [oldPath, newPath])
    db.run('UPDATE tracks SET path = ? WHERE path = ?', [newPath, oldPath])
    moveTrackChildRows(oldPath, newPath)
    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (err) {
    if (ownsTransaction) rollbackLibraryWriteTransaction()
    throw err
  }
}

interface DuplicateTrackRowRef {
  id: number
  path: string
}

interface TrackMergeStatsRow {
  play_count: number | null
  last_played_at: number | null
  added_at: number | null
}

// Collapse case-variant duplicate rows for one physical file into the survivor,
// preserving user data: child rows move to the survivor's path (survivor wins
// on conflict), play counts sum, added_at keeps the earliest date.
function mergeDuplicateTrackRows(survivorId: number, survivorPath: string, losers: DuplicateTrackRowRef[]): void {
  if (!db || losers.length === 0) return
  let playCount = 0
  let lastPlayedAt: number | null = null
  let addedAt: number | null = null

  const accumulateStats = (row: TrackMergeStatsRow | undefined): void => {
    if (!row) return
    playCount += row.play_count ?? 0
    if (row.last_played_at !== null && (lastPlayedAt === null || row.last_played_at > lastPlayedAt)) {
      lastPlayedAt = row.last_played_at
    }
    if (row.added_at !== null && (addedAt === null || row.added_at < addedAt)) {
      addedAt = row.added_at
    }
  }

  accumulateStats(db.get<TrackMergeStatsRow>('SELECT play_count, last_played_at, added_at FROM tracks WHERE id = ?', [survivorId]))
  for (const loser of losers) {
    accumulateStats(db.get<TrackMergeStatsRow>('SELECT play_count, last_played_at, added_at FROM tracks WHERE id = ?', [loser.id]))
    db.run('UPDATE listening_sessions SET track_id = ? WHERE track_id = ?', [survivorId, loser.id])
    // Move children before deleting the loser row so its delete triggers and
    // FK cascades fire against an already-emptied path.
    moveTrackChildRows(loser.path, survivorPath)
    db.run('DELETE FROM tracks WHERE id = ?', [loser.id])
  }
  db.run(
    'UPDATE tracks SET play_count = ?, last_played_at = ?, added_at = COALESCE(?, added_at) WHERE id = ?',
    [playCount, lastPlayedAt, addedAt, survivorId]
  )
  // moveTrackChildRows already folded each loser's origin rows into the survivor's path, so
  // the breakdown and the summed column agree without recomputing from scratch.
}

export async function mergeLocalDuplicateTracks(keepPath: string, removedPaths: readonly string[]): Promise<string[]> {
  if (!db) throw new Error('Database not initialized')
  const normalizedKeepPath = typeof keepPath === 'string' ? keepPath.trim() : ''
  const uniqueRemovedPaths = Array.from(new Set(
    removedPaths
      .map((trackPath) => (typeof trackPath === 'string' ? trackPath.trim() : ''))
      .filter((trackPath) => trackPath.length > 0 && trackPath !== normalizedKeepPath)
  ))
  if (!normalizedKeepPath || uniqueRemovedPaths.length === 0) return []

  const survivor = db.get<DuplicateTrackRowRef>(
    "SELECT id, path FROM tracks WHERE path = ? AND source_type = 'local'",
    [normalizedKeepPath]
  )
  if (!survivor) throw new Error('The selected Keep track is no longer in the local library.')

  const losers: DuplicateTrackRowRef[] = []
  for (const removedPath of uniqueRemovedPaths) {
    const loser = db.get<DuplicateTrackRowRef>(
      "SELECT id, path FROM tracks WHERE path = ? AND source_type = 'local'",
      [removedPath]
    )
    if (!loser) throw new Error(`A trashed track is no longer indexed: ${removedPath}`)
    losers.push(loser)
  }

  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()
  try {
    mergeDuplicateTrackRows(survivor.id, survivor.path, losers)
    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (error) {
    if (ownsTransaction) rollbackLibraryWriteTransaction()
    throw error
  }
  await saveDatabase()
  return losers.map((loser) => loser.path)
}

export async function deleteSubsonicSource(sourceId: number, purgeTracks: boolean): Promise<void> {
  if (!db) return
  const source = getSubsonicSourceById(sourceId)
  db.run('DELETE FROM lyrics_cache WHERE track_path LIKE ?', [`subsonic://${sourceId}/track/%`])

  if (purgeTracks) {
    const scope = purgedTrackScope('subsonic', sourceId)
    const trackPaths = db.all<{ path?: unknown }>(`SELECT path FROM tracks WHERE ${scope.where}`, scope.params)
      .map((row) => (typeof row.path === 'string' && row.path.trim().length > 0 ? row.path : null))
      .filter((path): path is string => path !== null)

    deleteTrackRelatedRows(trackPaths)
    deleteTrackRelatedRowsByPathPattern(`subsonic://${sourceId}/%`)
    db.run(`DELETE FROM tracks WHERE ${scope.where}`, scope.params)
  } else {
    db.run(
      `UPDATE tracks
       SET is_available = 0,
           availability_reason = 'source_deleted',
           modified_at = ?
       WHERE source_type = 'subsonic' AND source_id = ?`,
      [Date.now(), sourceId]
    )
  }

  if (source) {
    db.run(`
      DELETE FROM playlist_tracks
      WHERE playlist_id IN (
        SELECT id
        FROM playlists
        WHERE remote_source_type = 'subsonic'
          AND remote_source_id = ?
      )
    `, [sourceId])
    db.run(
      "DELETE FROM playlists WHERE remote_source_type = 'subsonic' AND remote_source_id = ?",
      [sourceId]
    )
    db.run('DELETE FROM subsonic_sources WHERE id = ?', [sourceId])
  }
  await saveDatabase()
}

export async function updateSubsonicSourceStatus(
  sourceId: number,
  input: {
    status: SubsonicSourceLastStatus
    error?: string | null
    errorKind?: SourceErrorKind | null
    syncedAt?: number | null
    checkedAt?: number | null
  },
  options: { persist?: boolean } = {}
): Promise<void> {
  if (!db) return
  const existing = getSubsonicSourceById(sourceId)
  if (!existing) return
  await updateSubsonicSource(
    sourceId,
    {
      last_status: normalizeSubsonicLastStatus(input.status),
      last_error: input.error === undefined ? existing.last_error : input.error,
      // A kind only goes with an error; anything else clears it.
      last_error_kind: input.status === 'error' ? (input.errorKind ?? existing.last_error_kind ?? 'sync') : null,
      last_sync_at: input.syncedAt === undefined ? existing.last_sync_at : input.syncedAt,
      last_checked_at: input.checkedAt === undefined ? existing.last_checked_at : input.checkedAt
    },
    { persist: options.persist }
  )
}

export async function markSubsonicTracksAvailability(
  sourceId: number,
  isAvailable: boolean,
  reason: string | null,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0
  const result = db.run(
    `UPDATE tracks
     SET is_available = ?,
         availability_reason = ?,
         modified_at = ?
     WHERE source_type = 'subsonic' AND source_id = ?`,
    [isAvailable ? 1 : 0, isAvailable ? null : reason, Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

/** An outage hides only playable tracks, keeping other reasons, so recovery can't revive a removed track. */
export async function markSubsonicTracksUnreachable(
  sourceId: number,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const result = db.run(
    `UPDATE tracks
     SET is_available = 0,
         availability_reason = 'source_unavailable',
         modified_at = ?
     WHERE source_type = 'subsonic'
       AND source_id = ?
       AND is_available = 1`,
    [Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

export async function restoreSubsonicTracksFromSourceUnavailable(
  sourceId: number,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const result = db.run(
    `UPDATE tracks
     SET is_available = 1,
         availability_reason = NULL,
         modified_at = ?
     WHERE source_type = 'subsonic'
       AND source_id = ?
       AND is_available = 0
       AND availability_reason = 'source_unavailable'`,
    [Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

/** Commit bounded batches before yielding: never leave our transaction open while
 * playback IPC or another library writer runs. An explicit caller transaction
 * retains its existing synchronous/atomic behavior. */
async function writeRemoteCatalogBatches<T>(
  provider: 'subsonic' | 'jellyfin' | 'plex', sourceId: number,
  tracks: readonly T[], write: (track: T) => void
): Promise<void> {
  const database = db
  if (!database) return
  const binding = () => database.get<Record<string, unknown>>(`
    SELECT base_url, username, secret_encrypted, enabled${provider === 'plex' ? ', deleted' : ''}
    FROM ${provider}_sources WHERE id = ?`, [sourceId])
  const initialBinding = JSON.stringify(binding())
  const callerOwnsTransaction = database.inTransaction
  let offset = 0
  while (offset < tracks.length) {
    if (db !== database || JSON.stringify(binding()) !== initialBinding) {
      throw new Error('The server changed during sync. Sync again to load its current library.')
    }
    if (!callerOwnsTransaction) {
      if (database.inTransaction) throw new Error('Another library update interrupted server sync. Please sync again.')
      database.run('BEGIN IMMEDIATE TRANSACTION')
    }
    try {
      const started = performance.now()
      const end = Math.min(tracks.length, offset + 200)
      do {
        write(tracks[offset++])
      } while (offset < end && (callerOwnsTransaction || performance.now() - started < 12))
      if (!callerOwnsTransaction) database.run('COMMIT')
    } catch (error) {
      if (!callerOwnsTransaction && database.inTransaction) database.run('ROLLBACK')
      throw error
    }
    if (!callerOwnsTransaction && offset < tracks.length) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
}

export function upsertSubsonicTracks(
  sourceId: number,
  tracks: SubsonicTrackUpsertInput[],
  options: { persist?: boolean; syncSessionKey?: string | null; preserveExistingArtwork?: boolean } = {}
): Promise<{ inserted: number; updated: number }> {
  return upsertRemoteCatalogTracks('subsonic', sourceId, tracks, options)
}

export async function markMissingSubsonicTracksUnavailable(
  sourceId: number,
  seenSourceTrackIds: Set<string>,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const params: Array<number | string> = [Date.now(), sourceId]
  let sql = `
    UPDATE tracks
    SET is_available = 0,
        availability_reason = 'missing_upstream',
        modified_at = ?
    WHERE source_type = 'subsonic'
      AND source_id = ?
      AND (is_available IS NOT 0 OR availability_reason IS NOT 'missing_upstream')
  `

  if (seenSourceTrackIds.size > 0) {
    // One JSON parameter. A placeholder per track hits SQLite's 32,766 variable limit.
    sql += ' AND (source_track_id IS NULL OR source_track_id NOT IN (SELECT value FROM json_each(?)))'
    params.push(JSON.stringify(Array.from(seenSourceTrackIds)))
  }

  const result = db.run(sql, params)
  const count = result.changes
  const recovered = reconcileSubsonicTrackIds(sourceId)
  if (recovered > 0) rebuildDerivedLibraryState()
  if (options.persist !== false && (count > 0 || recovered > 0)) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? Math.max(0, count - recovered) : 0
}

/** Recover a server ID change only after a complete catalog identifies missing IDs. */
function reconcileSubsonicTrackIds(sourceId: number): number {
  if (!db) return 0
  type Row = DuplicateTrackRowRef & {
    source_path: string; title: string; artist: string; album: string;
    duration: number; format: string; is_available: number; availability_reason: string | null
  }
  const tracks = db.all<Row>(`SELECT id, path, source_path, title, artist, album,
      duration, format, is_available, availability_reason FROM tracks
    WHERE source_type = 'subsonic' AND source_id = ?
      AND source_path IS NOT NULL AND TRIM(source_path) <> ''`, [sourceId])
  const currentByPath = new Map<string, Row[]>()
  for (const track of tracks) {
    if (track.is_available !== 1) continue
    const group = currentByPath.get(track.source_path) ?? []
    group.push(track)
    currentByPath.set(track.source_path, group)
  }
  const replacements = new Map<Row, Row[]>()
  for (const stale of tracks) {
    if (stale.is_available !== 0 || stale.availability_reason !== 'missing_upstream') continue
    // Subsonic paths may be virtual rather than physical. Require matching
    // metadata and duration too; never guess between indistinguishable copies.
    const candidates = (currentByPath.get(stale.source_path) ?? []).filter(current =>
      current.title === stale.title && current.artist === stale.artist && current.album === stale.album
      && current.format === stale.format && current.duration > 0 && stale.duration > 0
      && Math.abs(current.duration - stale.duration) <= 1)
    if (candidates.length !== 1) continue
    const target = candidates[0]
    const group = replacements.get(target) ?? []
    group.push(stale)
    replacements.set(target, group)
  }
  if (!replacements.size) return 0
  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()
  let recovered = 0
  try {
    for (const [target, stale] of replacements) {
      for (const old of stale) {
        db.run('UPDATE listening_sessions SET track_path = ? WHERE track_id = ? AND track_path = ?', [target.path, old.id, old.path])
        db.run(`DELETE FROM provider_state_baselines
          WHERE provider = 'subsonic' AND source_id = ? AND track_path IN (?, ?)`, [sourceId, old.path, target.path])
      }
      // Reuse reference-preserving recovery: playlists, favorites, ratings,
      // listening sessions, play counts, Home, metadata and lyrics all survive.
      mergeDuplicateTrackRows(target.id, target.path, stale)
      recovered += stale.length
    }
    refreshListeningSessionAlbumIdentities([...replacements.keys()].map(track => track.path))
    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (error) {
    if (ownsTransaction) rollbackLibraryWriteTransaction()
    throw error
  }
  return recovered
}

export async function replaceSubsonicArtworkHash(
  sourceId: number,
  currentArtworkHash: string,
  nextArtworkHash: string,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0
  const current = currentArtworkHash.trim()
  const next = nextArtworkHash.trim()
  if (!current || !next || current === next) return 0

  const result = db.run(
    `UPDATE tracks
     SET artwork_hash = ?,
         modified_at = ?
     WHERE source_type = 'subsonic'
       AND source_id = ?
       AND artwork_hash = ?`,
    [next, Date.now(), sourceId, current],
    { keepsTrackSnapshot: true }
  )
  const count = result.changes
  // Album grouping reads the artwork hash, so the snapshot does have to be rebuilt. A
  // view loading its covers swaps them one at a time (Navidrome gives every track its
  // own cover ID), and rebuilding per cover froze the app. They share one rebuild.
  if (count > 0) {
    scheduleDerivedLibraryStateRebuild()
    // An artist shows its newest track's cover, so the kept artist list is out of date now.
    artistListCache.clear()
  }
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

export function getTrackByPath(trackPath: string): DbTrack | null {
  if (!db) return null
  const row = db.get<DbTrackRow>(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
    WHERE t.path = ?
    LIMIT 1
  `, [trackPath]) ?? null
  return row ? attachAlbumIdentityKeys([row], undefined, undefined, true)[0] ?? null : null
}

export function getTrackById(trackId: number): DbTrack | null {
  if (!db || !Number.isInteger(trackId) || trackId <= 0) return null
  const row = db.get<DbTrackRow>(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
    WHERE t.id = ?
    LIMIT 1
  `, [trackId]) ?? null
  return row ? attachAlbumIdentityKeys([row], undefined, undefined, true)[0] ?? null : null
}

export async function setTrackAvailability(
  trackPath: string,
  isAvailable: boolean,
  reason: string | null,
  options: { persist?: boolean } = {}
): Promise<void> {
  if (!db) return
  db.run(
    `UPDATE tracks
     SET is_available = ?,
         availability_reason = ?,
         modified_at = ?
     WHERE path = ?`,
    [isAvailable ? 1 : 0, isAvailable ? null : reason, Date.now(), trackPath]
  )
  if (options.persist !== false) {
    await saveDatabase()
  }
}

export function getSubsonicTrackCountsBySource(sourceId: number): { total: number; available: number } {
  if (!db) return { total: 0, available: 0 }
  const row = db.get<{ total?: unknown; available?: unknown }>(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_available = 1 THEN 1 ELSE 0 END) AS available
    FROM tracks
    WHERE source_type = 'subsonic' AND source_id = ?
  `, [sourceId])
  const total = Number(row?.total ?? 0)
  const available = Number(row?.available ?? 0)
  return {
    total: Number.isFinite(total) ? total : 0,
    available: Number.isFinite(available) ? available : 0
  }
}

export async function deleteJellyfinSource(sourceId: number, purgeTracks: boolean): Promise<void> {
  if (!db) return
  const source = getJellyfinSourceById(sourceId)

  if (purgeTracks) {
    const scope = purgedTrackScope('jellyfin', sourceId)
    const trackPaths = db.all<{ path?: unknown }>(`SELECT path FROM tracks WHERE ${scope.where}`, scope.params)
      .map((row) => (typeof row.path === 'string' && row.path.trim().length > 0 ? row.path : null))
      .filter((path): path is string => path !== null)

    deleteTrackRelatedRows(trackPaths)
    deleteTrackRelatedRowsByPathPattern(`jellyfin://${sourceId}/%`)
    db.run(`DELETE FROM tracks WHERE ${scope.where}`, scope.params)
  } else {
    db.run(
      `UPDATE tracks
       SET is_available = 0,
           availability_reason = 'source_deleted',
           modified_at = ?
       WHERE source_type = 'jellyfin' AND source_id = ?`,
      [Date.now(), sourceId]
    )
  }

  if (source) {
    db.run(`DELETE FROM playlist_tracks WHERE playlist_id IN (
      SELECT id FROM playlists WHERE remote_source_type = 'jellyfin' AND remote_source_id = ?
    )`, [sourceId])
    db.run("DELETE FROM playlists WHERE remote_source_type = 'jellyfin' AND remote_source_id = ?", [sourceId])
    db.run("DELETE FROM remote_playlist_sync WHERE provider = 'jellyfin' AND source_id = ?", [sourceId])
    db.run('DELETE FROM jellyfin_sources WHERE id = ?', [sourceId])
  }
  await saveDatabase()
}

export async function updateJellyfinSourceStatus(
  sourceId: number,
  input: {
    status: JellyfinSourceLastStatus
    error?: string | null
    errorKind?: SourceErrorKind | null
    syncedAt?: number | null
    checkedAt?: number | null
  },
  options: { persist?: boolean } = {}
): Promise<void> {
  if (!db) return
  const existing = getJellyfinSourceById(sourceId)
  if (!existing) return
  await updateJellyfinSource(
    sourceId,
    {
      last_status: normalizeJellyfinLastStatus(input.status),
      last_error: input.error === undefined ? existing.last_error : input.error,
      // A kind only goes with an error; anything else clears it.
      last_error_kind: input.status === 'error' ? (input.errorKind ?? existing.last_error_kind ?? 'sync') : null,
      last_sync_at: input.syncedAt === undefined ? existing.last_sync_at : input.syncedAt,
      last_checked_at: input.checkedAt === undefined ? existing.last_checked_at : input.checkedAt
    },
    { persist: options.persist }
  )
}

export async function markJellyfinTracksAvailability(
  sourceId: number,
  isAvailable: boolean,
  reason: string | null,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0
  const result = db.run(
    `UPDATE tracks
     SET is_available = ?,
         availability_reason = ?,
         modified_at = ?
     WHERE source_type = 'jellyfin' AND source_id = ?`,
    [isAvailable ? 1 : 0, isAvailable ? null : reason, Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

/** An outage hides only playable tracks, keeping other reasons, so recovery can't revive a removed track. */
export async function markJellyfinTracksUnreachable(
  sourceId: number,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const result = db.run(
    `UPDATE tracks
     SET is_available = 0,
         availability_reason = 'source_unavailable',
         modified_at = ?
     WHERE source_type = 'jellyfin'
       AND source_id = ?
       AND is_available = 1`,
    [Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

export async function restoreJellyfinTracksFromSourceUnavailable(
  sourceId: number,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const result = db.run(
    `UPDATE tracks
     SET is_available = 1,
         availability_reason = NULL,
         modified_at = ?
     WHERE source_type = 'jellyfin'
       AND source_id = ?
       AND is_available = 0
       AND availability_reason = 'source_unavailable'`,
    [Date.now(), sourceId]
  )
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

export function upsertJellyfinTracks(sourceId: number, tracks: JellyfinTrackUpsertInput[],
  options: { persist?: boolean; syncSessionKey?: string | null } = {}) {
  return upsertRemoteCatalogTracks('jellyfin', sourceId, tracks, options)
}
export function upsertPlexTracks(sourceId: number, tracks: JellyfinTrackUpsertInput[],
  options: { persist?: boolean; syncSessionKey?: string | null } = {}) {
  return upsertRemoteCatalogTracks('plex', sourceId, tracks, options)
}

async function upsertRemoteCatalogTracks(
  provider: 'subsonic' | 'jellyfin' | 'plex',
  sourceId: number,
  tracks: SubsonicTrackUpsertInput[],
  options: { persist?: boolean; syncSessionKey?: string | null; preserveExistingArtwork?: boolean } = {}
): Promise<{ inserted: number; updated: number }> {
  if (!db || tracks.length === 0) return { inserted: 0, updated: 0 }
  const database = db
  if (!database.get(`SELECT 1 FROM ${provider}_sources WHERE id = ? LIMIT 1`, [sourceId])) {
    return { inserted: 0, updated: 0 }
  }

  const preserveArtwork = provider === 'plex' || (provider === 'subsonic' && options.preserveExistingArtwork === true)
  const matchesStored = (existing: Record<string, unknown>, entries: RemoteCatalogTrackEntries) =>
    entries.every(([key, value]) => existing[key] === value)

  // One read finds the tracks this sync would change, so an unchanged library costs no
  // per-track statements or transactions. It only narrows the work: every remaining
  // row is read again inside its write batch.
  const callerOwnsTransaction = database.inTransaction
  const stored = new Map<string, Record<string, unknown>>()
  for (const row of database.all<Record<string, unknown>>(
    'SELECT * FROM tracks WHERE source_type = ? AND source_id = ?', [provider, sourceId])) {
    stored.set(row.path as string, row)
  }
  const pending: SubsonicTrackUpsertInput[] = []
  let sliceStarted = performance.now()
  for (const track of tracks) {
    const existing = stored.get(track.path)
    if (!existing || !matchesStored(existing, remoteCatalogTrackEntries(provider, sourceId, track, existing, preserveArtwork))) {
      pending.push(track)
    }
    if (!callerOwnsTransaction && performance.now() - sliceStarted >= 12) {
      await new Promise<void>(resolve => setImmediate(resolve))
      sliceStarted = performance.now()
    }
  }
  if (pending.length === 0) return { inserted: 0, updated: 0 }

  let inserted = 0
  let updated = 0
  const now = Date.now()
  let runUpdate: ReturnType<LibrarySqliteDatabase['prepareRun']> | null = null
  let runInsert: ReturnType<LibrarySqliteDatabase['prepareRun']> | null = null
  // Each batch below discards the library snapshot. Reads between batches keep the one
  // from before the import, and the single rebuild after it picks up every change.
  beginSnapshotRebuildDeferral()
  try {
    await writeRemoteCatalogBatches(provider, sourceId, pending, (track) => {
      // Compare stored server values, not effective values with the user's overrides.
      // Read inside the batch so earlier yields cannot leave us with stale row state.
      const existing = database.get<Record<string, unknown>>('SELECT * FROM tracks WHERE path = ?', [track.path])
      const entries = remoteCatalogTrackEntries(provider, sourceId, track, existing, preserveArtwork)
      if (existing && matchesStored(existing, entries)) return

      const columns = entries.map(([key]) => key)
      const values = entries.map(([, value]) => value)
      if (existing) {
        runUpdate ??= database.prepareRun(
          `UPDATE tracks SET ${columns.map(key => `${key} = ?`).join(', ')}, modified_at = ? WHERE path = ?`)
        runUpdate([...values, now, track.path])
        updated += 1
      } else {
        runInsert ??= database.prepareRun(`INSERT INTO tracks (path, ${columns.join(', ')}, sync_session_key, added_at, modified_at)
          VALUES (?, ${columns.map(() => '?').join(', ')}, ?, ?, ?)`)
        runInsert([track.path, ...values, options.syncSessionKey ?? null, now, now])
        inserted += 1
      }
    })
  } finally {
    endSnapshotRebuildDeferral()
  }

  if (inserted > 0 || updated > 0) {
    rebuildDerivedLibraryState()
    if (options.persist !== false) await saveDatabase()
  }
  return { inserted, updated }
}

type RemoteCatalogTrackEntries = Array<readonly [string, unknown]>

/** The server-owned columns of a remote track. Comparison and writes share this set,
 * including availability. Playback history, local analysis, overrides and the original
 * import session are deliberately outside it. */
function remoteCatalogTrackEntries(
  provider: 'subsonic' | 'jellyfin' | 'plex',
  sourceId: number,
  track: SubsonicTrackUpsertInput,
  existing: Record<string, unknown> | undefined,
  preserveArtwork: boolean
): RemoteCatalogTrackEntries {
  const genreFields = resolveTrackGenreStorageFields(track)
  const artistNames = normalizeArtistNames(track.artist_names)
  const albumArtistNames = normalizeArtistNames(track.album_artist_names)
  const fields = {
    title: track.title,
    artist: track.artist,
    artist_names_json: artistNames.length > 1 ? serializeArtistNames(artistNames) : null,
    album: track.album,
    album_artist: track.album_artist,
    album_artist_names_json: albumArtistNames.length > 1 ? serializeArtistNames(albumArtistNames) : null,
    duration: track.duration,
    track_number: track.track_number,
    track_total: track.track_total ?? null,
    disc_number: track.disc_number,
    disc_total: track.disc_total ?? null,
    year: track.year,
    genre: genreFields.genre,
    genre_names_json: genreFields.genreNamesJson,
    artwork_hash: track.artwork_hash ?? (preserveArtwork ? existing?.artwork_hash ?? null : null),
    format: track.format,
    sample_rate: track.sample_rate,
    bit_depth: track.bit_depth,
    bitrate: track.bitrate,
    channels: track.channels,
    codec: track.codec,
    codec_profile: track.codec_profile,
    is_atmos_joc: track.is_atmos_joc,
    replaygain_track_gain_db: track.replaygain_track_gain_db,
    replaygain_album_gain_db: track.replaygain_album_gain_db,
    bpm: track.bpm,
    musical_key: track.musical_key,
    source_type: provider,
    source_id: sourceId,
    source_track_id: track.source_track_id,
    source_path: track.source_path,
    is_available: 1,
    availability_reason: null,
    file_created_at: null
  }
  return Object.entries(fields).map(([key, value]) => [key, value ?? null] as const)
}

export async function markMissingJellyfinTracksUnavailable(
  sourceId: number,
  seenSourceTrackIds: Set<string>,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db) return 0

  const params: Array<number | string> = [Date.now(), sourceId]
  let sql = `
    UPDATE tracks
    SET is_available = 0,
        availability_reason = 'missing_upstream',
        modified_at = ?
    WHERE source_type = 'jellyfin'
      AND source_id = ?
      AND (is_available IS NOT 0 OR availability_reason IS NOT 'missing_upstream')
  `

  if (seenSourceTrackIds.size > 0) {
    // One JSON parameter. A placeholder per track hits SQLite's 32,766 variable limit.
    sql += ' AND (source_track_id IS NULL OR source_track_id NOT IN (SELECT value FROM json_each(?)))'
    params.push(JSON.stringify(Array.from(seenSourceTrackIds)))
  }

  const result = db.run(sql, params)
  const count = result.changes
  if (options.persist !== false && count > 0) {
    await saveDatabase()
  }
  return Number.isFinite(count) ? count : 0
}

export function getJellyfinTrackCountsBySource(sourceId: number): { total: number; available: number } {
  if (!db) return { total: 0, available: 0 }
  const row = db.get<{ total?: unknown; available?: unknown }>(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_available = 1 THEN 1 ELSE 0 END) AS available
    FROM tracks
    WHERE source_type = 'jellyfin' AND source_id = ?
  `, [sourceId])
  const total = Number(row?.total ?? 0)
  const available = Number(row?.available ?? 0)
  return {
    total: Number.isFinite(total) ? total : 0,
    available: Number.isFinite(available) ? available : 0
  }
}

export async function cleanupOrphanedRemoteTracks(options: { persist?: boolean } = {}): Promise<number> {
  if (!db) return 0

  const rows = db.all<{ path?: unknown }>(`
    SELECT path
    FROM tracks
    WHERE (
      source_type = 'subsonic'
      AND (source_id IS NULL OR source_id NOT IN (SELECT id FROM subsonic_sources))
      AND COALESCE(availability_reason, '') <> 'source_deleted'
    ) OR (
      source_type = 'jellyfin'
      AND (source_id IS NULL OR source_id NOT IN (SELECT id FROM jellyfin_sources))
      AND COALESCE(availability_reason, '') <> 'source_deleted'
    ) OR (
      source_type = 'plex'
      AND (source_id IS NULL OR source_id NOT IN (SELECT id FROM plex_sources))
      AND COALESCE(availability_reason, '') <> 'source_deleted'
    )
  `)
  const orphanPaths = Array.from(new Set(
    rows
      .map((row) => (typeof row.path === 'string' ? row.path.trim() : ''))
      .filter((path): path is string => path.length > 0)
  ))
  if (orphanPaths.length === 0) return 0

  deleteTrackRelatedRows(orphanPaths)

  let deletedCount = 0
  for (let offset = 0; offset < orphanPaths.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = orphanPaths.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    const chunkDeleted = db.run(`DELETE FROM tracks WHERE path IN (${placeholders})`, chunk).changes
    if (Number.isFinite(chunkDeleted) && chunkDeleted > 0) {
      deletedCount += chunkDeleted
    }
  }

  if (options.persist !== false && deletedCount > 0) {
    await saveDatabase()
  }

  return deletedCount
}

function normalizeLyricsCacheStatus(value: unknown): LyricsCacheStatus | null {
  if (value === 'hit' || value === 'not_found') return value
  return null
}

function normalizeLyricsCacheSource(value: unknown): LyricsCacheSource | null {
  if (value === 'embedded' || value === 'server' || value === 'lrclib' || value === 'xlrcdb') return value
  return null
}

function normalizeLyricsCacheProvider(value: unknown): LyricsProvider | null {
  if (value === 'lrclib') return 'lrclib'
  if (value === 'xlrcdb') return 'xlrcdb'
  return null
}

function parseLyricsLinesJson(value: string | null): LyricsLine[] {
  if (value == null) return []
  const normalized = value.trim()
  if (!normalized) return []

  try {
    return sanitizeLyricsLines(JSON.parse(normalized))
  } catch {
    return []
  }
}

function normalizeLyricsFormat(value: unknown): LyricsFormat | null {
  if (value === 'plain' || value === 'lrc' || value === 'xlrc') return value
  return null
}

function hasRichLyricsLine(line: LyricsLine): boolean {
  return (
    (line.words?.length ?? 0) > 0
    || (line.furigana?.length ?? 0) > 0
    || (line.translations?.length ?? 0) > 0
    || Boolean(line.voice)
  )
}

function inferLyricsFormat(entry: {
  source?: LyricsCacheSource
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
}): LyricsFormat {
  const hasSyncedLyrics = entry.syncedLyrics !== null || entry.syncedLines.length > 0
  if (entry.source === 'xlrcdb') return hasSyncedLyrics ? 'xlrc' : 'plain'
  if (entry.source === 'lrclib' || entry.source === 'embedded') {
    return hasSyncedLyrics ? 'lrc' : 'plain'
  }
  if (entry.syncedLines.some(hasRichLyricsLine)) return 'xlrc'
  if (hasSyncedLyrics) return 'lrc'
  return 'plain'
}

function normalizeLyricsTrackPath(trackPath: string): string {
  return trackPath.trim()
}

function hasManualLyricsOverride(entry: {
  plainLyrics: string | null
  syncedLyrics: string | null
  syncedLines: LyricsLine[]
}): boolean {
  return (
    entry.plainLyrics !== null
    || entry.syncedLyrics !== null
    || entry.syncedLines.length > 0
  )
}

export function getLyricsCache(trackPath: string, metadataSignature: string): LyricsCacheEntry | null {
  if (!db) return null

  const row = db.get<Record<string, unknown>>(`
    SELECT
      track_path,
      metadata_signature,
      status,
      source,
      provider,
      plain_lyrics,
      synced_lyrics,
      synced_lines_json,
      updated_at
    FROM lyrics_cache
    WHERE track_path = ? AND metadata_signature = ?
    LIMIT 1
  `, [trackPath, metadataSignature])
  if (!row) return null

  const normalizedPath = toText(row.track_path)
  const normalizedSignature = toText(row.metadata_signature)
  const normalizedStatus = normalizeLyricsCacheStatus(row.status)
  const normalizedSource = normalizeLyricsCacheSource(row.source)
  if (!normalizedPath || !normalizedSignature || !normalizedStatus || !normalizedSource) {
    return null
  }

  const plainLyrics = toText(row.plain_lyrics)
  const syncedLyrics = toText(row.synced_lyrics)
  const syncedLines = parseLyricsLinesJson(typeof row.synced_lines_json === 'string' ? row.synced_lines_json : null)

  return {
    trackPath: normalizedPath,
    metadataSignature: normalizedSignature,
    status: normalizedStatus,
    source: normalizedSource,
    provider: normalizeLyricsCacheProvider(row.provider),
    format: inferLyricsFormat({ source: normalizedSource, syncedLyrics, syncedLines }),
    plainLyrics,
    syncedLyrics,
    syncedLines,
    updatedAt: toNumber(row.updated_at) ?? Date.now()
  }
}

export async function upsertLyricsCache(entry: LyricsCacheUpsertInput): Promise<void> {
  if (!db) return

  db.run(
    `INSERT INTO lyrics_cache (
      track_path,
      metadata_signature,
      status,
      source,
      provider,
      plain_lyrics,
      synced_lyrics,
      synced_lines_json,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(track_path) DO UPDATE SET
      metadata_signature = excluded.metadata_signature,
      status = excluded.status,
      source = excluded.source,
      provider = excluded.provider,
      plain_lyrics = excluded.plain_lyrics,
      synced_lyrics = excluded.synced_lyrics,
      synced_lines_json = excluded.synced_lines_json,
      updated_at = excluded.updated_at`,
    [
      entry.trackPath,
      entry.metadataSignature,
      entry.status,
      entry.source,
      entry.provider,
      entry.plainLyrics,
      entry.syncedLyrics,
      JSON.stringify(sanitizeLyricsLines(entry.syncedLines)),
      entry.updatedAt ?? Date.now()
    ]
  )
  await saveDatabase()
}

export async function deleteLyricsCache(trackPath: string): Promise<void> {
  if (!db) return
  db.run('DELETE FROM lyrics_cache WHERE track_path = ?', [trackPath])
  await saveDatabase()
}

export async function clearLyricsCache(): Promise<void> {
  if (!db) return
  db.run('DELETE FROM lyrics_cache')
  await saveDatabase()
}

export async function clearLyricsCacheMisses(): Promise<void> {
  if (!db) return
  db.run("DELETE FROM lyrics_cache WHERE status = 'not_found'")
  await saveDatabase()
}

export interface TrackLoudnessEntry {
  trackPath: string
  loudnessLufs: number
  peakLinear: number | null
  method: string
  fileSize: number | null
  fileMtimeMs: number | null
  analyzedAt: number
}

export interface TrackLoudnessUpsertInput {
  trackPath: string
  loudnessLufs: number
  peakLinear: number | null
  method: string
  fileSize: number | null
  fileMtimeMs: number | null
}

export function getTrackLoudness(trackPath: string): TrackLoudnessEntry | null {
  if (!db) return null

  const row = db.get<Record<string, unknown>>(`
    SELECT
      track_path,
      loudness_lufs,
      peak_linear,
      method,
      file_size,
      file_mtime_ms,
      analyzed_at
    FROM track_loudness
    WHERE track_path = ?
    LIMIT 1
  `, [trackPath])
  if (!row) return null

  const resolvedPath = toText(row.track_path)
  const loudnessLufs = toNumber(row.loudness_lufs)
  const method = toText(row.method)
  if (!resolvedPath || loudnessLufs == null || !method) return null

  return {
    trackPath: resolvedPath,
    loudnessLufs,
    peakLinear: toNumber(row.peak_linear),
    method,
    fileSize: toNumber(row.file_size),
    fileMtimeMs: toNumber(row.file_mtime_ms),
    analyzedAt: toNumber(row.analyzed_at) ?? 0
  }
}

export async function setTrackLoudness(entry: TrackLoudnessUpsertInput): Promise<void> {
  if (!db) return
  if (!entry.trackPath || !Number.isFinite(entry.loudnessLufs)) return

  db.run(
    `INSERT INTO track_loudness (
      track_path,
      loudness_lufs,
      peak_linear,
      method,
      file_size,
      file_mtime_ms,
      analyzed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(track_path) DO UPDATE SET
      loudness_lufs = excluded.loudness_lufs,
      peak_linear = excluded.peak_linear,
      method = excluded.method,
      file_size = excluded.file_size,
      file_mtime_ms = excluded.file_mtime_ms,
      analyzed_at = excluded.analyzed_at`,
    [
      entry.trackPath,
      entry.loudnessLufs,
      entry.peakLinear,
      entry.method,
      entry.fileSize,
      entry.fileMtimeMs,
      Date.now()
    ]
  )
  await saveDatabase()
}

export async function deleteTrackLoudness(trackPath: string): Promise<void> {
  if (!db) return
  db.run('DELETE FROM track_loudness WHERE track_path = ?', [trackPath])
  await saveDatabase()
}

export function getLyricsTrackOverride(trackPath: string): LyricsTrackOverrideEntry | null {
  if (!db) return null

  const normalizedTrackPath = normalizeLyricsTrackPath(trackPath)
  if (!normalizedTrackPath) return null

  const row = db.get<Record<string, unknown>>(`
    SELECT
      track_path,
      format,
      plain_lyrics,
      synced_lyrics,
      synced_lines_json,
      sync_offset_ms,
      updated_at
    FROM lyrics_track_overrides
    WHERE track_path = ?
    LIMIT 1
  `, [normalizedTrackPath])
  if (!row) return null

  const resolvedTrackPath = toText(row.track_path)
  if (!resolvedTrackPath) return null

  return {
    trackPath: resolvedTrackPath,
    format: normalizeLyricsFormat(row.format) ?? inferLyricsFormat({
      syncedLyrics: toText(row.synced_lyrics),
      syncedLines: parseLyricsLinesJson(typeof row.synced_lines_json === 'string' ? row.synced_lines_json : null)
    }),
    plainLyrics: toText(row.plain_lyrics),
    syncedLyrics: toText(row.synced_lyrics),
    syncedLines: parseLyricsLinesJson(typeof row.synced_lines_json === 'string' ? row.synced_lines_json : null),
    syncOffsetMs: toNumber(row.sync_offset_ms) ?? 0,
    updatedAt: toNumber(row.updated_at) ?? Date.now()
  }
}

export async function upsertLyricsTrackManual(
  trackPaths: string[],
  input: LyricsTrackManualInput
): Promise<number> {
  if (!db) return 0

  const normalizedTrackPaths = normalizeMetadataEditTrackPaths(trackPaths)
  if (normalizedTrackPaths.length === 0) return 0

  const syncedLines = sanitizeLyricsLines(input.syncedLines)
  const syncedLinesJson = JSON.stringify(syncedLines)
  const now = Date.now()

  let updated = 0
  for (const trackPath of normalizedTrackPaths) {
    const existing = getLyricsTrackOverride(trackPath)
    const preservedOffset = existing?.syncOffsetMs ?? 0
    db.run(
      `INSERT INTO lyrics_track_overrides (
        track_path,
        format,
        plain_lyrics,
        synced_lyrics,
        synced_lines_json,
        sync_offset_ms,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_path) DO UPDATE SET
        format = excluded.format,
        plain_lyrics = excluded.plain_lyrics,
        synced_lyrics = excluded.synced_lyrics,
        synced_lines_json = excluded.synced_lines_json,
        sync_offset_ms = excluded.sync_offset_ms,
        updated_at = excluded.updated_at`,
      [
        trackPath,
        input.format,
        input.plainLyrics,
        input.syncedLyrics,
        syncedLinesJson,
        preservedOffset,
        now
      ]
    )
    updated += 1
  }

  await saveDatabase()
  return updated
}

export async function clearLyricsTrackManual(trackPaths: string[]): Promise<number> {
  if (!db) return 0

  const normalizedTrackPaths = normalizeMetadataEditTrackPaths(trackPaths)
  if (normalizedTrackPaths.length === 0) return 0

  let cleared = 0
  const now = Date.now()
  for (const trackPath of normalizedTrackPaths) {
    const existing = getLyricsTrackOverride(trackPath)
    if (!existing || !hasManualLyricsOverride(existing)) {
      continue
    }

    if (existing.syncOffsetMs === 0) {
      db.run('DELETE FROM lyrics_track_overrides WHERE track_path = ?', [trackPath])
    } else {
      db.run(
        `UPDATE lyrics_track_overrides
         SET format = NULL,
             plain_lyrics = NULL,
             synced_lyrics = NULL,
             synced_lines_json = ?,
             updated_at = ?
         WHERE track_path = ?`,
        ['[]', now, trackPath]
      )
    }
    cleared += 1
  }

  if (cleared > 0) {
    await saveDatabase()
  }
  return cleared
}

export async function setLyricsTrackSyncOffset(trackPaths: string[], offsetMs: number): Promise<number> {
  if (!db) return 0

  const normalizedTrackPaths = normalizeMetadataEditTrackPaths(trackPaths)
  if (normalizedTrackPaths.length === 0) return 0

  const resolvedOffset = Number.isFinite(offsetMs) ? Math.trunc(offsetMs) : 0
  const now = Date.now()
  let updated = 0

  for (const trackPath of normalizedTrackPaths) {
    const existing = getLyricsTrackOverride(trackPath)
    if (!existing) {
      if (resolvedOffset === 0) continue
      db.run(
        `INSERT INTO lyrics_track_overrides (
          track_path,
          plain_lyrics,
          synced_lyrics,
          synced_lines_json,
          sync_offset_ms,
          updated_at
        ) VALUES (?, NULL, NULL, ?, ?, ?)`,
        [trackPath, '[]', resolvedOffset, now]
      )
      updated += 1
      continue
    }

    if (existing.syncOffsetMs === resolvedOffset) continue

    if (resolvedOffset === 0 && !hasManualLyricsOverride(existing)) {
      db.run('DELETE FROM lyrics_track_overrides WHERE track_path = ?', [trackPath])
    } else {
      db.run(
        `UPDATE lyrics_track_overrides
         SET sync_offset_ms = ?,
             updated_at = ?
         WHERE track_path = ?`,
        [resolvedOffset, now, trackPath]
      )
    }

    updated += 1
  }

  if (updated > 0) {
    await saveDatabase()
  }
  return updated
}

const ALL_TRACKS_ORDER_BY_CLAUSE = `
  ORDER BY
    COALESCE(o.title, t.title) COLLATE NOCASE,
    COALESCE(o.album, t.album) COLLATE NOCASE,
    COALESCE(o.disc_number, t.disc_number, 0),
    COALESCE(o.track_number, t.track_number, 0),
    t.path COLLATE NOCASE
`

function normalizeLibraryTrackPageRequest(
  request?: LibraryTrackPageRequest | null
): { offset: number; limit: number } {
  const rawOffset = Number(request?.offset)
  const rawLimit = Number(request?.limit)
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0
  const requestedLimit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.trunc(rawLimit)
    : DEFAULT_LIBRARY_TRACK_PAGE_LIMIT
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIBRARY_TRACK_PAGE_LIMIT)
  return { offset, limit }
}

// Get all tracks
export function getAllTracks(): DbTrack[] {
  return measureLibraryQuery('getTracks', () => {
    const tracks = readEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
      ${ALL_TRACKS_ORDER_BY_CLAUSE}
    `)
    const snapshot = getLibraryTrackSnapshot()
    if (snapshot) {
      return attachAlbumIdentityKeysWithMap(
        tracks,
        snapshot.identityKeysByPath,
        undefined,
        snapshot.artistNamesByPath,
        snapshot.albumArtistNamesByPath
      )
    }
    return attachAlbumIdentityKeys(tracks, tracks)
  })
}

export function getTrackPage(request?: LibraryTrackPageRequest | null): LibraryTrackPage {
  return measureLibraryQuery('getTrackPage', () => {
    const { offset, limit } = normalizeLibraryTrackPageRequest(request)
    const snapshot = getLibraryTrackSnapshot()
    const total = snapshot ? snapshot.sortedPaths.length : 0
    if (!snapshot || total === 0 || offset >= total) {
      return {
        tracks: [],
        offset,
        limit,
        total,
        nextOffset: offset,
        hasMore: false
      }
    }

    const pagePaths = snapshot.sortedPaths.slice(offset, offset + limit)
    const rows = readEffectiveTrackRowsByPaths(pagePaths)
    const tracks = attachAlbumIdentityKeysWithMap(
      rows,
      snapshot.identityKeysByPath,
      undefined,
      snapshot.artistNamesByPath,
      snapshot.albumArtistNamesByPath
    )
    const nextOffset = offset + pagePaths.length

    return {
      tracks,
      offset,
      limit,
      total,
      nextOffset,
      hasMore: nextOffset < total
    }
  })
}

export function getTracksByPaths(trackPaths: readonly string[] | null | undefined): DbTrack[] {
  return measureLibraryQuery('getTracksByPaths', () => {
    if (!db || !Array.isArray(trackPaths) || trackPaths.length === 0) return []

    const requestedPaths = trackPaths.filter((trackPath): trackPath is string => (
      typeof trackPath === 'string' && trackPath.length > 0
    ))
    if (requestedPaths.length === 0) return []

    const rows = readEffectiveTrackRowsByPaths(requestedPaths)
    const tracksByPath = new Map(attachAlbumIdentityKeys(rows, undefined, undefined, true).map((track) => [track.path, track]))
    const tracks: DbTrack[] = []
    for (const trackPath of requestedPaths) {
      const track = tracksByPath.get(trackPath)
      if (track) tracks.push(track)
    }
    return tracks
  })
}

export function getIntegrityScanTrackTargets(scope: IntegrityScanScope): IntegrityScanTrackTarget[] {
  if (!db) return []
  const tracks = readEffectiveTrackRows(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
    WHERE t.source_type = 'local'
    ORDER BY t.path COLLATE NOCASE
  `)

  return filterIntegrityTargetsByScope(
    tracks.map((track) => ({
      path: track.path,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      format: track.format,
      sampleRate: track.sample_rate,
      bitDepth: track.bit_depth,
      bitrate: track.bitrate,
      channels: track.channels
    })),
    scope
  )
}

// Get tracks by artist
export function getTracksByArtist(artist: string, mode: ArtistBrowseMode = 'canonical'): DbTrack[] {
  return measureLibraryQuery('getTracksByArtist', () => {
    if (!db) return []
    const targetArtistKey = normalizeKey(artist)
    if (!targetArtistKey) return []
    const resolvedMode: ArtistBrowseMode = mode === 'strict' ? 'strict' : 'canonical'
    getLibraryTrackSnapshot()

    const matched: DbTrackRow[] = []
    for (const track of iterateEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
    `)) {
      if (trackMatchesBrowseArtist(track, targetArtistKey, resolvedMode)) {
        matched.push(track)
      }
    }

    return attachAlbumIdentityKeys(matched.sort(compareTracksByAlbumDiscTrackTitle))
  })
}

// Get tracks by album
export function getTracksByAlbum(album: string, artist?: string, identityKey?: string): DbTrack[] {
  return measureLibraryQuery('getTracksByAlbum', () => {
    if (!db) return []
    const albumKey = normalizeKey(normalizeAlbumName(album))
    const tracks = readEffectiveTrackRowsByAlbumKey(albumKey)
    if (tracks.length === 0) return []
    const groups = buildAlbumGroups(tracks)

    const normalizedIdentityKey = normalizeDisplay(identityKey ?? '')
    if (normalizedIdentityKey) {
      const directGroup = groups.get(normalizedIdentityKey)
      if (directGroup && directGroup.albumKey === albumKey) {
        return attachAlbumIdentityKeys([...directGroup.tracks].sort(compareTracksByDiscTrackTitle), tracks)
      }
    }

    if (!artist || !normalizeDisplay(artist)) {
      const matched = tracks.filter((track) => normalizeKey(normalizeAlbumName(track.album)) === albumKey)
      return attachAlbumIdentityKeys(matched.sort(compareTracksByDiscTrackTitle), tracks)
    }

    const artistKey = normalizeKey(artist)
    if (!artistKey) {
      const matched = tracks.filter((track) => normalizeKey(normalizeAlbumName(track.album)) === albumKey)
      return attachAlbumIdentityKeys(matched.sort(compareTracksByDiscTrackTitle), tracks)
    }

    const albumGroups = Array.from(groups.values()).filter((group) => group.albumKey === albumKey)
    for (const group of albumGroups) {
      if (group.artistKey === artistKey) {
        return attachAlbumIdentityKeys([...group.tracks].sort(compareTracksByDiscTrackTitle), tracks)
      }
    }

    const aliasMatches = albumGroups.filter((group) => group.aliasArtistKeys.has(artistKey))
    if (aliasMatches.length === 1) {
      return attachAlbumIdentityKeys([...aliasMatches[0].tracks].sort(compareTracksByDiscTrackTitle), tracks)
    }

    // Defensive fallback if canonical grouping misses a case.
    const fallback = tracks.filter((track) => {
      if (normalizeKey(normalizeAlbumName(track.album)) !== albumKey) return false
      if (normalizeKey(track.album_artist ?? '') === artistKey) return true
      if (normalizeKey(track.artist) === artistKey) return true
      if (getResolvedTrackArtistNames(track).some((name) => normalizeKey(name) === artistKey)) return true
      if (getResolvedAlbumArtistNames(track).some((name) => normalizeKey(name) === artistKey)) return true
      return false
    })
    return attachAlbumIdentityKeys(fallback.sort(compareTracksByDiscTrackTitle), tracks)
  })
}

export function getTracksByGenre(genre: string): DbTrack[] {
  return measureLibraryQuery('getTracksByGenre', () => {
    if (!db) return []
    const targetGenreKey = normalizeKey(normalizeGenreName(genre))
    if (!targetGenreKey) return []

    const matched: DbTrackRow[] = []
    for (const track of iterateEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
    `)) {
      if (getGenreNamesForTrack(track).some((name) => normalizeKey(name) === targetGenreKey)) {
        matched.push(track)
      }
    }

    return attachAlbumIdentityKeys(
      matched.sort(compareTracksByAlbumDiscTrackTitle)
    )
  })
}

export function getTracksByYear(year: number | null): DbTrack[] {
  return measureLibraryQuery('getTracksByYear', () => {
    if (!db) return []
    if (year !== null && !Number.isInteger(year)) return []

    const tracks = Array.from(iterateEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
    `))
    const groups = buildAlbumGroups(tracks)
    const matched: DbTrackRow[] = []

    for (const group of groups.values()) {
      if (group.year !== year) continue
      if (!isAlbumGroupEligible(group, { includeSingles: true })) continue
      matched.push(...group.tracks)
    }

    return attachAlbumIdentityKeys(
      matched.sort(compareTracksByAlbumDiscTrackTitle),
      tracks
    )
  })
}

export function getGenres(): GenreRecord[] {
  return measureLibraryQuery('getGenres', () => {
    if (!db) return []

    interface GenreAggregate {
      genre: string
      track_count: number
      album_identity_keys: Set<string>
      artwork_hash: string | null
      newestArtworkYear: number
      newestArtworkAddedAt: number
      newestArtworkModifiedAt: number
    }

    const albumIdentityKeysByPath = getLibraryTrackSnapshot()?.identityKeysByPath ?? new Map<string, string>()
    const genreCounts = new Map<string, GenreAggregate>()

    for (const track of iterateEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
    `)) {
      const genreNames = getGenreNamesForTrack(track)
      if (genreNames.length === 0) continue

      const albumIdentityKey = albumIdentityKeysByPath.get(track.path)
        ?? buildFallbackAlbumIdentityKeyFromTrack(track)
      const seenTrackGenreKeys = new Set<string>()

      for (const genreName of genreNames) {
        const key = normalizeKey(genreName)
        if (!key || seenTrackGenreKeys.has(key)) continue
        seenTrackGenreKeys.add(key)

        let aggregate = genreCounts.get(key)
        if (!aggregate) {
          aggregate = {
            genre: genreName,
            track_count: 0,
            album_identity_keys: new Set<string>(),
            artwork_hash: null,
            newestArtworkYear: -1,
            newestArtworkAddedAt: -1,
            newestArtworkModifiedAt: -1
          }
          genreCounts.set(key, aggregate)
        }

        aggregate.track_count += 1
        aggregate.album_identity_keys.add(albumIdentityKey)

        if (!track.artwork_hash) continue
        const candidateYear = track.year ?? -1
        const shouldReplaceArtwork = (
          aggregate.artwork_hash == null
          || candidateYear > aggregate.newestArtworkYear
          || (
            candidateYear === aggregate.newestArtworkYear
            && (
              track.added_at > aggregate.newestArtworkAddedAt
              || (
                track.added_at === aggregate.newestArtworkAddedAt
                && track.modified_at > aggregate.newestArtworkModifiedAt
              )
            )
          )
        )

        if (!shouldReplaceArtwork) continue
        aggregate.artwork_hash = track.artwork_hash
        aggregate.newestArtworkYear = candidateYear
        aggregate.newestArtworkAddedAt = track.added_at
        aggregate.newestArtworkModifiedAt = track.modified_at
      }
    }

    return Array.from(genreCounts.values())
      .map(({ genre, track_count, album_identity_keys, artwork_hash }) => ({
        genre,
        track_count,
        album_count: album_identity_keys.size,
        artwork_hash
      }))
      .sort((a, b) => compareBaseLocaleText(a.genre, b.genre))
  })
}

interface ArtistImageRow {
  browse_mode: ArtistBrowseMode
  artist_key: string
  artist_name: string
  manual_image_hash: string | null
  detected_image_hash: string | null
  detected_source_path: string | null
  detected_source_mtime: number | null
  updated_at: number
}

function normalizeArtistBrowseMode(mode?: ArtistBrowseMode): ArtistBrowseMode {
  return mode === 'strict' ? 'strict' : 'canonical'
}

function normalizeArtistImageInput(artist: string, mode?: ArtistBrowseMode): {
  mode: ArtistBrowseMode
  artistName: string
  artistKey: string
} {
  const artistName = normalizeDisplay(artist) || UNKNOWN_ARTIST_NAME
  const artistKey = getArtistImageKey(artistName)
  if (!artistKey) {
    throw new Error('Artist name is required.')
  }

  return {
    mode: normalizeArtistBrowseMode(mode),
    artistName,
    artistKey
  }
}

function readArtistImageRowsForMode(mode: ArtistBrowseMode): Map<string, ArtistImageRow> {
  const rows = new Map<string, ArtistImageRow>()
  if (!db) return rows

  for (const row of db.iterate<Record<string, unknown>>(`
    SELECT
      browse_mode,
      artist_key,
      artist_name,
      manual_image_hash,
      detected_image_hash,
      detected_source_path,
      detected_source_mtime,
      updated_at
    FROM artist_images
    WHERE browse_mode = ?
  `, [mode])) {
    const artistKey = typeof row.artist_key === 'string' ? row.artist_key : ''
    if (!artistKey) continue

    const detectedSourceMtime = typeof row.detected_source_mtime === 'number'
      ? row.detected_source_mtime
      : (row.detected_source_mtime == null ? null : Number(row.detected_source_mtime))
    const normalizedDetectedSourceMtime = typeof detectedSourceMtime === 'number' && Number.isFinite(detectedSourceMtime)
      ? detectedSourceMtime
      : null

    rows.set(artistKey, {
      browse_mode: mode,
      artist_key: artistKey,
      artist_name: typeof row.artist_name === 'string' ? row.artist_name : UNKNOWN_ARTIST_NAME,
      manual_image_hash: typeof row.manual_image_hash === 'string' ? row.manual_image_hash : null,
      detected_image_hash: typeof row.detected_image_hash === 'string' ? row.detected_image_hash : null,
      detected_source_path: typeof row.detected_source_path === 'string' ? row.detected_source_path : null,
      detected_source_mtime: normalizedDetectedSourceMtime,
      updated_at: typeof row.updated_at === 'number' ? row.updated_at : Date.now()
    })
  }

  return rows
}

function normalizeCachedImageExtension(imagePath: string): string {
  const rawExtension = extname(imagePath).toLowerCase()
  if (rawExtension === '.png') return '.png'
  if (rawExtension === '.webp') return '.webp'
  if (rawExtension === '.gif') return '.gif'
  if (rawExtension === '.bmp') return '.bmp'
  if (rawExtension === '.jpg' || rawExtension === '.jpeg') return '.jpg'
  return '.jpg'
}

async function cacheArtistImageFile(imagePath: string): Promise<string> {
  const normalizedPath = imagePath.trim()
  if (!normalizedPath) {
    throw new Error('Artist image path is required.')
  }

  const imageData = await readFile(normalizedPath)
  if (imageData.length === 0) {
    throw new Error('Artist image file is empty.')
  }

  await mkdir(artistImageDir, { recursive: true })
  const extension = normalizeCachedImageExtension(normalizedPath)
  const contentHash = createHash('sha256').update(imageData).digest('hex')
  const fileName = `${contentHash}${extension}`
  const targetPath = join(artistImageDir, fileName)

  try {
    await writeFile(targetPath, imageData, { flag: 'wx' })
  } catch (error) {
    if (getErrorCode(error) !== 'EEXIST') {
      throw error
    }
  }

  return `${ARTIST_IMAGE_HASH_PREFIX}${fileName}`
}

export async function setArtistImageFromFile(
  artist: string,
  mode: ArtistBrowseMode,
  imagePath: string
): Promise<void> {
  if (!db) throw new Error('Database not initialized')

  const input = normalizeArtistImageInput(artist, mode)
  const imageHash = await cacheArtistImageFile(imagePath)
  const now = Date.now()

  db.run(
    `INSERT INTO artist_images (
      browse_mode,
      artist_key,
      artist_name,
      manual_image_hash,
      detected_image_hash,
      detected_source_path,
      detected_source_mtime,
      updated_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?)
    ON CONFLICT(browse_mode, artist_key) DO UPDATE SET
      artist_name = excluded.artist_name,
      manual_image_hash = excluded.manual_image_hash,
      updated_at = excluded.updated_at`,
    [
      input.mode,
      input.artistKey,
      input.artistName,
      imageHash,
      now
    ]
  )

  await saveDatabase()
}

export async function clearArtistImage(
  artist: string,
  mode: ArtistBrowseMode
): Promise<void> {
  if (!db) return

  const input = normalizeArtistImageInput(artist, mode)
  db.run(
    `UPDATE artist_images
     SET artist_name = ?,
         manual_image_hash = NULL,
         updated_at = ?
     WHERE browse_mode = ? AND artist_key = ?`,
    [
      input.artistName,
      Date.now(),
      input.mode,
      input.artistKey
    ]
  )

  await saveDatabase()
}

function collectArtistImageSearchDirectories(trackPath: string): string[] {
  const directories: string[] = []
  const trackDirectory = dirname(trackPath)
  const parentDirectory = dirname(trackDirectory)

  for (const directory of [parentDirectory, trackDirectory]) {
    if (!directory || directories.includes(directory)) continue
    directories.push(directory)
  }

  return directories
}

async function readArtistImageCandidatesInDirectory(directoryPath: string): Promise<ArtistImageCandidate[]> {
  try {
    const entries = await readdir(directoryPath, { withFileTypes: true })
    const candidates: ArtistImageCandidate[] = []

    for (const entry of entries) {
      if (!entry.isFile()) continue

      const extension = extname(entry.name).toLowerCase()
      if (!isSupportedArtistImageExtension(extension)) continue

      const filePath = join(directoryPath, entry.name)
      let fileStat: Awaited<ReturnType<typeof stat>>
      try {
        fileStat = await stat(filePath)
      } catch {
        continue
      }
      if (!fileStat.isFile()) continue

      const sourceMtime = Math.round(fileStat.mtimeMs)
      candidates.push({
        path: filePath,
        baseName: basename(entry.name, extension),
        extension,
        mtimeMs: sourceMtime
      })
    }

    return candidates
  } catch {
    return []
  }
}

async function refreshDetectedArtistImagesForMode(
  mode: ArtistBrowseMode,
  localTracks: DbTrackRow[],
  directoryCandidateCache: Map<string, Promise<ArtistImageCandidate[]>>
): Promise<void> {
  if (!db) return

  const browseArtistResolver = mode === 'strict' ? resolveStrictBrowseArtist : resolveCanonicalBrowseArtist
  const artists = new Map<string, { artistName: string; directories: Set<string> }>()

  for (const track of localTracks) {
    const artistName = browseArtistResolver(track)
    const artistKey = getArtistImageKey(artistName)
    if (!artistKey) continue

    let entry = artists.get(artistKey)
    if (!entry) {
      entry = { artistName, directories: new Set() }
      artists.set(artistKey, entry)
    }

    for (const directory of collectArtistImageSearchDirectories(track.path)) {
      entry.directories.add(directory)
    }
  }

  const existingRows = readArtistImageRowsForMode(mode)
  const now = Date.now()

  for (const [artistKey, entry] of artists.entries()) {
    const candidates: ArtistImageCandidate[] = []
    for (const directory of entry.directories) {
      let pendingCandidates = directoryCandidateCache.get(directory)
      if (!pendingCandidates) {
        pendingCandidates = readArtistImageCandidatesInDirectory(directory)
        directoryCandidateCache.set(directory, pendingCandidates)
      }
      candidates.push(...await pendingCandidates)
    }

    const bestCandidate = pickBestArtistImageCandidate(candidates, entry.artistName)
    const existing = existingRows.get(artistKey)
    let detectedImageHash: string | null = null
    let detectedSourcePath: string | null = null
    let detectedSourceMtime: number | null = null

    if (bestCandidate) {
      detectedSourcePath = bestCandidate.path
      detectedSourceMtime = Math.round(bestCandidate.mtimeMs)
      try {
        detectedImageHash = (
          existing?.detected_image_hash &&
          existing.detected_source_path === detectedSourcePath &&
          existing.detected_source_mtime === detectedSourceMtime
        )
          ? existing.detected_image_hash
          : await cacheArtistImageFile(bestCandidate.path)
      } catch (error) {
        console.warn('Failed to cache detected artist image:', bestCandidate.path, error)
        detectedImageHash = null
        detectedSourcePath = null
        detectedSourceMtime = null
      }
    }

    db.run(
      `INSERT INTO artist_images (
        browse_mode,
        artist_key,
        artist_name,
        manual_image_hash,
        detected_image_hash,
        detected_source_path,
        detected_source_mtime,
        updated_at
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(browse_mode, artist_key) DO UPDATE SET
        artist_name = excluded.artist_name,
        detected_image_hash = excluded.detected_image_hash,
        detected_source_path = excluded.detected_source_path,
        detected_source_mtime = excluded.detected_source_mtime,
        updated_at = excluded.updated_at`,
      [
        mode,
        artistKey,
        entry.artistName,
        detectedImageHash,
        detectedSourcePath,
        detectedSourceMtime,
        now
      ]
    )
  }

  for (const [artistKey, row] of existingRows.entries()) {
    if (artists.has(artistKey)) continue
    if (!row.detected_image_hash && !row.detected_source_path && row.detected_source_mtime == null) continue

    db.run(
      `UPDATE artist_images
       SET detected_image_hash = NULL,
           detected_source_path = NULL,
           detected_source_mtime = NULL,
           updated_at = ?
       WHERE browse_mode = ? AND artist_key = ?`,
      [now, mode, artistKey]
    )
  }
}

export async function refreshDetectedArtistImages(): Promise<LibraryArtistImageRefreshDiagnostics> {
  if (!db) return { totalMs: 0, localTrackCount: 0, canonicalMs: 0, strictMs: 0 }

  const totalStartedAt = libraryDiagnosticNow()
  const localTracks = readAllTrackRowsUnordered().filter((track) => track.source_type === 'local')
  // Canonical and strict artist modes search the same physical directories.
  // Share one filesystem result cache so every directory and image is read and
  // statted once per refresh rather than once per browse mode.
  const directoryCandidateCache = new Map<string, Promise<ArtistImageCandidate[]>>()
  const canonicalStartedAt = libraryDiagnosticNow()
  await refreshDetectedArtistImagesForMode('canonical', localTracks, directoryCandidateCache)
  const canonicalMs = libraryDiagnosticNow() - canonicalStartedAt
  const strictStartedAt = libraryDiagnosticNow()
  await refreshDetectedArtistImagesForMode('strict', localTracks, directoryCandidateCache)
  const strictMs = libraryDiagnosticNow() - strictStartedAt
  return {
    totalMs: roundDiagnosticMs(libraryDiagnosticNow() - totalStartedAt),
    localTrackCount: localTracks.length,
    canonicalMs: roundDiagnosticMs(canonicalMs),
    strictMs: roundDiagnosticMs(strictMs)
  }
}

// Get unique artists
export function getArtists(mode: ArtistBrowseMode = 'canonical'): ArtistRecord[] {
  return measureLibraryQuery('getArtists', () => {
    if (!db) return []
    const resolvedMode = normalizeArtistBrowseMode(mode)
    const dataVersion = db.get<{ data_version: number }>('PRAGMA data_version')!.data_version
    const remembered = artistListCache.get(resolvedMode)
    if (remembered && remembered.generation === libraryWriteGeneration && remembered.dataVersion === dataVersion) {
      // Copies, so a caller can't change what the next one gets.
      return remembered.artists.map((artist) => ({ ...artist }))
    }
    const artistImageRows = readArtistImageRowsForMode(resolvedMode)
    const albumIdentityKeysByPath = getLibraryTrackSnapshot()?.identityKeysByPath ?? new Map<string, string>()
    const eligibleAlbumIdentityKeys = collectEligibleAlbumIdentityKeys()

    interface ArtistAggregate {
      artist: string
      track_count: number
      primary_track_count: number
      album_identity_keys: Set<string>
      artwork_hash: string | null
      newestArtworkYear: number
      newestArtworkAddedAt: number
      newestArtworkModifiedAt: number
    }

    const artistCounts = new Map<string, ArtistAggregate>()

    const addTrackToArtist = (
      track: DbTrackRow,
      browseArtist: string,
      isPrimaryArtist: boolean,
      albumIdentityKey: string | null
    ) => {
      const key = normalizeKey(browseArtist)
      if (!key) return

      const existing = artistCounts.get(key)
      if (existing) {
        existing.track_count += 1
        if (isPrimaryArtist) {
          existing.primary_track_count += 1
        }
        if (albumIdentityKey) {
          existing.album_identity_keys.add(albumIdentityKey)
        }
      } else {
        artistCounts.set(key, {
          artist: browseArtist,
          track_count: 1,
          primary_track_count: isPrimaryArtist ? 1 : 0,
          album_identity_keys: new Set<string>(albumIdentityKey ? [albumIdentityKey] : []),
          artwork_hash: null,
          newestArtworkYear: -1,
          newestArtworkAddedAt: -1,
          newestArtworkModifiedAt: -1,
        })
      }

      if (!track.artwork_hash) return
      const aggregate = artistCounts.get(key)
      if (!aggregate) return

      const candidateYear = track.year ?? -1
      const shouldReplaceArtwork = (
        aggregate.artwork_hash == null
        || candidateYear > aggregate.newestArtworkYear
        || (
          candidateYear === aggregate.newestArtworkYear
          && (
            track.added_at > aggregate.newestArtworkAddedAt
            || (
              track.added_at === aggregate.newestArtworkAddedAt
              && track.modified_at > aggregate.newestArtworkModifiedAt
            )
          )
        )
      )

      if (!shouldReplaceArtwork) return
      aggregate.artwork_hash = track.artwork_hash
      aggregate.newestArtworkYear = candidateYear
      aggregate.newestArtworkAddedAt = track.added_at
      aggregate.newestArtworkModifiedAt = track.modified_at
    }

    for (const track of iterateEffectiveTrackRows(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
    `)) {
      const trackAlbumIdentityKey = albumIdentityKeysByPath.get(track.path)
        ?? buildFallbackAlbumIdentityKeyFromTrack(track)
      const countedAlbumIdentityKey = eligibleAlbumIdentityKeys.has(trackAlbumIdentityKey)
        ? trackAlbumIdentityKey
        : null
      const primaryBrowseArtist = resolvedMode === 'strict'
        ? resolveStrictBrowseArtist(track)
        : resolveCanonicalBrowseArtist(track)
      const primaryArtistKey = normalizeKey(primaryBrowseArtist)
      const browseArtists = resolvedMode === 'strict'
        ? [primaryBrowseArtist]
        : getCanonicalArtistIndexNames(track)

      const seenTrackArtistKeys = new Set<string>()
      for (const browseArtist of browseArtists) {
        const key = normalizeKey(browseArtist)
        if (!key || seenTrackArtistKeys.has(key)) continue
        seenTrackArtistKeys.add(key)
        addTrackToArtist(track, browseArtist, key === primaryArtistKey, countedAlbumIdentityKey)
      }
    }

    const artists: ArtistRecord[] = Array.from(artistCounts.values())
      .map(({ artist, track_count, primary_track_count, album_identity_keys, artwork_hash }) => {
        const artistImageRow = artistImageRows.get(getArtistImageKey(artist))
        const resolvedArtwork = resolveArtistArtwork(
          artistImageRow?.manual_image_hash,
          artistImageRow?.detected_image_hash,
          artwork_hash
        )
        return {
          artist,
          track_count,
          primary_track_count,
          album_count: album_identity_keys.size,
          artwork_hash: resolvedArtwork.artwork_hash,
          artwork_source: resolvedArtwork.artwork_source
        }
      })
      .sort((a, b) => compareBaseLocaleText(a.artist, b.artist))
    // Reading the snapshot above can rebuild it, which moves the generation. Key on the
    // one the list was finished under.
    artistListCache.set(resolvedMode, { generation: libraryWriteGeneration, dataVersion, artists })
    return artists.map((artist) => ({ ...artist }))
  })
}

// Get unique albums
export function listAlbumIdentityKeys(): string[] {
  const identityKeys = new Set(getLibraryTrackSnapshot(true)?.identityKeysByPath.values() ?? [])
  return Array.from(identityKeys).sort((a, b) => a.localeCompare(b))
}

export function getAlbums(options: AlbumListOptions = {}): Album[] {
  return measureLibraryQuery('getAlbums', () => {
    if (!db) return []

    const latestSyncSummary = getLatestLibrarySyncSummary()
    const groups = collectAlbumSummaryGroups(latestSyncSummary)

    const albumEligibilityOptions: AlbumEligibilityOptions = {
      includeSingles: options.includeSingles === true
    }
    const albums = Array.from(groups.values())
      .filter((group) => isAlbumGroupEligible(group, albumEligibilityOptions))
      .map((group) => {
        const album = pickMostFrequentDisplayVariant(group.albumVariants, 'Unknown Album')
        const artist = pickMostFrequentDisplayVariant(group.artistVariants, 'Unknown Artist')

        let primaryArtist: string | null
        if (group.groupingMode === 'explicit-album-artist') {
          primaryArtist = getPrimaryArtistFromAlbumArtist(artist)
        } else if (
          group.groupingMode === 'shared-artwork-compilation'
          || group.groupingMode === 'metadata-compilation'
        ) {
          primaryArtist = null
        } else {
          primaryArtist = artist
        }

        if (normalizeKey(primaryArtist ?? '') === normalizeKey(VARIOUS_ARTISTS_NAME)) {
          primaryArtist = null
        }

        return {
          identity_key: group.identityKey,
          album,
          artist,
          primary_artist: primaryArtist,
          year: group.year,
          artwork_hash: pickMostFrequentArtworkHash(group.artworkCounts, group.firstArtworkHash),
          track_count: group.trackCount,
          is_new: isAlbumNewForLatestSync(group.identityKey, latestSyncSummary, group.hasUnplayedLatestSyncTrack)
        }
      })

    return albums.sort((a, b) => {
      const albumCompare = compareBaseLocaleText(a.album, b.album)
      if (albumCompare !== 0) return albumCompare
      const artistCompare = compareBaseLocaleText(a.artist, b.artist)
      if (artistCompare !== 0) return artistCompare
      return a.identity_key.localeCompare(b.identity_key)
    })
  })
}

function buildHomeReleaseSummary(group: AlbumSummaryAccumulator): HomeReleaseSummary {
  return {
    identity_key: group.identityKey,
    album: pickMostFrequentDisplayVariant(group.albumVariants, UNKNOWN_ALBUM_NAME),
    artist: pickMostFrequentDisplayVariant(group.artistVariants, UNKNOWN_ARTIST_NAME),
    year: group.year,
    artwork_hash: pickMostFrequentArtworkHash(group.artworkCounts, group.firstArtworkHash),
    track_count: group.trackCount,
    available_track_count: group.availableTrackCount,
    play_count: group.playCount,
    favorite_track_count: group.favoriteTrackCount,
    last_played_at: group.lastPlayedAt,
    latest_added_at: group.latestAddedAt
  }
}

function getHomeReleaseSummaries(): HomeReleaseSummary[] {
  if (!db) return []
  // Local mutations invalidate explicitly; data_version also catches commits
  // from another connection without invalidating on unrelated app_meta writes.
  const dataVersion = db.get<{ data_version: number }>('PRAGMA data_version')!.data_version
  if (homeReleaseSummaryCache?.dataVersion === dataVersion) return homeReleaseSummaryCache.releases
  const releases = measureLibraryQuery('buildHomeReleaseSummaries', () => {
    const favoritePaths = new Set(db!.all<{ track_path: string }>(
      'SELECT track_path FROM favorites'
    ).map((row) => row.track_path))
    return Array.from(collectAlbumSummaryGroups(null, favoritePaths).values())
      .filter((group) => isAlbumGroupEligible(group, { includeSingles: true }))
      .map(buildHomeReleaseSummary)
      .filter((release) => release.available_track_count > 0)
  })
  homeReleaseSummaryCache = { dataVersion, releases }
  return releases
}

function resolveHomePlaylistSource(
  source: Extract<PlaybackSourceContext, { type: 'playlist' }>,
  playedAt: number
): HomePlaybackSourceSummary | null {
  if (!db) return null
  if (source.playlistId !== -1 && !isPlaylistVisible(source.playlistId)) return null
  const playlist = source.playlistId === -1 ? null : db.get<{
    name: string; kind: string; dynamic_rules_json: string | null; custom_cover_hash: string | null
  }>('SELECT name, kind, dynamic_rules_json, custom_cover_hash FROM playlists WHERE id = ?', [source.playlistId])
  if (source.playlistId !== -1 && !playlist) return null

  const dynamic = playlist?.kind === 'dynamic'
  let suffix: string
  let params: unknown[]
  if (dynamic) {
    // Invalid saved rules hide only this card, matching the playlist-list API.
    let rules: DynamicPlaylistRulesV2
    try { rules = parseDynamicPlaylistRules(playlist.dynamic_rules_json) } catch { return null }
    const filter = buildDynamicPlaylistWhereClause(rules)
    suffix = `${filter.joins} WHERE ${filter.where} ORDER BY ${buildDynamicPlaylistOrderByClause(rules)}`
    if (rules.limit !== null) suffix += ' LIMIT ?'
    params = [...filter.params, ...(rules.limit === null ? [] : [rules.limit])]
  } else if (source.playlistId === -1) {
    suffix = 'INNER JOIN favorites f ON f.track_path = t.path ORDER BY f.added_at DESC'
    params = []
  } else {
    suffix = 'INNER JOIN playlist_tracks pt ON pt.track_path = t.path WHERE pt.playlist_id = ? ORDER BY pt.position ASC, pt.id ASC'
    params = [source.playlistId]
  }

  // Count and select artwork inside SQLite. A card must not transfer/hydrate an
  // entire playlist (or rebuild the library identity snapshot) to describe it.
  const summary = db.get<{
    track_count: number; available: number | null; artwork_hash: string | null; base_artwork_hash: string | null
  }>(`WITH source_tracks AS (
    SELECT t.is_available, t.artwork_hash AS base_artwork_hash,
      CASE WHEN COALESCE(o.artwork_cleared, 0) = 1 THEN NULL
        ELSE COALESCE(o.artwork_hash, t.artwork_hash) END AS artwork_hash
    ${dynamic || source.playlistId === -1 ? VISIBLE_TRACK_FROM_CLAUSE : EFFECTIVE_TRACK_FROM_CLAUSE}
    ${suffix}
  ) SELECT COUNT(*) AS track_count, MAX(COALESCE(is_available, 1) != 0) AS available,
    (SELECT artwork_hash FROM source_tracks LIMIT 1) AS artwork_hash,
    (SELECT base_artwork_hash FROM source_tracks LIMIT 1) AS base_artwork_hash
    FROM source_tracks`, params)!
  if (!summary.available) return null
  const artworkHash = playlist?.custom_cover_hash
    ?? (!dynamic && playlist ? summary.base_artwork_hash : null)
    ?? summary.artwork_hash
  return {
    key: playbackSourceKey(source), source,
    title: playlist?.name ?? 'Favorites',
    subtitle: dynamic ? 'Dynamic playlist' : 'Playlist',
    detail: `${summary.track_count} ${summary.track_count === 1 ? 'track' : 'tracks'}`,
    artwork_hash: artworkHash,
    last_played_at: playedAt
  }
}

function upsertHomePlaybackSource(source: PlaybackSourceContext, trackId: number | null, playedAt: number): void {
  if (!db) return
  const key = source.type === 'track' ? `track:${trackId}` : playbackSourceKey(source)
  db.run(`
    INSERT INTO home_playback_sources (source_key, source_json, track_id, last_played_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      source_json = CASE WHEN excluded.last_played_at >= home_playback_sources.last_played_at
        THEN excluded.source_json ELSE home_playback_sources.source_json END,
      last_played_at = MAX(home_playback_sources.last_played_at, excluded.last_played_at)
  `, [key, JSON.stringify(source), source.type === 'track' ? trackId : null, playedAt])
}

function moveHomeTrackSource(oldPath: string, newPath: string): void {
  if (!db) return
  const oldTrack = db.get<{ id: number }>('SELECT id FROM tracks WHERE path = ?', [oldPath])
  const newTrack = db.get<{ id: number }>('SELECT id FROM tracks WHERE path = ?', [newPath])
  if (!oldTrack || !newTrack || oldTrack.id === newTrack.id) return
  const history = db.get<{ last_played_at: number }>(
    'SELECT last_played_at FROM home_playback_sources WHERE track_id = ?', [oldTrack.id]
  )
  if (!history) return
  upsertHomePlaybackSource({ type: 'track', trackPath: newPath }, newTrack.id, history.last_played_at)
  db.run('DELETE FROM home_playback_sources WHERE track_id = ?', [oldTrack.id])
}

interface HomeSourceLookups {
  artists?: ArtistRecord[]
  genres?: GenreRecord[]
  visibleTracks?: DbTrackRow[]
}

function resolveHomePlaybackSource(
  source: PlaybackSourceContext,
  playedAt: number,
  releases: readonly HomeReleaseSummary[],
  artistMode: ArtistBrowseMode,
  lookups: HomeSourceLookups
): HomePlaybackSourceSummary | null {
  let title: string
  let subtitle: string
  let detail: string
  let artworkHash: string | null = null
  let tracks: DbTrack[] = []
  let hasAvailableTrack = false
  const trackCount = (count: number) => `${count} ${count === 1 ? 'track' : 'tracks'}`
  switch (source.type) {
    case 'track': {
      const track = getTrackByPath(source.trackPath)
      if (!track || track.is_available === 0) return null
      if (!db?.get(`SELECT 1 FROM tracks WHERE path = ? AND ${VISIBLE_TRACK_PREDICATE}`, [track.path])) return null
      title = track.title
      subtitle = track.artist
      detail = 'Track'
      artworkHash = track.artwork_hash
      break
    }
    case 'album': {
      const albumSource = source
      const release = releases.find((entry) => albumSource.identityKey
        ? entry.identity_key === albumSource.identityKey
        : normalizeKey(entry.album) === normalizeKey(albumSource.album)
          && (!albumSource.albumArtist || normalizeKey(entry.artist) === normalizeKey(albumSource.albumArtist)))
      if (!release) return null
      source = { type: 'album', album: release.album, albumArtist: release.artist, identityKey: release.identity_key }
      title = release.album
      subtitle = release.artist
      detail = trackCount(release.track_count) + (release.year ? ` · ${release.year}` : '')
      artworkHash = release.artwork_hash
      break
    }
    case 'playlist': {
      return resolveHomePlaylistSource(source, playedAt)
    }
    case 'artist': {
      const artistName = source.artist
      const artist = (lookups.artists ??= getArtists(artistMode)).find((entry) => normalizeKey(entry.artist) === normalizeKey(artistName))
      if (!artist) return null
      source = { type: 'artist', artist: artist.artist }
      // A card shows how many tracks the artist has and needs to know one can play.
      // Loading each artist's tracks read the whole library once per card, so the cards
      // share one read and count with the same match getTracksByArtist uses.
      const artistKey = normalizeKey(artist.artist)
      let artistTrackCount = 0
      if (artistKey) {
        getLibraryTrackSnapshot()
        lookups.visibleTracks ??= readEffectiveTrackRows(`
          SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
          ${VISIBLE_TRACK_FROM_CLAUSE}
        `)
        for (const track of lookups.visibleTracks) {
          if (!trackMatchesBrowseArtist(track, artistKey, artistMode)) continue
          artistTrackCount += 1
          if (track.is_available !== 0) hasAvailableTrack = true
        }
      }
      title = artist.artist
      subtitle = 'Artist'
      detail = trackCount(artistTrackCount)
      artworkHash = artist.artwork_hash
      break
    }
    case 'genre': {
      const genreName = source.genre
      const genre = (lookups.genres ??= getGenres()).find((entry) => normalizeKey(entry.genre) === normalizeKey(genreName))
      if (!genre) return null
      source = { type: 'genre', genre: genre.genre }
      tracks = getTracksByGenre(genre.genre)
      title = genre.genre
      subtitle = 'Genre'
      detail = trackCount(tracks.length)
      artworkHash = genre.artwork_hash
      break
    }
    case 'year': {
      tracks = getTracksByYear(source.year === 'unknown' ? null : source.year)
      title = source.year === 'unknown' ? 'Unknown Year' : String(source.year)
      subtitle = 'Year'
      detail = trackCount(tracks.length)
      artworkHash = tracks.find((track) => track.artwork_hash)?.artwork_hash ?? null
      break
    }
  }
  if (source.type !== 'track' && source.type !== 'album'
    && !hasAvailableTrack && !tracks.some((track) => track.is_available !== 0)) return null
  return { key: playbackSourceKey(source), source, title, subtitle, detail, artwork_hash: artworkHash, last_played_at: playedAt }
}

interface HomeSourceRow {
  source_json: string
  track_id: number | null
  last_played_at: number
}

function* readRecentHomeSourceRows(): Generator<HomeSourceRow> {
  // Resolve outside a live SQLite cursor: hydration may refresh derived album
  // identities in a write transaction. Read bounded pages until Home is full.
  const pageSize = 60
  for (let offset = 0; db; offset += pageSize) {
    const rows = db.all<HomeSourceRow>(
      'SELECT source_json, track_id, last_played_at FROM home_playback_sources ORDER BY last_played_at DESC, source_key LIMIT ? OFFSET ?',
      [pageSize, offset]
    )
    yield* rows
    if (rows.length < pageSize) return
  }
}

export function getHomeDashboard(query: HomeDashboardQuery = {}): HomeDashboard {
  return measureLibraryQuery('getHomeDashboard', () => {
    const now = new Date()
    const dayKey = getLocalDayKey(now)
    if (!db) {
      return { day_key: dayKey, recent_sources: [], active_source: null, recent_releases: [], rediscover_releases: [], newly_added_releases: [] }
    }

    const releases = getHomeReleaseSummaries()

    const artistMode = query.artistBrowseMode === 'strict' ? 'strict' : 'canonical'
    const lookups: HomeSourceLookups = {}
    const recentSources: HomePlaybackSourceSummary[] = []
    const seenSourceKeys = new Set<string>()
    for (const row of readRecentHomeSourceRows()) {
      let source: PlaybackSourceContext | null
      try { source = normalizePlaybackSourceContext(JSON.parse(row.source_json)) } catch { continue }
      if (!source) continue
      if (source.type === 'track') {
        const track = row.track_id === null ? null : getTrackById(row.track_id)
        if (!track) continue
        source = { type: 'track', trackPath: track.path }
      }
      const summary = resolveHomePlaybackSource(source, row.last_played_at, releases, artistMode, lookups)
      if (!summary || seenSourceKeys.has(summary.key)) continue
      recentSources.push(summary)
      seenSourceKeys.add(summary.key)
      if (recentSources.length >= HOME_SHELF_ITEM_LIMIT) break
    }
    const activeSource = normalizePlaybackSourceContext(query.activeSource)
    const activeSummary = activeSource
      ? recentSources.find((entry) => entry.key === playbackSourceKey(activeSource))
        ?? resolveHomePlaybackSource(activeSource, 0, releases, artistMode, lookups)
      : null

    const jumpBackInReleaseLimit = Number.isFinite(query.jumpBackInReleaseLimit)
      ? Math.max(6, Math.min(HOME_SHELF_ITEM_LIMIT, Math.trunc(query.jumpBackInReleaseLimit!)))
      : HOME_SHELF_ITEM_LIMIT
    const rediscoverLimit = Number.isFinite(query.rediscoverLimit)
      ? Math.max(8, Math.min(HOME_SHELF_ITEM_LIMIT, Math.trunc(query.rediscoverLimit!)))
      : HOME_SHELF_ITEM_LIMIT
    const newlyAddedLimit = Number.isFinite(query.newlyAddedLimit)
      ? Math.max(8, Math.min(HOME_SHELF_ITEM_LIMIT, Math.trunc(query.newlyAddedLimit!)))
      : HOME_SHELF_ITEM_LIMIT

    const recentReleases = releases
      .filter((release) => release.last_played_at !== null)
      .sort((a, b) => (b.last_played_at ?? 0) - (a.last_played_at ?? 0) || a.identity_key.localeCompare(b.identity_key))
      .slice(0, HOME_SHELF_ITEM_LIMIT)
    const excluded = new Set<string>([
      ...recentReleases.slice(0, jumpBackInReleaseLimit).map((release) => release.identity_key),
      ...(Array.isArray(query.excludedReleaseIdentityKeys)
        ? query.excludedReleaseIdentityKeys.filter((key): key is string => typeof key === 'string' && key.length <= 1024)
        : [])
    ])
    const rediscoverReleases = selectHomeRediscovery(releases, {
      now: now.getTime(),
      dayKey,
      rotation: Number.isFinite(query.rotation) ? Math.max(0, Math.trunc(query.rotation!)) : 0,
      limit: rediscoverLimit,
      excludedIdentityKeys: excluded
    })
    const newlyAddedReleases = [...releases]
      .sort((a, b) => b.latest_added_at - a.latest_added_at || a.identity_key.localeCompare(b.identity_key))
      .slice(0, newlyAddedLimit)

    return {
      day_key: dayKey,
      recent_sources: recentSources,
      active_source: activeSummary,
      recent_releases: recentReleases.map((release) => ({ ...release })),
      rediscover_releases: rediscoverReleases,
      newly_added_releases: newlyAddedReleases.map((release) => ({ ...release }))
    }
  })
}

export function getAvailableLibraryTrackPaths(): string[] {
  if (!db) return []
  return db.all<{ path: string }>(`
    SELECT path
    FROM tracks
    WHERE is_available != 0 AND ${VISIBLE_TRACK_PREDICATE}
    ORDER BY path COLLATE NOCASE
  `).map((row) => row.path)
}

// Search tracks
export function searchTracks(query: string): DbTrack[] {
  return measureLibraryQuery('search', () => {
    if (!db) return []
    const pattern = `%${query}%`
    const tracks = db.all<DbTrackRow>(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
      WHERE COALESCE(o.title, t.title) LIKE ?
        OR COALESCE(o.artist, t.artist) LIKE ?
        OR (o.artist IS NULL AND t.artist_names_json LIKE ?)
        OR COALESCE(o.album, t.album) LIKE ?
        OR (o.album_artist IS NULL AND t.album_artist_names_json LIKE ?)
      ORDER BY
        COALESCE(o.title, t.title) COLLATE NOCASE,
        COALESCE(o.album, t.album) COLLATE NOCASE,
        COALESCE(o.disc_number, t.disc_number, 0),
        COALESCE(o.track_number, t.track_number, 0),
        t.path COLLATE NOCASE
      LIMIT 100
    `, [pattern, pattern, pattern, pattern, pattern])
    return attachAlbumIdentityKeys(tracks)
  })
}

function getEditableTrackSnapshot(trackPath: string): EditableTrackSnapshot | null {
  if (!db) return null

  const row = db.get<Record<string, unknown>>(`
    SELECT
      t.path AS path,
      t.title AS base_title,
      t.artist AS base_artist,
      t.album AS base_album,
      t.album_artist AS base_album_artist,
      t.genre AS base_genre,
      t.year AS base_year,
      t.track_number AS base_track_number,
      t.track_total AS base_track_total,
      t.disc_number AS base_disc_number,
      t.disc_total AS base_disc_total,
      t.artwork_hash AS base_artwork_hash,
      COALESCE(o.title, t.title) AS effective_title,
      COALESCE(o.artist, t.artist) AS effective_artist,
      COALESCE(o.album, t.album) AS effective_album,
      COALESCE(o.album_artist, t.album_artist) AS effective_album_artist,
      COALESCE(o.genre, t.genre) AS effective_genre,
      COALESCE(o.year, t.year) AS effective_year,
      COALESCE(o.track_number, t.track_number) AS effective_track_number,
      t.track_total AS effective_track_total,
      COALESCE(o.disc_number, t.disc_number) AS effective_disc_number,
      t.disc_total AS effective_disc_total,
      CASE
        WHEN COALESCE(o.artwork_cleared, 0) = 1 THEN NULL
        ELSE COALESCE(o.artwork_hash, t.artwork_hash)
      END AS effective_artwork_hash
    FROM tracks t
    LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
    WHERE t.path = ?
      AND t.source_type = 'local'
    LIMIT 1
  `, [trackPath])
  if (!row) return null

  const path = toText(row.path)
  const baseTitle = toText(row.base_title)
  const baseArtist = toText(row.base_artist)
  const baseAlbum = toText(row.base_album)
  const effectiveTitle = toText(row.effective_title)
  const effectiveArtist = toText(row.effective_artist)
  const effectiveAlbum = toText(row.effective_album)
  if (!path || !baseTitle || !baseArtist || !baseAlbum || !effectiveTitle || !effectiveArtist || !effectiveAlbum) {
    return null
  }

  return {
    path,
    base: {
      title: baseTitle,
      artist: baseArtist,
      album: baseAlbum,
      albumArtist: toText(row.base_album_artist),
      genre: toText(row.base_genre),
      year: toNumber(row.base_year),
      trackNumber: toNumber(row.base_track_number),
      trackTotal: toNumber(row.base_track_total),
      discNumber: toNumber(row.base_disc_number),
      discTotal: toNumber(row.base_disc_total),
      artworkHash: toText(row.base_artwork_hash)
    },
    effective: {
      title: effectiveTitle,
      artist: effectiveArtist,
      album: effectiveAlbum,
      albumArtist: toText(row.effective_album_artist),
      genre: toText(row.effective_genre),
      year: toNumber(row.effective_year),
      trackNumber: toNumber(row.effective_track_number),
      trackTotal: toNumber(row.effective_track_total),
      discNumber: toNumber(row.effective_disc_number),
      discTotal: toNumber(row.effective_disc_total),
      artworkHash: toText(row.effective_artwork_hash)
    }
  }
}

function normalizeMetadataArtworkPath(value: string): string {
  const normalized = value.trim()
  if (!normalized) {
    throw new Error('artworkPath cannot be empty.')
  }
  return normalized
}

function normalizeArtworkOverrideImageExtension(imagePath: string): string {
  const rawExtension = extname(imagePath).toLowerCase()
  if (rawExtension === '.png') return '.png'
  if (rawExtension === '.webp') return '.webp'
  if (rawExtension === '.gif') return '.gif'
  if (rawExtension === '.bmp') return '.bmp'
  if (rawExtension === '.jpg' || rawExtension === '.jpeg') return '.jpg'
  return '.jpg'
}

async function resolveMetadataArtworkChange(
  mode: MetadataSaveMode,
  changes: MetadataEditChanges
): Promise<ResolvedMetadataArtworkChange> {
  if (changes.artworkPath === undefined) {
    return { kind: 'unchanged' }
  }

  if (changes.artworkPath === null) {
    return { kind: 'remove' }
  }

  const imagePath = normalizeMetadataArtworkPath(changes.artworkPath)
  const imageData = await readFile(imagePath)
  if (imageData.length === 0) {
    throw new Error('Selected artwork image is empty.')
  }

  const extension = normalizeArtworkOverrideImageExtension(imagePath)
  const artworkHash = `${createHash('md5').update(imageData).digest('hex')}${extension}`

  if (mode === 'virtual') {
    const artworkPath = join(artworkDir, artworkHash)
    try {
      await writeFile(artworkPath, imageData, { flag: 'wx' })
    } catch (error: unknown) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
    }
  }

  return { kind: 'replace', imagePath, artworkHash }
}

function buildNextOverrideRow(
  snapshot: EditableTrackSnapshot,
  changes: MetadataEditChanges,
  artworkChange: ResolvedMetadataArtworkChange
): TrackMetadataOverrideRow {
  const nextTitle = changes.title === undefined
    ? snapshot.effective.title
    : normalizeRequiredTextField(changes.title, 'title')
  const nextArtist = changes.artist === undefined
    ? snapshot.effective.artist
    : normalizeRequiredTextField(changes.artist, 'artist')
  const nextAlbum = changes.album === undefined
    ? snapshot.effective.album
    : normalizeRequiredTextField(changes.album, 'album')
  const nextAlbumArtist = changes.albumArtist === undefined
    ? snapshot.effective.albumArtist
    : normalizeOptionalTextField(changes.albumArtist)
  const nextGenre = changes.genre === undefined
    ? snapshot.effective.genre
    : normalizeOptionalTextField(changes.genre)
  const nextYear = changes.year === undefined
    ? snapshot.effective.year
    : normalizeOptionalIntegerField(changes.year, 'year')
  const nextTrackNumber = changes.trackNumber === undefined
    ? snapshot.effective.trackNumber
    : normalizeOptionalIntegerField(changes.trackNumber, 'trackNumber')
  const nextDiscNumber = changes.discNumber === undefined
    ? snapshot.effective.discNumber
    : normalizeOptionalIntegerField(changes.discNumber, 'discNumber')
  let nextArtworkHash = snapshot.effective.artworkHash
  if (artworkChange.kind === 'remove') {
    nextArtworkHash = null
  } else if (artworkChange.kind === 'replace') {
    nextArtworkHash = artworkChange.artworkHash
  }

  return {
    title: nextTitle !== snapshot.base.title ? nextTitle : null,
    artist: nextArtist !== snapshot.base.artist ? nextArtist : null,
    album: nextAlbum !== snapshot.base.album ? nextAlbum : null,
    album_artist: nextAlbumArtist !== snapshot.base.albumArtist ? nextAlbumArtist : null,
    genre: nextGenre !== snapshot.base.genre ? nextGenre : null,
    year: nextYear !== snapshot.base.year ? nextYear : null,
    track_number: nextTrackNumber !== snapshot.base.trackNumber ? nextTrackNumber : null,
    disc_number: nextDiscNumber !== snapshot.base.discNumber ? nextDiscNumber : null,
    artwork_hash: nextArtworkHash !== snapshot.base.artworkHash && nextArtworkHash !== null ? nextArtworkHash : null,
    artwork_cleared: nextArtworkHash === null && snapshot.base.artworkHash !== null ? 1 : null
  }
}

function upsertTrackMetadataOverride(trackPath: string, row: TrackMetadataOverrideRow): void {
  if (!db) return
  if (!hasOverrideValues(row)) {
    db.run('DELETE FROM track_metadata_overrides WHERE track_path = ?', [trackPath])
    return
  }

  db.run(
    `INSERT INTO track_metadata_overrides (
      track_path, title, artist, album, album_artist, genre, year, track_number, disc_number, artwork_hash, artwork_cleared, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(track_path) DO UPDATE SET
      title = excluded.title,
      artist = excluded.artist,
      album = excluded.album,
      album_artist = excluded.album_artist,
      genre = excluded.genre,
      year = excluded.year,
      track_number = excluded.track_number,
      disc_number = excluded.disc_number,
      artwork_hash = excluded.artwork_hash,
      artwork_cleared = excluded.artwork_cleared,
      updated_at = excluded.updated_at`,
    [
      trackPath,
      row.title,
      row.artist,
      row.album,
      row.album_artist,
      row.genre,
      row.year,
      row.track_number,
      row.disc_number,
      row.artwork_hash,
      row.artwork_cleared,
      Date.now()
    ]
  )
}

interface FolderExclusionRow {
  relative_path: string
  absolute_path: string
}

let fsPathCaseFoldingOverrideForTests: boolean | null = null

export function setFsPathCaseFoldingForTests(override: boolean | null): void {
  fsPathCaseFoldingOverrideForTests = override
}

// Windows (NTFS) and macOS (APFS/HFS+) filesystems are case-insensitive by
// default, so path comparisons must fold case there or a casing-only rename
// makes the same file look like two different tracks (#180). Case-sensitive
// APFS volumes are rare; the scan-side inode guard keeps genuinely distinct
// case-variant files from being merged on them.
function comparableFsPathFoldsCase(): boolean {
  return fsPathCaseFoldingOverrideForTests ?? (process.platform === 'win32' || process.platform === 'darwin')
}

function normalizeComparableFsPath(pathValue: string): string {
  const normalized = normalizePath(resolvePath(pathValue))
  if (!comparableFsPathFoldsCase()) return normalized
  // APFS/HFS+ are also Unicode-normalization-insensitive; NTFS is not.
  const unicodeNormalized = process.platform === 'darwin' ? normalized.normalize('NFC') : normalized
  return unicodeNormalized.toLocaleLowerCase()
}

function isSameOrDescendantPath(candidatePath: string, ancestorPath: string): boolean {
  const normalizedCandidate = normalizeComparableFsPath(candidatePath)
  const normalizedAncestor = normalizeComparableFsPath(ancestorPath)
  if (normalizedCandidate === normalizedAncestor) return true
  const ancestorWithSeparator = normalizedAncestor.endsWith(pathSep)
    ? normalizedAncestor
    : `${normalizedAncestor}${pathSep}`
  return normalizedCandidate.startsWith(ancestorWithSeparator)
}

function normalizeRelativeSubfolderPath(relativeSubfolderPath: string): string | null {
  const normalized = relativeSubfolderPath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/')

  if (!normalized || normalized === '..') return null
  if (normalized.split('/').some((segment) => segment === '..')) return null
  return normalized
}

function getRelativeParentPath(relativeSubfolderPath: string): string {
  const separatorIndex = relativeSubfolderPath.lastIndexOf('/')
  if (separatorIndex === -1) return ''
  return relativeSubfolderPath.slice(0, separatorIndex)
}

// Get library folders
export function getLibraryFolders(): LibraryFolder[] {
  if (!db) return []
  return db.all<LibraryFolder>('SELECT id, path, added_at, hidden FROM folders ORDER BY path')
}

function getLibraryFolderByPath(folderPath: string): LibraryFolder | null {
  const normalizedTargetPath = normalizeComparableFsPath(folderPath)
  return getLibraryFolders().find((folder) => normalizeComparableFsPath(folder.path) === normalizedTargetPath) ?? null
}

function getFolderExclusionRows(folderId: number): FolderExclusionRow[] {
  if (!db) return []

  const rows: FolderExclusionRow[] = []
  for (const row of db.iterate<FolderExclusionRow>('SELECT relative_path, absolute_path FROM folder_exclusions WHERE folder_id = ? ORDER BY relative_path', [folderId])) {
    if (typeof row.relative_path === 'string' && typeof row.absolute_path === 'string') {
      rows.push(row)
    }
  }
  return rows
}

function getFolderExcludedRelativePathSet(folderId: number): Set<string> {
  const excludedRelativePaths = new Set<string>()
  for (const row of getFolderExclusionRows(folderId)) {
    const normalizedRelativePath = normalizeRelativeSubfolderPath(row.relative_path)
    if (normalizedRelativePath) {
      excludedRelativePaths.add(normalizedRelativePath)
    }
  }
  return excludedRelativePaths
}

function isRelativeSubfolderExcluded(relativeSubfolderPath: string, excludedRelativePaths: Set<string>): boolean {
  const normalizedRelativePath = normalizeRelativeSubfolderPath(relativeSubfolderPath)
  if (!normalizedRelativePath) return false

  if (excludedRelativePaths.has(normalizedRelativePath)) {
    return true
  }

  let cursor = normalizedRelativePath
  while (cursor.includes('/')) {
    cursor = getRelativeParentPath(cursor)
    if (excludedRelativePaths.has(cursor)) {
      return true
    }
  }

  return false
}

function resolveRelativeSubfolder(
  folderPath: string,
  relativeSubfolderPath: string
): { relativePath: string; absolutePath: string } | null {
  const normalizedRelativePath = normalizeRelativeSubfolderPath(relativeSubfolderPath)
  if (!normalizedRelativePath) return null

  const absolutePath = resolvePath(folderPath, normalizedRelativePath)
  if (!isSameOrDescendantPath(absolutePath, folderPath)) return null
  if (normalizeComparableFsPath(absolutePath) === normalizeComparableFsPath(folderPath)) return null

  const canonicalRelativePath = normalizeRelativeSubfolderPath(relativePath(folderPath, absolutePath))
  if (!canonicalRelativePath) return null

  return {
    relativePath: canonicalRelativePath,
    absolutePath: normalizePath(absolutePath),
  }
}

function getExcludedAbsolutePathsForFolder(folderPath: string): string[] {
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) return []

  const rows = getFolderExclusionRows(folder.id)
  const uniquePaths = new Set<string>()
  for (const row of rows) {
    if (typeof row.absolute_path !== 'string' || row.absolute_path.trim().length === 0) continue
    uniquePaths.add(normalizePath(row.absolute_path))
  }
  return Array.from(uniquePaths)
}

interface PrefixDeletionDiagnostics {
  removed: number
  rowsInspected: number
  matchingMs: number
  deletionMs: number
}

function runFolderRemovalCheckpoint(
  callback: ((checkpoint: LibraryFolderRemovalCheckpoint) => void) | undefined,
  checkpoint: LibraryFolderRemovalCheckpoint
): void {
  if (!callback) return
  try {
    callback(checkpoint)
  } catch (error) {
    console.warn('Library folder removal diagnostics checkpoint failed:', error)
  }
}

function deleteTracksByAbsolutePrefixesWithDiagnostics(
  absolutePrefixes: string[],
  onCheckpoint?: (checkpoint: LibraryFolderRemovalCheckpoint) => void
): PrefixDeletionDiagnostics {
  if (!db || absolutePrefixes.length === 0) {
    return { removed: 0, rowsInspected: 0, matchingMs: 0, deletionMs: 0 }
  }

  const matchingStartedAt = libraryDiagnosticNow()
  const normalizedPrefixes = Array.from(new Set(
    absolutePrefixes
      .map((prefix) => prefix.trim())
      .filter((prefix) => prefix.length > 0)
      .map((prefix) => normalizeComparableFsPath(prefix))
  ))
  if (normalizedPrefixes.length === 0) {
    return { removed: 0, rowsInspected: 0, matchingMs: 0, deletionMs: 0 }
  }

  const trackIdsToRemove: number[] = []
  let rowsInspected = 0

  for (const track of db.iterate<{ id: number; path: string }>("SELECT id, path FROM tracks WHERE source_type = 'local'")) {
    rowsInspected += 1
    const normalizedTrackPath = normalizeComparableFsPath(track.path)
    const matchesExcludedPrefix = normalizedPrefixes.some((normalizedPrefix) => {
      if (normalizedTrackPath === normalizedPrefix) return true
      const prefixWithSeparator = normalizedPrefix.endsWith(pathSep)
        ? normalizedPrefix
        : `${normalizedPrefix}${pathSep}`
      return normalizedTrackPath.startsWith(prefixWithSeparator)
    })
    if (!matchesExcludedPrefix) continue

    trackIdsToRemove.push(track.id)
  }
  const matchingMs = libraryDiagnosticNow() - matchingStartedAt
  runFolderRemovalCheckpoint(onCheckpoint, {
    phase: 'matching_finished',
    rowsInspected,
    rowsMatched: trackIdsToRemove.length,
    deletedCount: 0,
    elapsedMs: roundDiagnosticMs(matchingMs)
  })

  const deletionStartedAt = libraryDiagnosticNow()
  const ownsTransaction = !db.inTransaction
  const checkpointInterval = Math.max(1, Math.ceil(trackIdsToRemove.length / 20))
  let deletedCount = 0

  if (ownsTransaction) beginLibraryWriteTransaction()
  try {
    // A standalone DELETE per track makes SQLite start and fsync one transaction per
    // row. Delete bounded groups inside one transaction instead; triggers and foreign
    // keys retain their existing per-row semantics while large removals avoid minutes
    // of main-process blocking.
    while (deletedCount < trackIdsToRemove.length) {
      const checkpointTarget = Math.min(
        trackIdsToRemove.length,
        deletedCount + checkpointInterval
      )
      while (deletedCount < checkpointTarget) {
        const chunkEnd = Math.min(
          checkpointTarget,
          deletedCount + SQLITE_SAFE_MAX_VARIABLES
        )
        const chunk = trackIdsToRemove.slice(deletedCount, chunkEnd)
        const placeholders = chunk.map(() => '?').join(', ')
        db.run(`DELETE FROM tracks WHERE id IN (${placeholders})`, chunk)
        deletedCount = chunkEnd
      }

      runFolderRemovalCheckpoint(onCheckpoint, {
        phase: 'deleting',
        rowsInspected,
        rowsMatched: trackIdsToRemove.length,
        deletedCount,
        elapsedMs: roundDiagnosticMs(libraryDiagnosticNow() - deletionStartedAt)
      })
    }
    if (ownsTransaction) commitLibraryWriteTransaction()
  } catch (error) {
    if (ownsTransaction) rollbackLibraryWriteTransaction()
    throw error
  }

  return {
    removed: trackIdsToRemove.length,
    rowsInspected,
    matchingMs: roundDiagnosticMs(matchingMs),
    deletionMs: roundDiagnosticMs(libraryDiagnosticNow() - deletionStartedAt)
  }
}

function deleteTracksByAbsolutePrefixes(absolutePrefixes: string[]): number {
  return deleteTracksByAbsolutePrefixesWithDiagnostics(absolutePrefixes).removed
}

// Add library folder
export async function addLibraryFolder(folderPath: string): Promise<LibraryFolder | null> {
  if (!db) return null
  // The binary UNIQUE constraint on folders.path would let a case-variant of
  // an existing root through, indexing every file twice on a case-insensitive
  // filesystem.
  if (getLibraryFolderByPath(folderPath)) return null
  const now = Date.now()
  try {
    const insertResult = db.run('INSERT INTO folders (path, added_at) VALUES (?, ?)', [folderPath, now])
    const id = Number(insertResult.lastInsertRowid)
    await saveDatabase()
    return { id, path: folderPath, added_at: now, hidden: 0 }
  } catch {
    return null // Folder already exists
  }
}

async function collectDiscoveredSubdirectories(folderPath: string): Promise<Set<string>> {
  const discovered = new Set<string>()

  async function walk(currentAbsolutePath: string, currentRelativePath: string): Promise<void> {
    let entries
    try {
      entries = await readdir(currentAbsolutePath, { withFileTypes: true })
    } catch (error: unknown) {
      if (
        error
        && typeof error === 'object'
        && 'code' in error
        && (error.code === 'EACCES' || error.code === 'EPERM')
      ) {
        return
      }
      throw error
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue

      const childRelativePath = normalizeRelativeSubfolderPath(
        currentRelativePath ? `${currentRelativePath}/${entry.name}` : entry.name
      )
      if (!childRelativePath) continue

      discovered.add(childRelativePath)
      await walk(join(currentAbsolutePath, entry.name), childRelativePath)
    }
  }

  await walk(folderPath, '')
  return discovered
}

export async function listFolderSubdirectories(
  folderPath: string,
  parentRelativePath: string = ''
): Promise<FolderSubdirectoryEntry[]> {
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) return []

  let currentRelativePath = ''
  let currentAbsolutePath = folder.path
  if (parentRelativePath.trim().length > 0) {
    const resolved = resolveRelativeSubfolder(folder.path, parentRelativePath)
    if (!resolved) return []
    currentRelativePath = resolved.relativePath
    currentAbsolutePath = resolved.absolutePath
  }

  const excludedRelativePaths = getFolderExcludedRelativePathSet(folder.id)
  const directChildren = new Map<string, FolderSubdirectoryEntry>()

  try {
    const entries = await readdir(currentAbsolutePath, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue

      const childRelativePath = normalizeRelativeSubfolderPath(
        currentRelativePath ? `${currentRelativePath}/${entry.name}` : entry.name
      )
      if (!childRelativePath) continue

      const childAbsolutePath = join(currentAbsolutePath, entry.name)
      let hasChildDirs = false
      let audioCount = 0
      try {
        const childEntries = await readdir(childAbsolutePath, { withFileTypes: true })
        for (const ce of childEntries) {
          if (ce.isDirectory()) hasChildDirs = true
          else if (ce.isFile() && isSupportedAudioFileName(ce.name)) audioCount++
        }
      } catch {
        // Permission denied or inaccessible
      }
      directChildren.set(childRelativePath, {
        name: entry.name,
        relativePath: childRelativePath,
        excluded: isRelativeSubfolderExcluded(childRelativePath, excludedRelativePaths),
        hasChildren: hasChildDirs,
        audioFileCount: audioCount,
        missing: false,
      })
    }
  } catch (error: unknown) {
    if (
      !(
        error
        && typeof error === 'object'
        && 'code' in error
        && (error.code === 'EACCES' || error.code === 'EPERM')
      )
    ) {
      throw error
    }
  }

  for (const excludedRelativePath of excludedRelativePaths.values()) {
    if (getRelativeParentPath(excludedRelativePath) !== currentRelativePath) continue
    if (directChildren.has(excludedRelativePath)) continue

    const pathParts = excludedRelativePath.split('/')
    const pathName = pathParts[pathParts.length - 1] ?? excludedRelativePath
    directChildren.set(excludedRelativePath, {
      name: pathName,
      relativePath: excludedRelativePath,
      excluded: true,
      hasChildren: Array.from(excludedRelativePaths.values())
        .some((candidatePath) => candidatePath !== excludedRelativePath && candidatePath.startsWith(`${excludedRelativePath}/`)),
      audioFileCount: 0,
      missing: true,
    })
  }

  return Array.from(directChildren.values()).sort((a, b) => {
    const nameCompare = compareBaseLocaleText(a.name, b.name)
    if (nameCompare !== 0) return nameCompare
    return compareBaseLocaleText(a.relativePath, b.relativePath)
  })
}

export async function getFolderSubfolderSummary(folderPath: string): Promise<FolderSubfolderSummary> {
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) {
    return { totalSubfolders: 0, excludedSubfolders: 0 }
  }

  const discoveredSubfolders = await collectDiscoveredSubdirectories(folder.path)
  const excludedRelativePaths = getFolderExcludedRelativePathSet(folder.id)
  const pathsForExclusionCount = new Set<string>([
    ...discoveredSubfolders,
    ...excludedRelativePaths,
  ])

  let excludedSubfolderCount = 0
  for (const relativeSubfolderPath of pathsForExclusionCount.values()) {
    if (isRelativeSubfolderExcluded(relativeSubfolderPath, excludedRelativePaths)) {
      excludedSubfolderCount += 1
    }
  }

  return {
    totalSubfolders: discoveredSubfolders.size,
    excludedSubfolders: excludedSubfolderCount,
  }
}

export async function setFolderSubfolderExcluded(
  folderPath: string,
  relativeSubfolderPath: string,
  excluded: boolean
): Promise<boolean> {
  if (!db) return false
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) return false

  const resolvedSubfolder = resolveRelativeSubfolder(folder.path, relativeSubfolderPath)
  if (!resolvedSubfolder) return false

  if (excluded) {
    const now = Date.now()
    db.run(
      `INSERT INTO folder_exclusions (folder_id, relative_path, absolute_path, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(folder_id, relative_path)
       DO UPDATE SET absolute_path = excluded.absolute_path, created_at = excluded.created_at`,
      [folder.id, resolvedSubfolder.relativePath, resolvedSubfolder.absolutePath, now]
    )
  } else {
    db.run('DELETE FROM folder_exclusions WHERE folder_id = ? AND relative_path = ?', [
      folder.id,
      resolvedSubfolder.relativePath
    ])
  }

  await saveDatabase()
  return true
}

// Remove library folder
export async function removeLibraryFolder(
  folderPath: string,
  options: { onCheckpoint?: (checkpoint: LibraryFolderRemovalCheckpoint) => void } = {}
): Promise<LibraryFolderRemovalDiagnostics> {
  const totalStartedAt = libraryDiagnosticNow()
  if (!db) {
    return {
      totalMs: 0,
      rowsInspected: 0,
      rowsMatched: 0,
      matchingMs: 0,
      deletionMs: 0,
      triggerDatabaseMs: 0,
      exclusionDeleteMs: 0,
      folderDeleteMs: 0,
      persistMs: 0,
      lastCompletedCheckpoint: null
    }
  }
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) {
    return {
      totalMs: roundDiagnosticMs(libraryDiagnosticNow() - totalStartedAt),
      rowsInspected: 0,
      rowsMatched: 0,
      matchingMs: 0,
      deletionMs: 0,
      triggerDatabaseMs: 0,
      exclusionDeleteMs: 0,
      folderDeleteMs: 0,
      persistMs: 0,
      lastCompletedCheckpoint: null
    }
  }

  let lastCompletedCheckpoint: LibraryFolderRemovalCheckpoint | null = null
  let deletion: PrefixDeletionDiagnostics
  let exclusionDeleteMs = 0
  let folderDeleteMs = 0
  const transactionStartedAt = libraryDiagnosticNow()
  beginLibraryWriteTransaction()
  try {
    deletion = deleteTracksByAbsolutePrefixesWithDiagnostics([folder.path], (checkpoint) => {
      lastCompletedCheckpoint = checkpoint
      runFolderRemovalCheckpoint(options.onCheckpoint, checkpoint)
    })
    const exclusionDeleteStartedAt = libraryDiagnosticNow()
    db.run('DELETE FROM folder_exclusions WHERE folder_id = ?', [folder.id])
    exclusionDeleteMs = libraryDiagnosticNow() - exclusionDeleteStartedAt
    const folderDeleteStartedAt = libraryDiagnosticNow()
    db.run('DELETE FROM folders WHERE id = ?', [folder.id])
    folderDeleteMs = libraryDiagnosticNow() - folderDeleteStartedAt
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }
  const transactionMs = libraryDiagnosticNow() - transactionStartedAt
  const persistStartedAt = libraryDiagnosticNow()
  await saveDatabase()
  const persistMs = libraryDiagnosticNow() - persistStartedAt
  const roundedExclusionDeleteMs = roundDiagnosticMs(exclusionDeleteMs)
  const roundedFolderDeleteMs = roundDiagnosticMs(folderDeleteMs)
  return {
    totalMs: roundDiagnosticMs(libraryDiagnosticNow() - totalStartedAt),
    rowsInspected: deletion.rowsInspected,
    rowsMatched: deletion.removed,
    matchingMs: deletion.matchingMs,
    deletionMs: deletion.deletionMs,
    triggerDatabaseMs: roundDiagnosticMs(transactionMs),
    exclusionDeleteMs: roundedExclusionDeleteMs,
    folderDeleteMs: roundedFolderDeleteMs,
    persistMs: roundDiagnosticMs(persistMs),
    lastCompletedCheckpoint
  }
}

// Toggle a library folder's visibility. Hidden folders stay fully indexed; their tracks are
// filtered out of the browsable library in the renderer. This deletes nothing (unlike
// removeLibraryFolder / folder exclusions).
export async function setLibraryFolderHidden(folderPath: string, hidden: boolean): Promise<boolean> {
  if (!db) return false
  const folder = getLibraryFolderByPath(folderPath)
  if (!folder) return false

  db.run('UPDATE folders SET hidden = ? WHERE id = ?', [hidden ? 1 : 0, folder.id])
  await saveDatabase()
  return true
}

export async function resetMappedFoldersData(): Promise<{ clearedFolders: number; clearedTracks: number }> {
  if (!db) {
    return { clearedFolders: 0, clearedTracks: 0 }
  }

  const clearedFolders = readCount('SELECT COUNT(*) FROM folders')
  const clearedTracks = readCount('SELECT COUNT(*) FROM tracks')

  db.run('DELETE FROM playlist_tracks')
  db.run('DELETE FROM home_playback_sources')
  db.run('DELETE FROM listening_segments')
  db.run('DELETE FROM listening_sessions')
  db.run('DELETE FROM app_meta WHERE key IN (?, ?)', [
    LISTENING_HISTORY_STARTED_AT_META_KEY,
    LISTENING_HISTORY_GENERATION_META_KEY
  ])
  db.run('DELETE FROM recently_played')
  db.run('DELETE FROM favorites')
  db.run('DELETE FROM track_ratings')
  db.run('DELETE FROM track_rating_overrides')
  db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE}`)
  db.run('DELETE FROM lyrics_cache')
  db.run('DELETE FROM lyrics_track_overrides')
  db.run('DELETE FROM tracks')
  db.run('DELETE FROM folder_exclusions')
  db.run('DELETE FROM folders')
  db.run('UPDATE artist_images SET detected_image_hash = NULL, detected_source_path = NULL, detected_source_mtime = NULL, updated_at = ?', [Date.now()])

  await clearArtworkCacheDirectory()
  await saveDatabase()

  return { clearedFolders, clearedTracks }
}

export async function factoryResetLibraryData(): Promise<void> {
  if (!db) return

  db.run('DELETE FROM playlist_tracks')
  db.run('DELETE FROM home_playback_sources')
  db.run('DELETE FROM listening_segments')
  db.run('DELETE FROM listening_sessions')
  db.run('DELETE FROM playlists')
  db.run('DELETE FROM recently_played')
  db.run('DELETE FROM favorites')
  db.run('DELETE FROM track_ratings')
  db.run('DELETE FROM track_rating_overrides')
  db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE}`)
  db.run('DELETE FROM lyrics_cache')
  db.run('DELETE FROM lyrics_track_overrides')
  db.run('DELETE FROM tracks')
  db.run('DELETE FROM folder_exclusions')
  db.run('DELETE FROM folders')
  db.run('DELETE FROM artist_images')
  db.run('DELETE FROM app_meta')
  ratingPreferences = { enabled: false, writeToFiles: false }

  await clearArtworkCacheDirectory()
  await clearPlaylistCoverDirectory()
  await clearArtistImageDirectory()
  await saveDatabase()
}

// Scan a folder for audio files
interface ExistingTrackScanState {
  scanned_mtime_ms: number | null
  scanned_size: number | null
  id: number
  modified_at: number
  file_created_at: number | null
  file_created_at_scanned: number
  artwork_hash: string | null
  replaygain_track_gain_db: number | null
  replaygain_album_gain_db: number | null
  replaygain_track_gain_scanned: number
  replaygain_album_gain_scanned: number
}

interface FolderArtworkCandidate {
  path: string
  modifiedAtMs: number
}

interface FolderArtworkScanCache {
  candidatesByDirectory: Map<string, Promise<FolderArtworkCandidate | null>>
  discoveredCandidatePathsByDirectory: Map<string, string | null>
  hashesByPath: Map<string, Promise<string | null>>
}

function classifyIncrementalTrackScan(
  existing: ExistingTrackScanState | undefined,
  file: Pick<Stats, 'mtimeMs' | 'size'>,
  folderArtworkCandidate: FolderArtworkCandidate | null
): { skip: boolean; reasons: LibraryIncrementalReparseReason[] } {
  if (!existing) {
    return { skip: false, reasons: ['new_file'] }
  }

  const reasons: LibraryIncrementalReparseReason[] = []
  // A failed metadata read invalidates the observation; NULL is reserved for a legacy row.
  const fileChanged = existing.scanned_size === -1 || (existing.scanned_mtime_ms === null || existing.scanned_size === null
    ? existing.modified_at < file.mtimeMs
    : existing.scanned_mtime_ms !== file.mtimeMs || existing.scanned_size !== file.size)
  if (fileChanged) reasons.push('file_modified')
  if (replayGainScanEnabled && existing.replaygain_track_gain_scanned !== 1) {
    reasons.push('replaygain_track_missing')
  }
  if (replayGainScanEnabled && existing.replaygain_album_gain_scanned !== 1) {
    reasons.push('replaygain_album_missing')
  }
  const fileCreatedAtMissing = existing.file_created_at_scanned !== 1
  if (fileCreatedAtMissing) reasons.push('file_created_at_missing')
  const folderArtworkBackfillAvailable = existing.artwork_hash == null && folderArtworkCandidate !== null
  if (folderArtworkBackfillAvailable) reasons.push('folder_artwork_backfill')
  const folderArtworkNewerThanLastScan = Boolean(
    folderArtworkCandidate
    && folderArtworkCandidate.modifiedAtMs > existing.modified_at
  )
  if (folderArtworkNewerThanLastScan) reasons.push('folder_artwork_newer')

  return { skip: reasons.length === 0, reasons }
}

interface ExistingTrackScanRow extends ExistingTrackScanState {
  path: string
}

// Find the DB row for a scanned file among case-fold-equal candidates. A
// stored path whose casing differs from disk (folder renamed, #180) is
// repaired in place — and pre-existing case-variant duplicates are merged —
// but only for rows proven to reference this physical file: same inode
// (case-insensitive FS) or a path that no longer resolves. A candidate with a
// different inode is a genuinely distinct file on a case-sensitive volume and
// is left untouched.
async function resolveExistingTrackForScannedFile(
  filePath: string,
  fileStat: Stats,
  candidates: ExistingTrackScanRow[] | undefined,
  uniqueSpelling: () => boolean
): Promise<ExistingTrackScanState | undefined> {
  if (!candidates || candidates.length === 0) return undefined
  if (candidates.length === 1 && candidates[0].path === filePath) return candidates[0]

  const verified: ExistingTrackScanRow[] = []
  for (const candidate of candidates) {
    if (candidate.path === filePath) {
      verified.push(candidate)
      continue
    }
    try {
      const candidateStat = await stat(candidate.path)
      if (candidateStat.dev === fileStat.dev && candidateStat.ino === fileStat.ino) {
        verified.push(candidate)
      }
    } catch (err: unknown) {
      const code = getErrorCode(err)
      if ((code === 'ENOENT' || code === 'ENOTDIR') && uniqueSpelling()) {
        verified.push(candidate)
      }
      // Other errors (EACCES…): leave the row alone.
    }
  }
  if (verified.length === 0) return undefined

  // Everything below is synchronous, so it is atomic with respect to the
  // other cooperative scan workers.
  const survivor = verified.reduce((lowest, row) => (row.id < lowest.id ? row : lowest))
  const losers = verified.filter((row) => row.id !== survivor.id)
  mergeDuplicateTrackRows(survivor.id, survivor.path, losers)
  if (survivor.path !== filePath) {
    renameTrackPath(survivor.path, filePath)
  }
  return survivor
}

function createFolderArtworkScanCache(): FolderArtworkScanCache {
  return {
    candidatesByDirectory: new Map(),
    discoveredCandidatePathsByDirectory: new Map(),
    hashesByPath: new Map()
  }
}

function getFolderArtworkCandidateRank(fileName: string): { basenameRank: number; extensionRank: number } | null {
  const extension = extname(fileName).toLowerCase()
  const extensionRank = FOLDER_ARTWORK_EXTENSION_RANK.get(extension)
  if (extensionRank === undefined) return null

  const normalizedBasename = basename(fileName, extname(fileName)).toLowerCase()
  const basenameRank = FOLDER_ARTWORK_BASENAME_RANK.get(normalizedBasename)
  if (basenameRank === undefined) return null

  return { basenameRank, extensionRank }
}

function pickFolderArtworkCandidatePath(
  directoryPath: string,
  entries: readonly Dirent[]
): string | null {
  let best: {
    basenameRank: number
    extensionRank: number
    name: string
  } | null = null

  for (const entry of entries) {
    if (!entry.isFile()) continue
    const rank = getFolderArtworkCandidateRank(entry.name)
    if (!rank) continue
    if (
      !best
      || rank.basenameRank < best.basenameRank
      || (
        rank.basenameRank === best.basenameRank
        && (
          rank.extensionRank < best.extensionRank
          || (
            rank.extensionRank === best.extensionRank
            && entry.name.localeCompare(best.name) < 0
          )
        )
      )
    ) {
      best = { ...rank, name: entry.name }
    }
  }

  return best ? join(directoryPath, best.name) : null
}

async function resolveFolderArtworkCandidatePath(
  candidatePath: string | null
): Promise<FolderArtworkCandidate | null> {
  if (!candidatePath) return null
  try {
    const candidateStat = await stat(candidatePath)
    return {
      path: candidatePath,
      modifiedAtMs: candidateStat.mtimeMs
    }
  } catch {
    return null
  }
}

async function discoverFolderArtworkCandidate(directoryPath: string): Promise<FolderArtworkCandidate | null> {
  let entries
  try {
    entries = await readdir(directoryPath, { withFileTypes: true })
  } catch {
    return null
  }

  return resolveFolderArtworkCandidatePath(
    pickFolderArtworkCandidatePath(directoryPath, entries)
  )
}

function getFolderArtworkCandidate(
  directoryPath: string,
  cache: FolderArtworkScanCache
): Promise<FolderArtworkCandidate | null> {
  const cached = cache.candidatesByDirectory.get(directoryPath)
  if (cached) return cached

  const discoveredCandidatePath = cache.discoveredCandidatePathsByDirectory.get(directoryPath)
  const lookup = cache.discoveredCandidatePathsByDirectory.has(directoryPath)
    ? resolveFolderArtworkCandidatePath(discoveredCandidatePath ?? null)
    : discoverFolderArtworkCandidate(directoryPath)
  cache.candidatesByDirectory.set(directoryPath, lookup)
  return lookup
}

async function cacheFolderArtworkCandidate(candidate: FolderArtworkCandidate): Promise<string | null> {
  try {
    const imageData = await readFile(candidate.path)
    return cacheArtworkBuffer(imageData)
  } catch (error) {
    console.warn('Failed to cache folder artwork image:', candidate.path, error)
    return null
  }
}

function getFolderArtworkHash(
  candidate: FolderArtworkCandidate,
  cache: FolderArtworkScanCache
): Promise<string | null> {
  const cached = cache.hashesByPath.get(candidate.path)
  if (cached) return cached

  const lookup = cacheFolderArtworkCandidate(candidate)
  cache.hashesByPath.set(candidate.path, lookup)
  return lookup
}

async function resolveFolderArtworkHash(
  filePath: string,
  cache: FolderArtworkScanCache
): Promise<string | null> {
  const candidate = await getFolderArtworkCandidate(dirname(filePath), cache)
  if (!candidate) return null
  return getFolderArtworkHash(candidate, cache)
}

function summarizeExtensionTimings(
  timingsByExtension: Map<string, number[]>
): Record<string, LibraryExtensionTimingDiagnostics> {
  const summary: Record<string, LibraryExtensionTimingDiagnostics> = {}
  for (const [extension, rawDurations] of timingsByExtension.entries()) {
    if (rawDurations.length === 0) continue
    const durations = rawDurations.slice().sort((left, right) => left - right)
    const percentile = (ratio: number): number => {
      const index = Math.max(0, Math.min(durations.length - 1, Math.ceil(durations.length * ratio) - 1))
      return durations[index]
    }
    summary[extension] = {
      count: durations.length,
      cumulativeMs: roundDiagnosticMs(durations.reduce((sum, value) => sum + value, 0)),
      medianMs: roundDiagnosticMs(percentile(0.5)),
      p95Ms: roundDiagnosticMs(percentile(0.95)),
      maxMs: roundDiagnosticMs(durations[durations.length - 1])
    }
  }
  return summary
}

function createEmptyFolderScanDiagnostics(mode: LibraryFolderScanMode): LibraryFolderScanDiagnostics {
  return {
    mode,
    totalMs: 0,
    excludedTrackCleanupMs: 0,
    excludedTrackCount: 0,
    discoveryMs: 0,
    discoveredFileCount: 0,
    discoveredDirectoryCount: 0,
    discoveredEntryCount: 0,
    existingIndexMs: 0,
    existingRowsVisited: 0,
    existingFolderRowsIndexed: 0,
    workerCount: 1,
    processingWallMs: 0,
    folderFinalizeMs: 0,
    probeWorkerLimit: 0,
    fileStatCount: 0,
    tagReadCount: 0,
    cumulativeTagReadMs: 0,
    probeCount: 0,
    cumulativeProbeMs: 0,
    artworkOperationCount: 0,
    trackWriteCount: 0,
    cumulativeTrackWriteMs: 0,
    cumulativeFileStatMs: 0,
    cumulativeArtworkLookupMs: 0,
    cumulativeMetadataParseMs: 0,
    skippedKnownFileCount: 0,
    metadataParsedFileCount: 0,
    newFileCount: 0,
    reparseReasonCounts: {},
    metadataTimingByExtension: {}
  }
}

// A removable filesystem can leave an ordinary empty mount directory behind.
// Remember the mount *path* so a remount with a new device number still works.
async function rememberScanMount(root: string): Promise<void> {
  let directory = resolvePath(root)
  try {
    let device = (await stat(directory)).dev
    let parent = dirname(directory)
    while (parent !== directory) {
      const parentDevice = (await stat(parent)).dev
      if (parentDevice !== device) break
      device = parentDevice
      directory = parent
      parent = dirname(directory)
    }
  } catch (error) {
    if (!getErrorCode(error)) throw error
    // A directory can disappear while a scan is finishing. Try again next time.
    return
  }
  db?.run('UPDATE folders SET scan_mount_path=? WHERE path=?', [directory, root], { affectsLibrary: false })
}

async function scanMountIsPresent(mount: string): Promise<boolean> {
  const parent = dirname(mount)
  return parent === mount || (await stat(mount)).dev !== (await stat(parent)).dev
}

export async function scanFolder(
  folderPath: string,
  onProgress?: (current: number, total: number, file: string) => void,
  options: FolderScanOptions = {}
): Promise<LibraryFolderScanResult> {
  const {
    persist = true,
    signal,
    onIssue,
    syncSessionKey = null,
    mode = 'incremental',
    diagnostics: diagnosticsEnabled = false
  } = options
  if (!db) {
    return { added: 0, updated: 0, errors: 0, skippedDirs: [], diagnostics: createEmptyFolderScanDiagnostics(mode) }
  }
  const totalStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  throwIfScanCancelled(signal)

  const session = options.session ?? createLocalScanSession([folderPath])
  const mappedRoot = db.get<{ scan_mount_path: string | null }>('SELECT scan_mount_path FROM folders WHERE path=?', [folderPath])
  if (mappedRoot?.scan_mount_path) {
    try {
      if (!await scanMountIsPresent(mappedRoot.scan_mount_path)) {
        throw Object.assign(new Error('The filesystem containing this music folder is unmounted.'), { code: 'ENODEV' })
      }
    } catch (error) {
      session.unreadable.add(normalizeComparableFsPath(folderPath))
      onIssue?.(createLibraryScanIssue('discovery', folderPath, error))
      return { added: 0, updated: 0, errors: 0, skippedDirs: [folderPath], diagnostics: createEmptyFolderScanDiagnostics(mode) }
    }
  }
  const excludedAbsolutePaths = getExcludedAbsolutePathsForFolder(folderPath)
  const excludedCleanupStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  let excludedTrackCount = 0
  if (excludedAbsolutePaths.length > 0) {
    excludedTrackCount = deleteTracksByAbsolutePrefixes(excludedAbsolutePaths)
    if (excludedTrackCount && session.indexed) {
      const prefixes = excludedAbsolutePaths.map(normalizeComparableFsPath)
      for (const key of session.existing.keys()) {
        if (isDirectoryExcludedPath(key, prefixes)) session.existing.delete(key)
      }
      for (const key of session.aliases.keys()) {
        if (isDirectoryExcludedPath(key, prefixes)) session.aliases.delete(key)
      }
      for (const path of session.verified.keys()) {
        if (isDirectoryExcludedPath(path, prefixes)) session.verified.delete(path)
      }
    }
  }
  const excludedTrackCleanupMs = diagnosticsEnabled ? libraryDiagnosticNow() - excludedCleanupStartedAt : 0

  const folderArtworkCache = createFolderArtworkScanCache()
  const discoveryStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  const {
    files,
    skippedDirs,
    directoryCount: discoveredDirectoryCount,
    entryCount: discoveredEntryCount
  } = await collectAudioFiles(folderPath, excludedAbsolutePaths, {
    signal,
    onIssue,
    folderArtworkCache
  })
  for (const dir of skippedDirs) session.unreadable.add(normalizeComparableFsPath(dir))
  const discoveryMs = diagnosticsEnabled ? libraryDiagnosticNow() - discoveryStartedAt : 0
  let added = 0
  let updated = 0
  let errors = 0
  let processed = 0
  let existingRowsVisited = 0
  let existingFolderRowsIndexed = 0
  let cumulativeFileStatMs = 0
  let cumulativeArtworkLookupMs = 0
  let tagReadCount = 0
  let cumulativeTagReadMs = 0
  let probeCount = 0
  let cumulativeProbeMs = 0
  let artworkOperationCount = 0
  let trackWriteCount = 0
  let cumulativeTrackWriteMs = 0
  let cumulativeMetadataParseMs = 0
  let skippedKnownFileCount = 0
  let metadataParsedFileCount = 0
  let newFileCount = 0
  const reparseReasonCounts: Partial<Record<LibraryIncrementalReparseReason, number>> = {}
  const metadataTimingsByExtension = new Map<string, number[]>()
  const recordReason = (reason: LibraryIncrementalReparseReason): void => {
    reparseReasonCounts[reason] = (reparseReasonCounts[reason] ?? 0) + 1
  }

  // Existing rows keyed by case-folded path so a casing-only folder rename
  // still matches the stored row instead of inserting a duplicate (#180).
  const existingIndexStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  if (!session.indexed && files.length > 0) {
    for (const row of db.iterate<ExistingTrackScanRow>(
      "SELECT id, path, modified_at, scanned_mtime_ms, scanned_size, file_created_at, file_created_at_scanned, artwork_hash, replaygain_track_gain_db, replaygain_album_gain_db, replaygain_track_gain_scanned, replaygain_album_gain_scanned FROM tracks WHERE source_type = 'local'"
    )) {
      if (diagnosticsEnabled) existingRowsVisited++
      if (session.roots.length === 1 && !isSameOrDescendantPath(row.path, folderPath)) continue
      if (diagnosticsEnabled) existingFolderRowsIndexed++
      const key = normalizeComparableFsPath(row.path)
      const rows = session.existing.get(key)
      if (rows) rows.push(row)
      else session.existing.set(key, [row])
    }
    session.indexed = true
  }
  const existingIndexMs = diagnosticsEnabled ? libraryDiagnosticNow() - existingIndexStartedAt : 0

  const scanWorkerCount = Math.min(session.fileWorkers, files.length)

  // Lazily prepare only after the normal scan decision selected a file. Rating
  // support must never add I/O or change classifyIncrementalTrackScan's fast path.
  let importRating: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  let clearImportedRating: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  const pendingTagRatings: Array<[string, number | null, number]> = []
  const persistTagRating = (path: string, rating: number | null | undefined, now: number): void => {
    if (!db || !ratingPreferences.enabled || rating === undefined) return
    if (rating === null) {
      clearImportedRating ??= db.prepareRun(`DELETE FROM track_ratings WHERE track_path = ?
        AND NOT EXISTS (SELECT 1 FROM track_rating_overrides WHERE track_path = ?)`, { affectsLibrary: false })
      clearImportedRating([path, path])
    } else {
      importRating ??= db.prepareRun(`INSERT INTO track_ratings (track_path, rating, updated_at)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM track_rating_overrides WHERE track_path = ?)
        ON CONFLICT(track_path) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at
        WHERE track_ratings.rating != excluded.rating`, { affectsLibrary: false })
      importRating([path, rating, now, path])
    }
  }

  let invalidateObservation: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  let seedObservation: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  let updateTrack: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  let insertTrack: ReturnType<LibrarySqliteDatabase['prepareRun']> | undefined
  let fileStatCount = 0
  // Only a stale case-variant candidate needs this check. On a case-sensitive
  // volume two distinct new spellings must never both claim the same missing row.
  let ambiguousSpellings: Set<string> | undefined
  function uniqueSpelling(key: string): boolean {
    if (!ambiguousSpellings) {
      const seen = new Set<string>()
      ambiguousSpellings = new Set()
      for (const path of files) {
        const folded = normalizeComparableFsPath(path)
        if (seen.has(folded)) ambiguousSpellings.add(folded)
        seen.add(folded)
      }
    }
    return !ambiguousSpellings.has(key)
  }

  const processingStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  await runWithConcurrency(files, scanWorkerCount, async (filePath) => {
    let readingExisting = false
    try {
      throwIfScanCancelled(signal)
      if (!db) return

      // Nested mapped roots can discover the same exact path more than once.
      if (session.verified.has(filePath)) return
      if (diagnosticsEnabled) fileStatCount++
      const fileStatStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
      const fileStat = diagnosticsEnabled
        ? await stat(filePath).finally(() => {
            cumulativeFileStatMs += libraryDiagnosticNow() - fileStatStartedAt
          })
        : await stat(filePath)
      const key = normalizeComparableFsPath(filePath)
      if (session.checkAliases) {
        const spellings = session.aliases.get(key)
        if (spellings?.some(path => {
          const previous = session.verified.get(path)
          return previous?.dev === fileStat.dev && previous.ino === fileStat.ino
        })) return
        if (spellings) spellings.push(filePath)
        else session.aliases.set(key, [filePath])
      }
      session.verified.set(filePath, { dev: fileStat.dev, ino: fileStat.ino })
      const fileCreatedAt = normalizeFileCreatedAtMs(fileStat.birthtimeMs)

      const existing = await resolveExistingTrackForScannedFile(
        filePath,
        fileStat,
        session.existing.get(key),
        () => uniqueSpelling(key)
      )
      if (diagnosticsEnabled && !existing) newFileCount++

      let folderArtworkCandidate: FolderArtworkCandidate | null = null
      // Scan for Changes only needs to look up sidecar artwork when a known
      // track still has no artwork. Probing cover.jpg/folder.jpg timestamps for
      // every already-covered album added one random filesystem read per
      // directory and dominated scans on large HDD/network libraries. A force
      // scan still re-reads metadata and detects replacements of existing
      // sidecar artwork.
      if (mode === 'incremental' && existing && existing.artwork_hash == null) {
        const artworkLookupStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
        folderArtworkCandidate = await getFolderArtworkCandidate(dirname(filePath), folderArtworkCache)
        if (diagnosticsEnabled) {
          artworkOperationCount++
          cumulativeArtworkLookupMs += libraryDiagnosticNow() - artworkLookupStartedAt
        }
      }
      const decision = mode === 'incremental'
        ? classifyIncrementalTrackScan(existing, fileStat, folderArtworkCandidate)
        : { skip: false, reasons: ['force_mode'] as LibraryIncrementalReparseReason[] }
      if (decision.skip) {
        if (existing && (existing.scanned_mtime_ms === null || existing.scanned_size === null)) {
          const started = diagnosticsEnabled ? libraryDiagnosticNow() : 0
          seedObservation ??= db.prepareRun('UPDATE tracks SET scanned_mtime_ms=?, scanned_size=? WHERE id=?', { affectsLibrary: false })
          seedObservation([fileStat.mtimeMs, fileStat.size, existing.id])
          if (diagnosticsEnabled) {
            trackWriteCount++
            cumulativeTrackWriteMs += libraryDiagnosticNow() - started
          }
        }
        if (diagnosticsEnabled) skippedKnownFileCount += 1
        return
      }
      if (diagnosticsEnabled) {
        for (const reason of decision.reasons) recordReason(reason)
      }

      readingExisting = Boolean(existing)
      if (diagnosticsEnabled) metadataParsedFileCount += 1
      const metadataStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
      const metadataOptions: ExtractMetadataOptions = {
        folderArtworkCache, session, signal,
        onTagReadTiming: diagnosticsEnabled ? ms => { tagReadCount++; cumulativeTagReadMs += ms } : undefined,
        onProbeTiming: diagnosticsEnabled ? ms => { probeCount++; cumulativeProbeMs += ms } : undefined,
        onFolderArtworkTiming: diagnosticsEnabled ? ms => { artworkOperationCount++; cumulativeArtworkLookupMs += ms } : undefined
      }
      const metadata = diagnosticsEnabled
        ? await extractMetadata(filePath, metadataOptions).finally(() => {
            const durationMs = libraryDiagnosticNow() - metadataStartedAt
            cumulativeMetadataParseMs += durationMs
            const extension = extname(filePath).toLowerCase() || '(none)'
            const durations = metadataTimingsByExtension.get(extension)
            if (durations) durations.push(durationMs)
            else metadataTimingsByExtension.set(extension, [durationMs])
          })
        : await extractMetadata(filePath, metadataOptions)
      throwIfScanCancelled(signal)
      const writeStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
      const now = Date.now()
      const replayGainScanned = replayGainScanEnabled ? 1 : 0

      if (existing) {
        updateTrack ??= db.prepareRun(`
          UPDATE tracks SET title=?, artist=?, artist_names_json=?, album=?, album_artist=?, album_artist_names_json=?, duration=?, track_number=?, track_total=?, disc_number=?, disc_total=?, year=?, genre=?, genre_names_json=?, artwork_hash=?, format=?, sample_rate=?, bit_depth=?, bitrate=?, channels=?, codec=?, codec_profile=?, is_atmos_joc=?, is_iamf=?, replaygain_track_gain_db=?, replaygain_album_gain_db=?, replaygain_track_gain_scanned=?, replaygain_album_gain_scanned=?, bpm=?, musical_key=?, source_type='local', source_id=NULL, source_track_id=NULL, source_path=NULL, is_available=1, availability_reason=NULL, file_created_at=?, file_created_at_scanned=1, scanned_mtime_ms=?, scanned_size=?, modified_at=?
          WHERE path=?
        `)
        updateTrack([
          metadata.title, metadata.artist, metadata.artistNamesJson, metadata.album, metadata.albumArtist, metadata.albumArtistNamesJson,
          metadata.duration, metadata.trackNumber, metadata.trackTotal, metadata.discNumber, metadata.discTotal, metadata.year,
          metadata.genre, metadata.genreNamesJson, metadata.artworkHash, metadata.format, metadata.sampleRate,
          metadata.bitDepth, metadata.bitrate, metadata.channels, metadata.codec, metadata.codecProfile, metadata.isAtmosJoc, metadata.isIamf,
          metadata.replayGainTrackDb, metadata.replayGainAlbumDb, replayGainScanned, replayGainScanned,
          metadata.bpm, metadata.musicalKey, fileCreatedAt, fileStat.mtimeMs, fileStat.size, now, filePath
        ])
        updated++
      } else {
        insertTrack ??= db.prepareRun(`
          INSERT INTO tracks (path, title, artist, artist_names_json, album, album_artist, album_artist_names_json, duration, track_number, track_total, disc_number, disc_total, year, genre, genre_names_json, artwork_hash, format, sample_rate, bit_depth, bitrate, channels, codec, codec_profile, is_atmos_joc, is_iamf, replaygain_track_gain_db, replaygain_album_gain_db, replaygain_track_gain_scanned, replaygain_album_gain_scanned, bpm, musical_key, source_type, source_id, source_track_id, source_path, is_available, availability_reason, file_created_at, file_created_at_scanned, scanned_mtime_ms, scanned_size, sync_session_key, added_at, modified_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', NULL, NULL, NULL, 1, NULL, ?, 1, ?, ?, ?, ?, ?)
        `)
        insertTrack([
          filePath, metadata.title, metadata.artist, metadata.artistNamesJson, metadata.album, metadata.albumArtist, metadata.albumArtistNamesJson,
          metadata.duration, metadata.trackNumber, metadata.trackTotal, metadata.discNumber, metadata.discTotal, metadata.year,
          metadata.genre, metadata.genreNamesJson, metadata.artworkHash, metadata.format, metadata.sampleRate,
          metadata.bitDepth, metadata.bitrate, metadata.channels, metadata.codec, metadata.codecProfile, metadata.isAtmosJoc, metadata.isIamf,
          metadata.replayGainTrackDb, metadata.replayGainAlbumDb, replayGainScanned, replayGainScanned,
          metadata.bpm, metadata.musicalKey, fileCreatedAt, fileStat.mtimeMs, fileStat.size, syncSessionKey, now, now
        ])
        added++
      }
      if (diagnosticsEnabled) {
        trackWriteCount++
        cumulativeTrackWriteMs += libraryDiagnosticNow() - writeStartedAt
      }
      if (metadata.rating !== undefined && ratingPreferences.enabled) pendingTagRatings.push([filePath, metadata.rating, now])
    } catch (err: unknown) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      throwIfScanCancelled(signal)
      if (!session.verified.has(filePath)) session.failedStats.add(filePath)
      if (db && readingExisting) {
        invalidateObservation ??= db.prepareRun('UPDATE tracks SET scanned_size=-1 WHERE path=?', { affectsLibrary: false })
        invalidateObservation([filePath])
      }
      const issue = createLibraryScanIssue('scan', filePath, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.error(`Error processing ${filePath}:`, err)
      }
      errors++
    } finally {
      processed += 1
      onProgress?.(processed, files.length, filePath)
    }
  }, { signal })
  const folderFinalizeStartedAt = diagnosticsEnabled ? libraryDiagnosticNow() : 0
  const processingWallMs = diagnosticsEnabled ? folderFinalizeStartedAt - processingStartedAt : 0

  throwIfScanCancelled(signal)
  if (pendingTagRatings.length && db) {
    const ownsTransaction = !db.inTransaction
    if (ownsTransaction) beginLibraryWriteTransaction()
    try {
      for (const [path, rating, now] of pendingTagRatings) persistTagRating(path, rating, now)
      if (ownsTransaction) commitLibraryWriteTransaction()
    } catch (error) {
      if (ownsTransaction) rollbackLibraryWriteTransaction()
      throw error
    }
  }
  if (added > 0) {
    reconcileMissingTrackReferencesByMetadata()
  }
  if (added > 0 || updated > 0 || excludedTrackCount > 0) {
    rebuildDerivedLibraryState()
  }
  if (mappedRoot && !mappedRoot.scan_mount_path && files.length && !skippedDirs.includes(folderPath)) await rememberScanMount(folderPath)
  session.completedRoots.add(normalizeComparableFsPath(folderPath))
  if (persist) {
    await saveDatabase()
  }
  return {
    added,
    updated,
    errors,
    skippedDirs,
    diagnostics: diagnosticsEnabled ? {
      mode,
      totalMs: roundDiagnosticMs(libraryDiagnosticNow() - totalStartedAt),
      excludedTrackCleanupMs: roundDiagnosticMs(excludedTrackCleanupMs),
      excludedTrackCount,
      discoveryMs: roundDiagnosticMs(discoveryMs),
      discoveredFileCount: files.length,
      discoveredDirectoryCount,
      discoveredEntryCount,
      existingIndexMs: roundDiagnosticMs(existingIndexMs),
      existingRowsVisited,
      existingFolderRowsIndexed,
      workerCount: scanWorkerCount,
      processingWallMs: roundDiagnosticMs(processingWallMs),
      folderFinalizeMs: roundDiagnosticMs(libraryDiagnosticNow() - folderFinalizeStartedAt),
      probeWorkerLimit: session.probeWorkers,
      fileStatCount,
      tagReadCount, cumulativeTagReadMs: roundDiagnosticMs(cumulativeTagReadMs),
      probeCount, cumulativeProbeMs: roundDiagnosticMs(cumulativeProbeMs),
      artworkOperationCount, trackWriteCount, cumulativeTrackWriteMs: roundDiagnosticMs(cumulativeTrackWriteMs),
      cumulativeFileStatMs: roundDiagnosticMs(cumulativeFileStatMs),
      cumulativeArtworkLookupMs: roundDiagnosticMs(cumulativeArtworkLookupMs),
      cumulativeMetadataParseMs: roundDiagnosticMs(cumulativeMetadataParseMs),
      skippedKnownFileCount,
      metadataParsedFileCount,
      newFileCount,
      reparseReasonCounts,
      metadataTimingByExtension: summarizeExtensionTimings(metadataTimingsByExtension)
    } : createEmptyFolderScanDiagnostics(mode)
  }
}

function isDirectoryExcludedPath(directoryPath: string, excludedDirectories: string[]): boolean {
  const normalizedDirectoryPath = normalizeComparableFsPath(directoryPath)
  return excludedDirectories.some((excludedDirectoryPath) => {
    if (normalizedDirectoryPath === excludedDirectoryPath) return true
    const prefixWithSeparator = excludedDirectoryPath.endsWith(pathSep)
      ? excludedDirectoryPath
      : `${excludedDirectoryPath}${pathSep}`
    return normalizedDirectoryPath.startsWith(prefixWithSeparator)
  })
}

// Collect all audio files in a directory recursively
interface AudioFileCollectionOptions extends ScanControlOptions {
  folderArtworkCache?: FolderArtworkScanCache
}

async function collectAudioFiles(
  dir: string,
  excludedAbsoluteDirs: string[] = [],
  options: AudioFileCollectionOptions = {}
): Promise<{ files: string[]; skippedDirs: string[]; directoryCount: number; entryCount: number }> {
  const files: string[] = []
  const skippedDirs: string[] = []
  let directoryCount = 0
  let entryCount = 0
  const normalizedExcludedDirectories = Array.from(new Set(
    excludedAbsoluteDirs
      .map((excludedPath) => excludedPath.trim())
      .filter((excludedPath) => excludedPath.length > 0)
      .map((excludedPath) => normalizeComparableFsPath(excludedPath))
  ))

  async function walk(currentDir: string): Promise<void> {
    throwIfScanCancelled(options.signal)
    if (isDirectoryExcludedPath(currentDir, normalizedExcludedDirectories)) {
      return
    }
    directoryCount += 1

    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (err: unknown) {
      const issue = createLibraryScanIssue('discovery', currentDir, err)
      options.onIssue?.(issue)

      skippedDirs.push(currentDir)
      if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(issue.code ?? '')) {
        console.warn(`Skipping unreadable directory during scan: ${currentDir}`, err)
      }
      return
    }

    // Discovery already has the complete directory listing. Seed the artwork
    // cache from it so unchanged scans and force scans never re-read the same
    // directory solely to look for cover/folder/front artwork.
    options.folderArtworkCache?.discoveredCandidatePathsByDirectory.set(
      currentDir,
      pickFolderArtworkCandidatePath(currentDir, entries)
    )

    for (const entry of entries) {
      entryCount += 1
      throwIfScanCancelled(options.signal)
      const fullPath = join(currentDir, entry.name)

      if (entry.isDirectory()) {
        if (isDirectoryExcludedPath(fullPath, normalizedExcludedDirectories)) {
          continue
        }
        await walk(fullPath)
      } else if (entry.isFile()) {
        if (isSupportedAudioFileName(entry.name)) {
          files.push(fullPath)
        }
      }
    }
  }

  throwIfScanCancelled(options.signal)
  await walk(dir)
  return { files, skippedDirs, directoryCount, entryCount }
}

interface ResolvedCodecMetadata {
  channels: number | null
  codec: string | null
  codecProfile: string | null
  isAtmosJoc: boolean
}

let resolvedFfprobeBinaryPath: Promise<string | null> | undefined
let resolvedFfmpegBinaryPath: Promise<string | null> | undefined

function execFileAsync(command: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        ...options,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(stdout ?? '')
      }
    )
  })
}

function resolveFfprobeBinaryPath(): Promise<string | null> {
  return resolvedFfprobeBinaryPath ??= findFfprobeBinaryPath()
}

async function findFfprobeBinaryPath(): Promise<string | null> {
  const isWindows = process.platform === 'win32'
  const executable = `ffprobe${isWindows ? '.exe' : ''}`
  const staticModulePath = await resolveStaticFfprobeBinaryPath()
  const packagedStaticCandidates = app.isPackaged
    ? [join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-ffprobe-static', executable)]
    : []
  const candidates = [
    ...(app.isPackaged
      ? [
          join(process.resourcesPath, executable),
          join(process.resourcesPath, 'bin', executable)
        ]
      : []),
    ...packagedStaticCandidates,
    ...(staticModulePath ? [staticModulePath] : []),
    ...(isWindows
      ? ['ffprobe.exe', 'ffprobe']
      : ['ffprobe', '/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe'])
  ].flatMap((candidate) => {
    const unpacked = toAsarUnpackedPath(candidate)
    return unpacked !== candidate ? [candidate, unpacked] : [candidate]
  })

  for (const candidate of candidates) {
    if (looksLikePath(candidate)) {
      try {
        await access(candidate)
      } catch {
        continue
      }
    }
    try {
      await execFileAsync(candidate, ['-version'], { timeout: 4000, maxBuffer: 64 * 1024 })
      return candidate
    } catch {
      // Try next candidate.
    }
  }

  return null
}

function resolveFfmpegBinaryPath(): Promise<string | null> {
  return resolvedFfmpegBinaryPath ??= findFfmpegBinaryPath()
}

async function findFfmpegBinaryPath(): Promise<string | null> {
  const isWindows = process.platform === 'win32'
  const executable = `ffmpeg${isWindows ? '.exe' : ''}`
  const staticModulePath = await resolveStaticFfmpegBinaryPath()
  const packagedStaticCandidates = app.isPackaged
    ? [join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', executable)]
    : []
  const candidates = [
    ...(app.isPackaged
      ? [
          join(process.resourcesPath, executable),
          join(process.resourcesPath, 'bin', executable)
        ]
      : []),
    ...packagedStaticCandidates,
    ...(staticModulePath ? [staticModulePath] : []),
    ...(isWindows
      ? ['ffmpeg.exe', 'ffmpeg']
      : ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'])
  ].flatMap((candidate) => {
    const unpacked = toAsarUnpackedPath(candidate)
    return unpacked !== candidate ? [candidate, unpacked] : [candidate]
  })

  for (const candidate of candidates) {
    if (looksLikePath(candidate)) {
      try {
        await access(candidate)
      } catch {
        continue
      }
    }
    try {
      await execFileAsync(candidate, ['-version'], { timeout: 4000, maxBuffer: 64 * 1024 })
      return candidate
    } catch {
      // Try next candidate.
    }
  }

  return null
}

async function resolveStaticFfprobeBinaryPath(): Promise<string | null> {
  try {
    const module = await import('ffmpeg-ffprobe-static')
    const modulePath = module.ffprobePath ?? module.default?.ffprobePath
    return typeof modulePath === 'string' ? modulePath : null
  } catch {
    return null
  }
}

async function resolveStaticFfmpegBinaryPath(): Promise<string | null> {
  try {
    const module = await import('ffmpeg-static')
    return typeof module.default === 'string' ? module.default : null
  } catch {
    return null
  }
}

function toAsarUnpackedPath(candidate: string): string {
  return candidate.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
}

function looksLikePath(candidate: string): boolean {
  return candidate.includes('/') || candidate.includes('\\') || /^[a-zA-Z]:[\\/]/.test(candidate)
}

function toText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function normalizeFileCreatedAtMs(value: unknown): number | null {
  const timestamp = toNumber(value)
  if (timestamp === null || timestamp <= 0) return null
  return timestamp
}

function normalizeBpm(value: unknown): number | null {
  const normalizeParsedValue = (candidate: number): number | null => {
    if (!Number.isFinite(candidate)) return null
    if (candidate <= 0 || candidate > 400) return null
    return Math.round(candidate * 1000) / 1000
  }

  if (typeof value === 'number') {
    return normalizeParsedValue(value)
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const parsed = normalizeBpm(entry)
      if (parsed != null) return parsed
    }
    return null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null

    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) {
      return normalizeParsedValue(parsed)
    }

    const match = trimmed.match(/[+-]?\d+(?:[.,]\d+)?/)
    if (!match) return null
    const parsedFromMatch = Number(match[0].replace(',', '.'))
    return normalizeParsedValue(parsedFromMatch)
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const objectCandidates: unknown[] = [
      record.bpm,
      record.value,
      record.text
    ]
    for (const candidate of objectCandidates) {
      const parsed = normalizeBpm(candidate)
      if (parsed != null) return parsed
    }
  }

  return null
}

function normalizeKeyTagId(id: string): string {
  return id.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

function isBpmTagId(id: string): boolean {
  const normalized = normalizeKeyTagId(id)
  return normalized === 'bpm'
    || normalized === 'tbpm'
    || normalized.endsWith('_bpm')
    || normalized.includes('beats_per_minute')
}

function normalizeMusicalKey(value: unknown): string | null {
  if (typeof value === 'string') {
    const normalized = value.trim()
    return normalized.length > 0 ? normalized : null
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const parsed = normalizeMusicalKey(entry)
      if (parsed) return parsed
    }
    return null
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const objectCandidates: unknown[] = [
      record.key,
      record.value,
      record.text,
      record.name
    ]
    for (const candidate of objectCandidates) {
      const parsed = normalizeMusicalKey(candidate)
      if (parsed) return parsed
    }
  }

  return null
}

function isMusicalKeyTagId(id: string): boolean {
  const normalized = normalizeKeyTagId(id)
  return normalized === 'key'
    || normalized === 'tkey'
    || normalized === 'initialkey'
    || normalized === 'initial_key'
    || normalized === 'musical_key'
}

function extractBpmFromCommon(metadata: mm.IAudioMetadata): number | null {
  const common = metadata.common as unknown as Record<string, unknown>
  let bpm = normalizeBpm(common.bpm)
  if (bpm != null) return bpm

  for (const [key, rawValue] of Object.entries(common)) {
    if (!isBpmTagId(key)) continue
    bpm = normalizeBpm(rawValue)
    if (bpm != null) return bpm
  }

  return null
}

function extractBpmFromNative(metadata: mm.IAudioMetadata): number | null {
  const nativeCollections = Object.values(metadata.native ?? {})
  for (const tags of nativeCollections) {
    if (!Array.isArray(tags)) continue
    for (const rawTag of tags) {
      if (!rawTag || typeof rawTag !== 'object') continue
      const tag = rawTag as { id?: unknown; value?: unknown }
      const id = typeof tag.id === 'string' ? tag.id : ''
      if (!id || !isBpmTagId(id)) continue

      const parsed = normalizeBpm(tag.value)
      if (parsed != null) return parsed
    }
  }

  return null
}

function extractBpm(metadata: mm.IAudioMetadata): number | null {
  return extractBpmFromCommon(metadata) ?? extractBpmFromNative(metadata)
}

function extractMusicalKeyFromCommon(metadata: mm.IAudioMetadata): string | null {
  const common = metadata.common as unknown as Record<string, unknown>
  let musicalKey = normalizeMusicalKey(common.key)
  if (musicalKey) return musicalKey

  for (const [key, rawValue] of Object.entries(common)) {
    if (!isMusicalKeyTagId(key)) continue
    musicalKey = normalizeMusicalKey(rawValue)
    if (musicalKey) return musicalKey
  }

  return null
}

function extractMusicalKeyFromNative(metadata: mm.IAudioMetadata): string | null {
  const nativeCollections = Object.values(metadata.native ?? {})
  for (const tags of nativeCollections) {
    if (!Array.isArray(tags)) continue
    for (const rawTag of tags) {
      if (!rawTag || typeof rawTag !== 'object') continue
      const tag = rawTag as { id?: unknown; value?: unknown }
      const id = typeof tag.id === 'string' ? tag.id : ''
      if (!id || !isMusicalKeyTagId(id)) continue

      const parsed = normalizeMusicalKey(tag.value)
      if (parsed) return parsed
    }
  }

  return null
}

function extractMusicalKey(metadata: mm.IAudioMetadata): string | null {
  return extractMusicalKeyFromCommon(metadata) ?? extractMusicalKeyFromNative(metadata)
}

function shouldProbeWithFfprobe(
  filePath: string,
  channels: number | null,
  codec: string | null,
  codecProfile: string | null
): boolean {
  const extension = extname(filePath).toLowerCase()
  // The bundled ffprobe (6.1) cannot read IAMF; skip the doomed spawn.
  if (extension === '.iamf') {
    return false
  }
  if (extension === '.m4a' || extension === '.mp4' || extension === '.m4b' || extension === '.m4p' || extension === '.aac') {
    return true
  }

  return !channels || !codec || !codecProfile
}

async function probeAudioMetadataWithFfprobe(
  filePath: string,
  options: { binaryPath?: string; signal?: AbortSignal } = {}
): Promise<FfprobeAudioMetadata | null> {
  const ffprobePath = options.binaryPath ?? await resolveFfprobeBinaryPath()
  if (!ffprobePath) return null

  try {
    const stdout = await execFileAsync(
      ffprobePath,
      [
        '-v', 'error',
        '-print_format', 'json',
        '-show_streams',
        '-show_format',
        '-select_streams', 'a:0',
        filePath
      ],
      { timeout: 10000, maxBuffer: 1024 * 1024, signal: options.signal }
    )

    return parseFfprobeAudioMetadata(stdout)
  } catch (error) {
    throwIfScanCancelled(options.signal)
    console.warn(`ffprobe metadata probe failed for ${filePath}:`, error)
    return null
  }
}

async function resolveCodecMetadata(
  filePath: string,
  format: mm.IFormat | undefined,
  probe = () => probeAudioMetadataWithFfprobe(filePath)
): Promise<ResolvedCodecMetadata> {
  let channels = format?.numberOfChannels || null
  let codec = toText(format?.codec)
  let codecProfile = toText(format?.codecProfile)

  // The native FLAC reader sets these fields only after reading STREAMINFO.
  // It has no codec profile to recover. Keep the spelling used in existing rows.
  if (
    format?.container === 'FLAC' && codec === 'FLAC' && extname(filePath).toLowerCase() === '.flac'
    && channels !== null && Number.isInteger(channels) && channels >= 1 && channels <= 8
    && (format.sampleRate ?? 0) > 0
  ) {
    return { channels, codec: 'flac', codecProfile, isAtmosJoc: false }
  }

  let hints: string[] = []

  if (shouldProbeWithFfprobe(filePath, channels, codec, codecProfile)) {
    const ffprobeMetadata = await probe()
    if (ffprobeMetadata) {
      channels = ffprobeMetadata.channels ?? channels
      codec = ffprobeMetadata.codec ?? codec
      codecProfile = ffprobeMetadata.codecProfile ?? codecProfile
      hints = ffprobeMetadata.hints
    }
  }

  return {
    channels,
    codec,
    codecProfile,
    isAtmosJoc: isAtmosJocStream(codec, codecProfile, hints)
  }
}

// Extract metadata from audio file
interface ExtractedTrackMetadata {
  rating?: number | null
  title: string
  artist: string
  artistNamesJson: string | null
  album: string
  albumArtist: string | null
  albumArtistNamesJson: string | null
  duration: number
  trackNumber: number | null
  trackTotal: number | null
  discNumber: number | null
  discTotal: number | null
  year: number | null
  genre: string | null
  genreNamesJson: string | null
  artworkHash: string | null
  format: string
  sampleRate: number | null
  bitDepth: number | null
  bitrate: number | null
  channels: number | null
  codec: string | null
  codecProfile: string | null
  isAtmosJoc: number
  isIamf: number
  replayGainTrackDb: number | null
  replayGainAlbumDb: number | null
  bpm: number | null
  musicalKey: string | null
}

interface ExtractMetadataOptions {
  session?: LocalScanSession
  signal?: AbortSignal
  onTagReadTiming?: (ms: number) => void
  onProbeTiming?: (ms: number) => void
  folderArtworkCache?: FolderArtworkScanCache
  onFolderArtworkTiming?: (durationMs: number) => void
}

async function resolveMetadataFolderArtworkHash(
  filePath: string,
  options: ExtractMetadataOptions
): Promise<string | null> {
  const folderArtworkCache = options.folderArtworkCache ?? createFolderArtworkScanCache()
  if (!options.onFolderArtworkTiming) {
    return resolveFolderArtworkHash(filePath, folderArtworkCache)
  }

  const startedAt = libraryDiagnosticNow()
  try {
    return await resolveFolderArtworkHash(filePath, folderArtworkCache)
  } finally {
    try {
      options.onFolderArtworkTiming(libraryDiagnosticNow() - startedAt)
    } catch {
      // Diagnostics must never fail metadata extraction.
    }
  }
}

/**
 * Reads just the top-level moov box from an MP4 file (fd-based; never loads
 * mdat, so multi-GB videos cost only a few header reads + the moov itself).
 * Returns null when the file is not ISO-BMFF or has no moov.
 */
export async function readMp4MoovBox(filePath: string): Promise<Uint8Array | null> {
  const MAX_MOOV_BYTES = 64 * 1024 * 1024 // sanity cap; music moov is ~KBs
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
    const fileSize = (await handle.stat()).size
    const header = Buffer.alloc(16)
    let offset = 0
    let sawFtyp = false
    while (offset + 8 <= fileSize) {
      const { bytesRead } = await handle.read(header, 0, 16, offset)
      if (bytesRead < 8) return null
      let size = header.readUInt32BE(0)
      const type = header.toString('latin1', 4, 8)
      let headerLength = 8
      if (size === 1) {
        if (bytesRead < 16) return null
        const large = header.readBigUInt64BE(8)
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null
        size = Number(large)
        headerLength = 16
      } else if (size === 0) {
        size = fileSize - offset
      }
      if (size < headerLength) return null
      if (offset === 0 && type !== 'ftyp') return null
      if (type === 'ftyp') sawFtyp = true
      if (type === 'moov' && sawFtyp) {
        if (size > MAX_MOOV_BYTES) return null
        const moov = Buffer.alloc(size)
        const read = await handle.read(moov, 0, size, offset)
        if (read.bytesRead !== size) return null
        return new Uint8Array(moov)
      }
      offset += size
    }
    return null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

// IAMF (Eclipsa) sources: music-metadata cannot parse them — and a throw
// inside extractMetadata drops the file from the library entirely — so
// metadata comes from the container (OBU walker / moov) plus filename and
// folder-artwork fallbacks.
async function buildIamfTrackMetadata(
  filePath: string,
  options: ExtractMetadataOptions,
  info: { duration: number; sampleRate: number | null; format: string }
): Promise<ExtractedTrackMetadata> {
  const fileName = basename(filePath, extname(filePath))
  const artworkHash = await resolveMetadataFolderArtworkHash(filePath, options)

  return {
    title: fileName,
    artist: 'Unknown Artist',
    artistNamesJson: null,
    album: 'Unknown Album',
    albumArtist: null,
    albumArtistNamesJson: null,
    duration: info.duration,
    trackNumber: null,
    trackTotal: null,
    discNumber: null,
    discTotal: null,
    year: null,
    genre: null,
    genreNamesJson: null,
    artworkHash,
    format: info.format,
    sampleRate: info.sampleRate,
    bitDepth: null,
    bitrate: null,
    // The decoder always materializes 7.1.4 — this is what byte-budget
    // estimates and the channels indicator should see.
    channels: 12,
    codec: 'iamf',
    codecProfile: null,
    isAtmosJoc: 0,
    isIamf: 1,
    replayGainTrackDb: null,
    replayGainAlbumDb: null,
    bpm: null,
    musicalKey: null
  }
}

async function extractIamfMetadata(
  filePath: string,
  options: ExtractMetadataOptions = {}
): Promise<ExtractedTrackMetadata> {
  let duration = 0
  let sampleRate: number | null = null
  const data = await readFile(filePath, { signal: options.signal })
  try {
    const stats = collectIamfStreamStats(data)
    if (stats) {
      duration = stats.durationSeconds ?? 0
      sampleRate = stats.sampleRate
    }
  } catch {
    // Malformed stream: index with filename only; playback surfaces
    // the real error.
  }
  return buildIamfTrackMetadata(filePath, options, { duration, sampleRate, format: 'iamf' })
}

async function timedMetadataWork<T>(work: () => Promise<T>, report?: (duration: number) => void): Promise<T> {
  if (!report) return work()
  const started = libraryDiagnosticNow()
  try { return await work() }
  finally { report(libraryDiagnosticNow() - started) }
}

function runMetadataSubprocess<T>(options: ExtractMetadataOptions, task: () => Promise<T>): Promise<T> {
  return options.session ? options.session.runSubprocess(task, options.signal) : task()
}

export function readAudioFileMetadata(filePath: string, overrides?: mm.IOptions): Promise<mm.IAudioMetadata> {
  return readAudioFileWithFallback(filePath, overrides, {}, () => probeAudioMetadataWithFfprobe(filePath))
}

async function readAudioFileWithFallback(
  filePath: string,
  overrides: mm.IOptions | undefined,
  options: ExtractMetadataOptions,
  probe: () => Promise<FfprobeAudioMetadata | null>
): Promise<mm.IAudioMetadata> {
  try {
    return await timedMetadataWork(() => mm.parseFile(filePath, getMusicMetadataParseOptions(filePath, overrides)), options.onTagReadTiming)
  } catch (error) {
    throwIfScanCancelled(options.signal)
    const result = await probe()
    if (!result) throw error
    const metadata = musicMetadataFromFfprobe(result)
    if (!overrides?.skipCovers) {
      try {
        const artwork = await runMetadataSubprocess(options, () => timedMetadataWork(async () => {
          const ffmpeg = await resolveFfmpegBinaryPath()
          if (!ffmpeg) return null
          return new Promise<Buffer>((resolve, reject) => {
            execFile(ffmpeg, ['-v', 'error', '-nostdin', '-i', filePath, '-map', '0:v:0',
              '-frames:v', '1', '-an', '-c:v', 'mjpeg', '-f', 'image2pipe', '-'],
            { encoding: 'buffer', windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024, signal: options.signal },
            (failure, stdout) => failure ? reject(failure) : resolve(stdout))
          })
        }, options.onFolderArtworkTiming))
        if (artwork?.length) metadata.common.picture = [{ format: 'image/jpeg', data: artwork }]
      } catch {
        throwIfScanCancelled(options.signal)
        // An audio file need not contain a picture; folder artwork remains available.
      }
    }
    return metadata
  }
}

async function extractMetadata(
  filePath: string,
  options: ExtractMetadataOptions = {}
): Promise<ExtractedTrackMetadata> {
  const extension = extname(filePath).toLowerCase()
  if (extension === '.iamf') {
    return extractIamfMetadata(filePath, options)
  }
  if (extension === '.mp4') {
    const moov = await readMp4MoovBox(filePath)
    if (!moov || !mp4HasIamfTrack(moov)) {
      // Deliberate: .mp4 is only indexed when it carries an IAMF track —
      // plain video files must not enter the music library. (Throwing keeps
      // today's behavior: the scanner counts an error and skips the file.)
      throw new Error('.mp4 without an IAMF audio track is not indexed as music')
    }
    return buildIamfTrackMetadata(filePath, options, {
      duration: readMp4DurationSeconds(moov) ?? 0,
      sampleRate: null,
      format: 'mp4'
    })
  }

  let probeResult: Promise<FfprobeAudioMetadata | null> | undefined
  const probe = () => probeResult ??= runMetadataSubprocess(options, () => timedMetadataWork(
    () => probeAudioMetadataWithFfprobe(filePath, { signal: options.signal }), options.onProbeTiming
  ))
  const metadata = await readAudioFileWithFallback(filePath, undefined, options, probe)
  const common = metadata.common
  const format = metadata.format
  const resolvedCodecMetadata = await resolveCodecMetadata(filePath, format, probe)
  const replayGain = replayGainScanEnabled
    ? extractReplayGainDb(metadata)
    : { trackGainDb: null, albumGainDb: null }
  const bpm = extractBpm(metadata)
  const musicalKey = extractMusicalKey(metadata)

  // Extract and save artwork using selectCover for best image selection
  let artworkHash: string | null = null
  const picture = mm.selectCover(common.picture)
  if (picture && picture.data && picture.data.length > 0) {
    const artworkStarted = options.onFolderArtworkTiming ? libraryDiagnosticNow() : 0
    // Get MIME type - picture.format should be like "image/jpeg" or "image/png"
    const mimeType = picture.format || 'image/jpeg'
    const formatExt = getImageExtension(mimeType)
    const hash = createHash('md5').update(picture.data).digest('hex') + formatExt
    const artworkPath = join(artworkDir, hash)

    // Save artwork if not already cached
    try {
      await writeFile(artworkPath, picture.data, { flag: 'wx' })
      artworkHash = hash
    } catch (err: unknown) {
      // File already exists - that's fine, use the hash
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
        artworkHash = hash
      } else {
        // Verify file exists anyway (might have been written by another track)
        try {
          await stat(artworkPath)
          artworkHash = hash
        } catch {
          // artworkHash remains null
        }
      }
    }
    options.onFolderArtworkTiming?.(libraryDiagnosticNow() - artworkStarted)
  }
  if (!artworkHash) {
    artworkHash = await resolveMetadataFolderArtworkHash(filePath, options)
  }

  const fileName = basename(filePath, extname(filePath))
    const parsedArtistNames = normalizeArtistNames(common.artists ?? [])
    const parsedAlbumArtistNames = normalizeArtistNames(common.albumartists ?? [])
    const genreFields = resolveGenreStorageFields(common.genre ?? [])
    const artistDisplay = toText(common.artist) ?? (formatArtistNames(parsedArtistNames) || 'Unknown Artist')
  const albumArtistDisplay = toText(common.albumartist) ?? (formatArtistNames(parsedAlbumArtistNames) || null)

  return {
    title: common.title || fileName,
    rating: ratingPreferences.enabled ? extractRatingTag(metadata) : undefined,
    artist: artistDisplay,
    artistNamesJson: parsedArtistNames.length > 1 ? serializeArtistNames(parsedArtistNames) : null,
    album: common.album || 'Unknown Album',
    albumArtist: albumArtistDisplay,
    albumArtistNamesJson: parsedAlbumArtistNames.length > 1 ? serializeArtistNames(parsedAlbumArtistNames) : null,
    duration: format.duration || 0,
      trackNumber: common.track?.no || null,
      trackTotal: common.track?.of || null,
      discNumber: common.disk?.no || null,
      discTotal: common.disk?.of || null,
      year: common.year || null,
      genre: genreFields.genre,
      genreNamesJson: genreFields.genreNamesJson,
      artworkHash,
    format: extname(filePath).slice(1).toLowerCase(),
    sampleRate: format.sampleRate || null,
    bitDepth: format.bitsPerSample || null,
    bitrate: format.bitrate ? Math.round(format.bitrate / 1000) : null,
    channels: resolvedCodecMetadata.channels,
    codec: resolvedCodecMetadata.codec,
    codecProfile: resolvedCodecMetadata.codecProfile,
    isAtmosJoc: resolvedCodecMetadata.isAtmosJoc ? 1 : 0,
    isIamf: 0,
    replayGainTrackDb: replayGain.trackGainDb,
    replayGainAlbumDb: replayGain.albumGainDb,
    bpm,
    musicalKey
  }
}

function getBackfillCandidatePaths(options: {
  folderPath?: string
  includeLegacyAtmosHeuristic: boolean
}): string[] {
  if (!db) return []

  const missingMetadataClause = `
    channels IS NULL
    OR codec IS NULL
    OR codec_profile IS NULL
    OR is_atmos_joc IS NULL
    OR bpm IS NULL
    OR musical_key IS NULL
  `
  const legacyAtmosClause = `
    LOWER(format) IN ('m4a', 'mp4', 'm4b', 'm4p', 'aac')
    AND COALESCE(channels, 0) > 2
    AND COALESCE(is_atmos_joc, 0) = 0
  `

  const candidateClauses = [missingMetadataClause]
  if (options.includeLegacyAtmosHeuristic) {
    candidateClauses.push(legacyAtmosClause)
  }

  // IAMF rows always have null codec_profile etc. and ffprobe can't fill
  // them in — keep them out of the backfill queue permanently.
  let sql = `SELECT path FROM tracks WHERE source_type = 'local' AND COALESCE(is_iamf, 0) = 0 AND (${candidateClauses.join(' OR ')})`
  const params: unknown[] = []
  if (options.folderPath) {
    sql += ' AND path LIKE ?'
    params.push(`${options.folderPath}%`)
  }

  const paths: string[] = []
  for (const row of db.iterate<{ path?: unknown }>(sql, params)) {
    if (typeof row.path === 'string') {
      paths.push(row.path)
    }
  }
  return paths
}

function getReplayGainBackfillCandidatePaths(): string[] {
  if (!db) return []
  return db.all<{ path?: unknown }>(`
    SELECT path
    FROM tracks
    WHERE source_type = 'local'
      AND (
        replaygain_track_gain_scanned = 0
        OR replaygain_album_gain_scanned = 0
      )
  `)
    .map((row) => (typeof row.path === 'string' ? row.path : null))
    .filter((value): value is string => value !== null)
}

function getFileCreatedAtBackfillCandidatePaths(): string[] {
  if (!db) return []
  return db.all<{ path?: unknown }>(`
    SELECT path
    FROM tracks
    WHERE source_type = 'local'
      AND file_created_at_scanned = 0
  `)
    .map((row) => (typeof row.path === 'string' ? row.path : null))
    .filter((value): value is string => value !== null)
}

function getArtistCreditBackfillCandidatePaths(): string[] {
  if (!db) return []
  return db.all<{ path?: unknown }>(`
    SELECT path
    FROM tracks
    WHERE source_type = 'local'
    ORDER BY path COLLATE NOCASE
  `)
    .map((row) => (typeof row.path === 'string' ? row.path : null))
    .filter((value): value is string => value !== null)
}

function getGenreBackfillCandidatePaths(): string[] {
  if (!db) return []
  return db.all<{ path?: unknown }>(`
    SELECT path
    FROM tracks
    WHERE source_type = 'local'
      AND genre_names_json IS NULL
    ORDER BY path COLLATE NOCASE
  `)
    .map((row) => (typeof row.path === 'string' ? row.path : null))
    .filter((value): value is string => value !== null)
}

async function backfillTrackAudioMetadata(path: string): Promise<void> {
  if (!db) return

  let format: mm.IFormat | undefined
  let bpm: number | null = null
  let musicalKey: string | null = null

  try {
    const metadata = await mm.parseFile(path, getMusicMetadataParseOptions(path))
    format = metadata.format
    bpm = extractBpm(metadata)
    musicalKey = extractMusicalKey(metadata)
  } catch {
    // We'll still attempt ffprobe-only resolution below.
  }

  const resolvedCodecMetadata = await resolveCodecMetadata(path, format)

  db.run(
    "UPDATE tracks SET channels = ?, codec = ?, codec_profile = ?, is_atmos_joc = ?, bpm = ?, musical_key = ? WHERE path = ? AND source_type = 'local'",
    [
      resolvedCodecMetadata.channels,
      resolvedCodecMetadata.codec,
      resolvedCodecMetadata.codecProfile,
      resolvedCodecMetadata.isAtmosJoc ? 1 : 0,
      bpm,
      musicalKey,
      path
    ]
  )
}

async function backfillTrackArtistCreditMetadata(path: string): Promise<void> {
  if (!db) return
  const metadata = await mm.parseFile(path, getMusicMetadataParseOptions(path, { skipCovers: true }))
  const artistNames = normalizeArtistNames(metadata.common.artists ?? [])
  const albumArtistNames = normalizeArtistNames(metadata.common.albumartists ?? [])

  db.run(
    "UPDATE tracks SET artist_names_json = ?, album_artist_names_json = ? WHERE path = ? AND source_type = 'local'",
    [
      artistNames.length > 1 ? serializeArtistNames(artistNames) : null,
      albumArtistNames.length > 1 ? serializeArtistNames(albumArtistNames) : null,
      path
    ]
  )
}

async function backfillTrackGenreMetadata(path: string): Promise<void> {
  if (!db) return
  const metadata = await mm.parseFile(path, getMusicMetadataParseOptions(path, { skipCovers: true }))
  const genreFields = resolveGenreStorageFields(metadata.common.genre ?? [])

  db.run(
    "UPDATE tracks SET genre = ?, genre_names_json = ? WHERE path = ? AND source_type = 'local'",
    [
      genreFields.genre,
      genreFields.genreNamesJson,
      path
    ]
  )
}

async function backfillTrackReplayGainMetadata(path: string): Promise<void> {
  if (!db) return

  let replayGainTrackDb: number | null = null
  let replayGainAlbumDb: number | null = null

  if (replayGainScanEnabled) {
    try {
      const metadata = await mm.parseFile(path, getMusicMetadataParseOptions(path))
      const replayGain = extractReplayGainDb(metadata)
      replayGainTrackDb = replayGain.trackGainDb
      replayGainAlbumDb = replayGain.albumGainDb
    } catch {
      // Keep null values when tags cannot be parsed.
    }
  }

  db.run(
    "UPDATE tracks SET replaygain_track_gain_db = ?, replaygain_album_gain_db = ?, replaygain_track_gain_scanned = 1, replaygain_album_gain_scanned = 1 WHERE path = ? AND source_type = 'local'",
    [replayGainTrackDb, replayGainAlbumDb, path]
  )
}

async function backfillTrackFileCreatedAt(path: string): Promise<void> {
  if (!db) return
  const fileStat = await stat(path)
  const fileCreatedAt = normalizeFileCreatedAtMs(fileStat.birthtimeMs)

  db.run(
    "UPDATE tracks SET file_created_at = ?, file_created_at_scanned = 1 WHERE path = ? AND source_type = 'local'",
    [fileCreatedAt, path]
  )
}

type BackfillProgressCallback = (current: number, total: number, path: string) => void

async function backfillPaths(
  paths: string[],
  onProgress?: BackfillProgressCallback,
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const { persist = true, signal, onIssue } = options
  if (!db || paths.length === 0) {
    onProgress?.(0, 0, '')
    return { scanned: 0, updated: 0, errors: 0 }
  }

  let updated = 0
  let errors = 0
  let processed = 0
  const workerCount = resolveBackfillWorkerCount(paths.length)
  onProgress?.(0, paths.length, '')

  await runWithConcurrency(paths, workerCount, async (path) => {
    try {
      throwIfScanCancelled(signal)
      await backfillTrackAudioMetadata(path)
      updated++
    } catch (err) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      const issue = createLibraryScanIssue('backfill', path, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.warn(`Failed to backfill audio metadata for ${path}:`, err)
      }
      errors++
    } finally {
      processed += 1
      onProgress?.(processed, paths.length, path)
    }
  }, { signal })

  throwIfScanCancelled(signal)
  if (persist && updated > 0) {
    await saveDatabase()
  }

  return { scanned: paths.length, updated, errors }
}

export async function backfillMissingChannelCounts(
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const paths = getBackfillCandidatePaths({
    includeLegacyAtmosHeuristic: true
  })
  return backfillPaths(paths, undefined, options)
}

export async function refreshAtmosMetadataOnce(
  options: ScanControlOptions & { onComplete?: (result: AtmosRefreshResult) => void } = {}
): Promise<AtmosRefreshResult | null> {
  const refreshDb = db
  if (!refreshDb) return null
  const checkActive = () => {
    throwIfScanCancelled(options.signal)
    if (db !== refreshDb) throw new Error('Library closed during Atmos metadata refresh')
  }
  return runAtmosMetadataRefreshOnce({
    signal: options.signal,
    isComplete: () => getAppMeta(ATMOS_METADATA_REFRESH_KEY) === '1',
    markComplete: async () => {
      checkActive()
      await saveDatabase()
      checkActive()
      await setAppMeta(ATMOS_METADATA_REFRESH_KEY, '1')
    },
    notify: result => options.onComplete?.(result),
    refresh: async () => {
      const binaryPath = await resolveFfprobeBinaryPath()
      if (!binaryPath) return null
      // A system fallback may still be too old to recognize E-AC-3 Atmos profiles.
      const version = await execFileAsync(binaryPath, ['-version'], { timeout: 4000, signal: options.signal })
      if (!supportsAtmosMetadataRefresh(version)) return null
      checkActive()
      const paths = refreshDb.all<{ path: string }>(`
        SELECT path FROM tracks
        WHERE source_type = 'local' AND COALESCE(is_available, 1) = 1
          AND COALESCE(is_iamf, 0) = 0 AND COALESCE(is_atmos_joc, 0) = 0
          AND (
            LOWER(REPLACE(COALESCE(codec, ''), '-', '')) IN ('eac3', 'ec3', 'dd+')
            OR LOWER(COALESCE(codec, '')) LIKE '%dolby digital plus%'
            OR (LOWER(format) IN ('m4a', 'mp4', 'm4b', 'm4p', 'aac')
                AND (channels IS NULL OR channels = 0 OR channels > 2))
          )
      `).map(row => row.path)
      const result = { scanned: 0, updated: 0, errors: 0 }
      await runWithConcurrency(paths, resolveBackfillWorkerCount(paths.length), async filePath => {
        checkActive()
        const metadata = await probeAudioMetadataWithFfprobe(filePath, { binaryPath, signal: options.signal })
        checkActive()
        result.scanned++
        if (!metadata) {
          result.errors++
          console.warn(`Atmos metadata refresh skipped unreadable audio: ${filePath}`)
          return
        }
        // Never clear useful metadata on an incomplete probe, or touch tags/ratings/play history.
        refreshDb.run(`
          UPDATE tracks SET channels = COALESCE(?, channels), codec = COALESCE(?, codec),
            codec_profile = COALESCE(?, codec_profile), is_atmos_joc = ?
          WHERE path = ? AND source_type = 'local' AND COALESCE(is_iamf, 0) = 0
            AND COALESCE(is_atmos_joc, 0) = 0
        `, [metadata.channels, metadata.codec, metadata.codecProfile, metadata.isAtmosJoc ? 1 : 0, filePath])
        result.updated++
      }, { signal: options.signal })
      checkActive()
      return result
    }
  })
}

export async function backfillMissingFileCreatedAt(
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const { persist = true, signal, onIssue } = options
  const paths = getFileCreatedAtBackfillCandidatePaths()
  if (paths.length === 0) {
    return { scanned: 0, updated: 0, errors: 0 }
  }

  let updated = 0
  let errors = 0
  const workerCount = resolveBackfillWorkerCount(paths.length)

  await runWithConcurrency(paths, workerCount, async (path) => {
    try {
      throwIfScanCancelled(signal)
      await backfillTrackFileCreatedAt(path)
      updated += 1
    } catch (err) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      const issue = createLibraryScanIssue('backfill', path, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.warn(`Failed to backfill file creation time for ${path}:`, err)
      }
      errors += 1
    }
  }, { signal })

  throwIfScanCancelled(signal)
  if (persist && updated > 0) {
    await saveDatabase()
  }

  return { scanned: paths.length, updated, errors }
}

export async function backfillMissingArtistCreditMetadata(
  onProgress?: BackfillProgressCallback,
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const { persist = true, signal, onIssue } = options
  const paths = getArtistCreditBackfillCandidatePaths()
  if (paths.length === 0) {
    onProgress?.(0, 0, '')
    return { scanned: 0, updated: 0, errors: 0 }
  }

  let updated = 0
  let errors = 0
  let processed = 0
  const workerCount = resolveBackfillWorkerCount(paths.length)
  onProgress?.(0, paths.length, '')

  await runWithConcurrency(paths, workerCount, async (path) => {
    try {
      throwIfScanCancelled(signal)
      await backfillTrackArtistCreditMetadata(path)
      updated += 1
    } catch (err) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      const issue = createLibraryScanIssue('backfill', path, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.warn(`Failed to backfill artist credit metadata for ${path}:`, err)
      }
      errors += 1
    } finally {
      processed += 1
      onProgress?.(processed, paths.length, path)
    }
  }, { signal })

  throwIfScanCancelled(signal)
  if (updated > 0) rebuildDerivedLibraryState()
  if (persist && updated > 0) {
    await saveDatabase()
  }

  return { scanned: paths.length, updated, errors }
}

export async function backfillMissingGenreMetadata(
  onProgress?: BackfillProgressCallback,
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const { persist = true, signal, onIssue } = options
  const paths = getGenreBackfillCandidatePaths()
  if (paths.length === 0) {
    onProgress?.(0, 0, '')
    return { scanned: 0, updated: 0, errors: 0 }
  }

  let updated = 0
  let errors = 0
  let processed = 0
  const workerCount = resolveBackfillWorkerCount(paths.length)
  onProgress?.(0, paths.length, '')

  await runWithConcurrency(paths, workerCount, async (path) => {
    try {
      throwIfScanCancelled(signal)
      await backfillTrackGenreMetadata(path)
      updated += 1
    } catch (err) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      const issue = createLibraryScanIssue('backfill', path, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.warn(`Failed to backfill genre metadata for ${path}:`, err)
      }
      errors += 1
    } finally {
      processed += 1
      onProgress?.(processed, paths.length, path)
    }
  }, { signal })

  throwIfScanCancelled(signal)
  if (persist && updated > 0) {
    await saveDatabase()
  }

  return { scanned: paths.length, updated, errors }
}

export async function backfillMissingReplayGainMetadata(
  onProgress?: BackfillProgressCallback,
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const { persist = true, signal, onIssue } = options
  if (!replayGainScanEnabled) {
    onProgress?.(0, 0, '')
    return { scanned: 0, updated: 0, errors: 0 }
  }

  const paths = getReplayGainBackfillCandidatePaths()
  if (paths.length === 0) {
    onProgress?.(0, 0, '')
    return { scanned: 0, updated: 0, errors: 0 }
  }

  let updated = 0
  let errors = 0
  let processed = 0
  const workerCount = resolveBackfillWorkerCount(paths.length)
  onProgress?.(0, paths.length, '')

  await runWithConcurrency(paths, workerCount, async (path) => {
    try {
      throwIfScanCancelled(signal)
      await backfillTrackReplayGainMetadata(path)
      updated++
    } catch (err) {
      if (isLibraryScanCancelledError(err)) {
        throw err
      }
      const issue = createLibraryScanIssue('backfill', path, err)
      onIssue?.(issue)
      if (issue.code !== 'ENOENT' && issue.code !== 'ENOTDIR') {
        console.warn(`Failed to backfill ReplayGain metadata for ${path}:`, err)
      }
      errors++
    } finally {
      processed += 1
      onProgress?.(processed, paths.length, path)
    }
  }, { signal })

  throwIfScanCancelled(signal)
  if (persist && updated > 0) {
    await saveDatabase()
  }

  return { scanned: paths.length, updated, errors }
}

export async function backfillIncompleteAudioMetadataForFolder(
  folderPath: string,
  onProgress?: BackfillProgressCallback,
  options: ScanWriteOptions = {}
): Promise<{ scanned: number; updated: number; errors: number }> {
  const normalizedPath = folderPath.trim()
  if (!normalizedPath) return { scanned: 0, updated: 0, errors: 0 }

  const paths = getBackfillCandidatePaths({
    folderPath: normalizedPath,
    includeLegacyAtmosHeuristic: false
  })
  return backfillPaths(paths, onProgress, options)
}

// Get image extension from mime type
function getImageExtension(mimeType: string): string {
  const type = mimeType.toLowerCase()
  if (type.includes('png')) return '.png'
  if (type.includes('gif')) return '.gif'
  if (type.includes('webp')) return '.webp'
  if (type.includes('bmp')) return '.bmp'
  return '.jpg' // Default to jpg for jpeg and unknown types
}

function detectImageExtensionFromBytes(data: Uint8Array): string {
  if (data.length >= 8) {
    if (
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    ) {
      return '.png'
    }
  }
  if (data.length >= 6) {
    const header = Buffer.from(data.subarray(0, 6)).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') {
      return '.gif'
    }
  }
  if (data.length >= 12) {
    const riff = Buffer.from(data.subarray(0, 4)).toString('ascii')
    const webp = Buffer.from(data.subarray(8, 12)).toString('ascii')
    if (riff === 'RIFF' && webp === 'WEBP') {
      return '.webp'
    }
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    return '.jpg'
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
    return '.bmp'
  }
  return '.jpg'
}

export async function cacheArtworkBuffer(
  imageData: ArrayBuffer | Uint8Array | Buffer,
  mimeType?: string | null
): Promise<string | null> {
  if (!artworkDir) return null

  const bytes: Uint8Array = imageData instanceof ArrayBuffer
    ? new Uint8Array(imageData)
    : imageData

  if (bytes.byteLength === 0) return null

  const extension = mimeType && mimeType.trim().length > 0
    ? getImageExtension(mimeType)
    : detectImageExtensionFromBytes(bytes)

  const hash = `${createHash('md5').update(bytes).digest('hex')}${extension}`
  const artworkPath = join(artworkDir, hash)

  try {
    await writeFile(artworkPath, bytes, { flag: 'wx' })
    return hash
  } catch (error) {
    if (getErrorCode(error) !== 'EEXIST') {
      console.warn('Failed to persist artwork cache entry:', artworkPath, error)
      return null
    }
  }

  try {
    await stat(artworkPath)
    return hash
  } catch {
    return null
  }
}

// Get artwork path by hash
export function getArtworkPath(hash: string): string {
  if (hash.startsWith(PLAYLIST_COVER_HASH_PREFIX)) {
    return join(playlistCoverDir, hash.slice(PLAYLIST_COVER_HASH_PREFIX.length))
  }
  if (hash.startsWith(ARTIST_IMAGE_HASH_PREFIX)) {
    return join(artistImageDir, hash.slice(ARTIST_IMAGE_HASH_PREFIX.length))
  }

  // New format: hash includes extension (e.g., "abc123.png")
  // Old format: hash is just the md5, file saved as .jpg
  if (hash.includes('.')) {
    return join(artworkDir, hash)
  }
  // Backward compatibility: old artwork saved with .jpg extension
  return join(artworkDir, `${hash}.jpg`)
}

// Get track count
export function getTrackCount(): number {
  if (!db) return 0
  return Number(db.get<{ count?: unknown }>(`SELECT COUNT(*) as count FROM tracks WHERE ${VISIBLE_TRACK_PREDICATE}`)?.count ?? 0)
}

export function getTrackSourceCounts(): { total: number; local: number; remote: number } {
  if (!db) return { total: 0, local: 0, remote: 0 }
  const local = readCount("SELECT COUNT(*) FROM tracks WHERE source_type = 'local'")
  const total = readCount('SELECT COUNT(*) FROM tracks')
  return { total, local, remote: Math.max(0, total - local) }
}

export function getTotalTrackDuration(): number {
  if (!db) return 0
  const total = Number(db.get<{ total?: unknown }>(
    `SELECT SUM(duration) as total FROM tracks WHERE duration > 0 AND ${VISIBLE_TRACK_PREDICATE}`
  )?.total ?? 0)
  return Number.isFinite(total) && total > 0 ? total : 0
}

function resolveEditableValuesForSave(
  snapshot: EditableTrackSnapshot,
  changes: MetadataEditChanges
): {
  title: string
  artist: string
  album: string
  albumArtist: string | null
  genre: string | null
  year: number | null
  trackNumber: number | null
  trackTotal: number | null
  discNumber: number | null
  discTotal: number | null
} {
  const title = changes.title === undefined
    ? snapshot.effective.title
    : normalizeRequiredTextField(changes.title, 'title')
  const artist = changes.artist === undefined
    ? snapshot.effective.artist
    : normalizeRequiredTextField(changes.artist, 'artist')
  const album = changes.album === undefined
    ? snapshot.effective.album
    : normalizeRequiredTextField(changes.album, 'album')
  const albumArtist = changes.albumArtist === undefined
    ? snapshot.effective.albumArtist
    : normalizeOptionalTextField(changes.albumArtist)
  const genre = changes.genre === undefined
    ? snapshot.effective.genre
    : normalizeOptionalTextField(changes.genre)
  const year = changes.year === undefined
    ? snapshot.effective.year
    : normalizeOptionalIntegerField(changes.year, 'year')
  const trackNumber = changes.trackNumber === undefined
    ? snapshot.effective.trackNumber
    : normalizeOptionalIntegerField(changes.trackNumber, 'trackNumber')
  const discNumber = changes.discNumber === undefined
    ? snapshot.effective.discNumber
    : normalizeOptionalIntegerField(changes.discNumber, 'discNumber')

  return {
    title,
    artist,
    album,
    albumArtist,
    genre,
    year,
    trackNumber,
    trackTotal: snapshot.effective.trackTotal,
    discNumber,
    discTotal: snapshot.effective.discTotal
  }
}

export interface ResolvedMetadataValues {
  title: string
  artist: string
  album: string
  albumArtist: string | null
  genre: string | null
  year: number | null
  trackNumber: number | null
  trackTotal?: number | null
  discNumber: number | null
  discTotal?: number | null
}

function formatNumberWithTotal(number: number | null, total: number | null | undefined): string {
  if (number === null) return ''
  return total !== null && total !== undefined && total > 0 ? `${number}/${total}` : String(number)
}

export function buildFfmpegMetadataRewriteArgs(values: ResolvedMetadataValues): string[] {
  const yearValue = values.year !== null ? String(values.year) : ''
  return [
    '-map_metadata', '-1',
    '-metadata', `title=${values.title}`,
    '-metadata', `artist=${values.artist}`,
    '-metadata', `album=${values.album}`,
    '-metadata', `album_artist=${values.albumArtist ?? ''}`,
    '-metadata', `genre=${values.genre ?? ''}`,
    '-metadata', `date=${yearValue}`,
    '-metadata', `year=${yearValue}`,
    '-metadata', `track=${formatNumberWithTotal(values.trackNumber, values.trackTotal)}`,
    '-metadata', `disc=${formatNumberWithTotal(values.discNumber, values.discTotal)}`
  ]
}

function buildFfmpegArtworkArgs(artworkChange: ResolvedMetadataArtworkChange): string[] {
  if (artworkChange.kind === 'unchanged') {
    return ['-map', '0']
  }
  if (artworkChange.kind === 'remove') {
    return ['-map', '0', '-map', '-0:v']
  }

  return [
    '-map', '0',
    '-map', '-0:v',
    '-map', '1:v:0',
    '-disposition:v:0', 'attached_pic',
    '-metadata:s:v:0', 'title=Cover',
    '-metadata:s:v:0', 'comment=Cover (front)'
  ]
}

async function writeTrackMetadataToFile(
  trackPath: string,
  values: ResolvedMetadataValues,
  artworkChange: ResolvedMetadataArtworkChange
): Promise<void> {
  const ffmpegPath = await resolveFfmpegBinaryPath()
  if (!ffmpegPath) {
    throw new Error('FFmpeg binary is not available.')
  }

  const extension = extname(trackPath).toLowerCase()
  const tempDir = await mkdtemp(join(tmpdir(), 'astra-tag-write-'))
  const outputPath = join(tempDir, `updated${extension || '.media'}`)

  try {
    const ffmpegArgs: string[] = [
      '-v', 'error',
      '-y',
      '-i', trackPath
    ]

    if (artworkChange.kind === 'replace') {
      ffmpegArgs.push('-i', artworkChange.imagePath)
    }

    ffmpegArgs.push(
      ...buildFfmpegArtworkArgs(artworkChange),
      ...buildFfmpegMetadataRewriteArgs(values),
      '-c', 'copy'
    )

    if (artworkChange.kind === 'replace') {
      ffmpegArgs.push('-c:v', 'mjpeg')
    }

    ffmpegArgs.push(outputPath)

    await execFileAsync(
      ffmpegPath,
      ffmpegArgs,
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }
    )

    await copyFile(outputPath, trackPath)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function updateTrackRowFromFileMetadata(trackPath: string): Promise<void> {
  if (!db) return
  const metadata = await extractMetadata(trackPath)
  const fileStat = await stat(trackPath)
  const fileCreatedAt = normalizeFileCreatedAtMs(fileStat.birthtimeMs)
  const now = Date.now()
  const replayGainScanned = replayGainScanEnabled ? 1 : 0

  db.run(`
    UPDATE tracks SET title=?, artist=?, artist_names_json=?, album=?, album_artist=?, album_artist_names_json=?, duration=?, track_number=?, track_total=?, disc_number=?, disc_total=?, year=?, genre=?, genre_names_json=?, artwork_hash=?, format=?, sample_rate=?, bit_depth=?, bitrate=?, channels=?, codec=?, codec_profile=?, is_atmos_joc=?, is_iamf=?, replaygain_track_gain_db=?, replaygain_album_gain_db=?, replaygain_track_gain_scanned=?, replaygain_album_gain_scanned=?, bpm=?, musical_key=?, source_type='local', source_id=NULL, source_track_id=NULL, source_path=NULL, is_available=1, availability_reason=NULL, file_created_at=?, file_created_at_scanned=1, scanned_mtime_ms=?, scanned_size=?, modified_at=?
    WHERE path=?
  `, [
    metadata.title, metadata.artist, metadata.artistNamesJson, metadata.album, metadata.albumArtist, metadata.albumArtistNamesJson,
    metadata.duration, metadata.trackNumber, metadata.trackTotal, metadata.discNumber, metadata.discTotal, metadata.year,
    metadata.genre, metadata.genreNamesJson, metadata.artworkHash, metadata.format, metadata.sampleRate,
    metadata.bitDepth, metadata.bitrate, metadata.channels, metadata.codec, metadata.codecProfile, metadata.isAtmosJoc, metadata.isIamf,
    metadata.replayGainTrackDb, metadata.replayGainAlbumDb, replayGainScanned, replayGainScanned,
    metadata.bpm, metadata.musicalKey, fileCreatedAt, fileStat.mtimeMs, fileStat.size, now, trackPath
  ])
}

function normalizeMetadataEditChanges(changes: MetadataEditChanges): MetadataEditChanges {
  const normalized: MetadataEditChanges = {}
  if (changes.title !== undefined) normalized.title = changes.title
  if (changes.artist !== undefined) normalized.artist = changes.artist
  if (changes.album !== undefined) normalized.album = changes.album
  if (changes.albumArtist !== undefined) normalized.albumArtist = changes.albumArtist
  if (changes.genre !== undefined) normalized.genre = changes.genre
  if (changes.year !== undefined) normalized.year = changes.year
  if (changes.trackNumber !== undefined) normalized.trackNumber = changes.trackNumber
  if (changes.discNumber !== undefined) normalized.discNumber = changes.discNumber
  if (changes.artworkPath !== undefined) {
    normalized.artworkPath = changes.artworkPath === null
      ? null
      : normalizeMetadataArtworkPath(changes.artworkPath)
  }
  return normalized
}

function normalizeMetadataEditTrackPaths(trackPaths: string[]): string[] {
  const normalizedPaths = trackPaths
    .map((path) => path.trim())
    .filter((path) => path.length > 0)
  return Array.from(new Set(normalizedPaths))
}

export function getMetadataOverridePaths(): string[] {
  if (!db) return []
  return db.all<{ track_path?: unknown }>('SELECT track_path FROM track_metadata_overrides ORDER BY track_path COLLATE NOCASE')
    .map((row) => String(row.track_path ?? ''))
    .filter((trackPath) => trackPath.length > 0)
}

export async function clearMetadataOverrides(trackPaths: string[]): Promise<{ cleared: number }> {
  if (!db) return { cleared: 0 }
  const normalizedPaths = normalizeMetadataEditTrackPaths(trackPaths)
  if (normalizedPaths.length === 0) return { cleared: 0 }

  const placeholders = normalizedPaths.map(() => '?').join(', ')
  const cleared = db.run(`DELETE FROM track_metadata_overrides WHERE track_path IN (${placeholders})`, normalizedPaths).changes
  if (cleared > 0) rebuildDerivedLibraryState()
  await saveDatabase()
  return { cleared: Number.isFinite(cleared) ? cleared : 0 }
}

export async function saveMetadataEdits(
  request: MetadataEditRequest,
  onProgress?: (current: number, total: number, trackPath: string) => void
): Promise<MetadataEditResult> {
  if (!db) {
    throw new Error('Database not initialized')
  }

  const mode = request.mode
  if (mode !== 'virtual' && mode !== 'file') {
    throw new Error('Invalid metadata save mode.')
  }

  const normalizedPaths = normalizeMetadataEditTrackPaths(request.trackPaths)
  const normalizedChanges = normalizeMetadataEditChanges(request.changes)
  if (normalizedPaths.length === 0) {
    throw new Error('No track paths were provided.')
  }
  if (Object.keys(normalizedChanges).length === 0) {
    throw new Error('No metadata changes were provided.')
  }

  const artworkChange = await resolveMetadataArtworkChange(mode, normalizedChanges)
  const failures: MetadataEditFailure[] = []
  const updatedTrackPaths: string[] = []

  for (let i = 0; i < normalizedPaths.length; i += 1) {
    const trackPath = normalizedPaths[i]
    onProgress?.(i + 1, normalizedPaths.length, trackPath)
    try {
      const snapshot = getEditableTrackSnapshot(trackPath)
      if (!snapshot) {
        throw new Error('Track not found in library.')
      }

      if (mode === 'virtual') {
        const row = buildNextOverrideRow(snapshot, normalizedChanges, artworkChange)
        upsertTrackMetadataOverride(trackPath, row)
      } else {
        const resolvedValues = resolveEditableValuesForSave(snapshot, normalizedChanges)
        await writeTrackMetadataToFile(trackPath, resolvedValues, artworkChange)
        await updateTrackRowFromFileMetadata(trackPath)
        db.run('DELETE FROM track_metadata_overrides WHERE track_path = ?', [trackPath])
      }

      updatedTrackPaths.push(trackPath)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown metadata write failure.'
      failures.push({ trackPath, message })
    }
  }

  if (updatedTrackPaths.length > 0) {
    rebuildDerivedLibraryState()
    await saveDatabase()
  }

  return {
    mode,
    requested: normalizedPaths.length,
    succeeded: updatedTrackPaths.length,
    failed: failures.length,
    updatedTrackPaths,
    failures
  }
}

export interface TrackOverrideSnapshot {
  title: string | null
  artist: string | null
  album: string | null
  album_artist: string | null
  genre: string | null
  year: number | null
  track_number: number | null
  disc_number: number | null
  artwork_hash: string | null
  artwork_cleared: number | null
}

export function getTrackOverrideSnapshots(trackPaths: string[]): Record<string, TrackOverrideSnapshot | null> {
  if (!db) return {}
  const result: Record<string, TrackOverrideSnapshot | null> = {}

  for (const trackPath of trackPaths) {
    const row = db.get<Record<string, unknown>>(
      'SELECT title, artist, album, album_artist, genre, year, track_number, disc_number, artwork_hash, artwork_cleared FROM track_metadata_overrides WHERE track_path = ?',
      [trackPath]
    )
    if (row) {
      result[trackPath] = {
        title: row.title as string | null,
        artist: row.artist as string | null,
        album: row.album as string | null,
        album_artist: row.album_artist as string | null,
        genre: row.genre as string | null,
        year: row.year as number | null,
        track_number: row.track_number as number | null,
        disc_number: row.disc_number as number | null,
        artwork_hash: row.artwork_hash as string | null,
        artwork_cleared: row.artwork_cleared as number | null
      }
    } else {
      result[trackPath] = null
    }
  }

  return result
}

export async function restoreTrackOverrides(overrides: Record<string, TrackOverrideSnapshot | null>): Promise<void> {
  if (!db) return

  for (const [trackPath, row] of Object.entries(overrides)) {
    if (row === null) {
      db.run('DELETE FROM track_metadata_overrides WHERE track_path = ?', [trackPath])
    } else {
      upsertTrackMetadataOverride(trackPath, row)
    }
  }

  if (Object.keys(overrides).length > 0) rebuildDerivedLibraryState()
  await saveDatabase()
}

export function getTrackOverrideFields(trackPaths: string[]): Record<string, string[]> {
  if (!db) return {}
  const result: Record<string, string[]> = {}
  const fieldKeys: Array<keyof EditableTrackSnapshot['base']> = [
    'title', 'artist', 'album', 'albumArtist', 'genre', 'year', 'trackNumber', 'discNumber', 'artworkHash'
  ]

  for (const trackPath of trackPaths) {
    const snapshot = getEditableTrackSnapshot(trackPath)
    if (!snapshot) continue

    const overriddenFields: string[] = []
    for (const field of fieldKeys) {
      if (snapshot.base[field] !== snapshot.effective[field]) {
        overriddenFields.push(field)
      }
    }
    if (overriddenFields.length > 0) {
      result[trackPath] = overriddenFields
    }
  }

  return result
}

// ── Favorites ────────────────────────────────────────────

export function getFavorites(): DbTrack[] {
  return readEffectiveTracks(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${VISIBLE_TRACK_FROM_CLAUSE}
    INNER JOIN favorites f ON f.track_path = t.path
    ORDER BY f.added_at DESC
  `)
}

export function getFavoritePaths(): string[] {
  if (!db) return []
  return db.all<{ track_path?: unknown }>('SELECT track_path FROM favorites')
    .map((row) => (typeof row.track_path === 'string' ? row.track_path : null))
    .filter((trackPath): trackPath is string => trackPath !== null)
}

export async function addFavorite(trackPath: string): Promise<void> {
  if (!db) return
  db.run('INSERT OR IGNORE INTO favorites (track_path, added_at) VALUES (?, ?)', [trackPath, Date.now()])
  clearFavoriteSyncRowsForPaths([trackPath])
  await saveDatabase()
}

export async function addFavoritePaths(
  trackPaths: string[],
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db || trackPaths.length === 0) return 0

  const uniqueTrackPaths = Array.from(new Set(
    trackPaths
      .map((trackPath) => (typeof trackPath === 'string' ? trackPath.trim() : ''))
      .filter((trackPath) => trackPath.length > 0)
  ))
  if (uniqueTrackPaths.length === 0) return 0

  const now = Date.now()
  let inserted = 0
  const insertedTrackPaths: string[] = []
  for (const trackPath of uniqueTrackPaths) {
    const result = db.run('INSERT OR IGNORE INTO favorites (track_path, added_at) VALUES (?, ?)', [trackPath, now])
    if (Number(result.changes) > 0) {
      inserted += 1
      insertedTrackPaths.push(trackPath)
    }
  }
  clearFavoriteSyncRowsForPaths(insertedTrackPaths)

  if (options.persist !== false && inserted > 0) {
    await saveDatabase()
  }
  return inserted
}

export async function syncSubsonicFavoriteTrackIds(
  sourceId: number,
  sourceTrackIds: string[],
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db || sourceTrackIds.length === 0) return 0

  const uniqueSourceTrackIds = Array.from(new Set(
    sourceTrackIds
      .map((sourceTrackId) => (typeof sourceTrackId === 'string' ? sourceTrackId.trim() : ''))
      .filter((sourceTrackId) => sourceTrackId.length > 0)
  ))
  if (uniqueSourceTrackIds.length === 0) return 0

  const trackPaths: string[] = []
  for (let offset = 0; offset < uniqueSourceTrackIds.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = uniqueSourceTrackIds.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.all<{ path?: unknown }>(`
      SELECT path
      FROM tracks
      WHERE source_type = 'subsonic'
        AND source_id = ?
        AND source_track_id IN (${placeholders})
    `, [sourceId, ...chunk])
    for (const row of rows) {
      if (typeof row.path === 'string' && row.path.trim().length > 0) {
        trackPaths.push(row.path)
      }
    }
  }

  return addFavoritePaths(trackPaths, options)
}

export async function removeFavorite(trackPath: string): Promise<void> {
  if (!db) return
  // Record a deletion tombstone so a mobile LAN sync propagates the unfavorite
  // instead of resurrecting it from the peer's copy (phoneSync.ts).
  const syncKey = trackSyncKeyForPath(trackPath)
  if (syncKey) {
    db.run('INSERT OR REPLACE INTO favorite_tombstones (sync_key, deleted_at) VALUES (?, ?)', [syncKey, Date.now()])
    db.run('DELETE FROM favorite_sync_pending WHERE sync_key = ?', [syncKey])
  }
  db.run('DELETE FROM favorites WHERE track_path = ?', [trackPath])
  await saveDatabase()
}

// ── Track Ratings ────────────────────────────────────────

export function getTrackRatingEntries(): TrackRatingEntry[] {
  if (!db) return []
  return db.all<{ track_path?: unknown; rating?: unknown; updated_at?: unknown }>(
    'SELECT track_path, rating, updated_at FROM track_ratings'
  )
    .map((row) => {
      if (typeof row.track_path !== 'string' || row.track_path.length === 0) return null
      const rating = normalizeTrackRating(row.rating)
      if (rating === null) return null
      const updatedAt = typeof row.updated_at === 'number' ? row.updated_at : 0
      return { track_path: row.track_path, rating, updated_at: updatedAt }
    })
    .filter((entry): entry is TrackRatingEntry => entry !== null)
}

export async function setTrackRatingForPaths(
  trackPaths: string[],
  rating: number | null,
  options: { persist?: boolean } = {}
): Promise<number> {
  if (!db || trackPaths.length === 0) return 0

  const uniqueTrackPaths = Array.from(new Set(
    trackPaths
      .map((trackPath) => (typeof trackPath === 'string' ? trackPath.trim() : ''))
      .filter((trackPath) => trackPath.length > 0)
  ))
  if (uniqueTrackPaths.length === 0) return 0

  if (rating !== null && normalizeTrackRating(rating) === null) throw new Error('Rating must be between 0.5 and 5 in half-star steps.')
  const markOverride = db.prepareRun('INSERT OR REPLACE INTO track_rating_overrides (track_path, updated_at) VALUES (?, ?)', { affectsLibrary: false })
  for (const path of uniqueTrackPaths) markOverride([path, Date.now()])

  let changed = 0
  if (rating === null) {
    for (const trackPath of uniqueTrackPaths) {
      const result = db.run('DELETE FROM track_ratings WHERE track_path = ?', [trackPath])
      changed += Number(result.changes) > 0 ? 1 : 0
    }
  } else {
    const normalizedRating = normalizeTrackRating(rating)
    if (normalizedRating === null) {
      throw new Error('Rating must be between 0.5 and 5 in half-star steps.')
    }
    const now = Date.now()
    for (const trackPath of uniqueTrackPaths) {
      db.run(`
        INSERT INTO track_ratings (track_path, rating, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(track_path) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at
      `, [trackPath, normalizedRating, now])
      changed += 1
    }
  }

  if (options.persist !== false) {
    await saveDatabase()
  }
  return changed
}

// Only explicit UI edits enter this path. Imports, provider sync and resets use
// the database-only setter and cannot accidentally acquire file-write behavior.
export async function editTrackRatings(trackPaths: string[], rating: number | null): Promise<RatingEditResult> {
  const result: RatingEditResult = { filesWritten: [], fileFailures: [] }
  await setTrackRatingForPaths(trackPaths, rating)
  if (!db || !ratingPreferences.enabled || !ratingPreferences.writeToFiles) return result
  for (const path of new Set(trackPaths.map(path => path.trim()))) {
    if (!db.get("SELECT 1 FROM tracks WHERE path = ? AND source_type = 'local'", [path])) continue
    try {
      await writeRatingToFile(path, rating === null ? null : normalizeTrackRating(rating), () => {
        const current = db?.get<{ rating: number }>('SELECT rating FROM track_ratings WHERE track_path = ?', [path])
        return ratingPreferences.enabled && ratingPreferences.writeToFiles && (current?.rating ?? null) === (rating === null ? null : normalizeTrackRating(rating))
      })
      result.filesWritten.push(path)
    } catch (error) {
      result.fileFailures.push({ path, message: error instanceof Error ? error.message : 'Could not write the rating.' })
    }
  }
  return result
}

export async function resetAllTrackRatings(): Promise<number> {
  if (!db) return 0
  // Count first: the run() wrapper reports changes: 0 for parameterless
  // statements (they go through exec).
  const cleared = readCount('SELECT COUNT(*) FROM track_ratings')
  db.run('INSERT OR REPLACE INTO track_rating_overrides (track_path, updated_at) SELECT track_path, ? FROM track_ratings', [Date.now()])
  db.run('DELETE FROM track_ratings')
  if (cleared > 0) {
    await saveDatabase()
  }
  return cleared
}

// ── Recently Played ──────────────────────────────────────

interface ListeningSessionRow {
  id: number
  track_id: number | null
  track_path: string
  title: string
  artist: string
  album: string
  album_artist: string | null
  album_identity_key: string
  artwork_hash: string | null
  source_type: string
  started_at: number
  ended_at: number | null
  listened_seconds: number
  qualified_at: number | null
  current_path: string | null
  current_title: string | null
  current_artist: string | null
  current_artist_names_json: string | null
  current_album: string | null
  current_album_artist: string | null
  current_album_artist_names_json: string | null
  current_artwork_hash: string | null
  current_is_available: number | null
}

interface ListeningSegmentRow {
  session_id: number
  started_at: number
  last_observed_at: number
  listened_seconds: number
}

interface ListeningIdentity {
  trackKey: string
  trackPath: string | null
  title: string
  artist: string
  browseArtists: string[]
  album: string
  albumKey: string
  artworkHash: string | null
  available: boolean
}

interface ListeningAggregate {
  listenedSeconds: number
  qualifiedPlays: number
}

function finiteNonNegative(value: unknown): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.max(0, numeric) : 0
}

function finiteTimestamp(value: unknown, fallback: number): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : fallback
}

function writeAppMetaValue(key: string, value: string, updatedAt: number = Date.now()): void {
  if (!db) return
  db.run(
    `INSERT INTO app_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, updatedAt]
  )
}

export function ensureInstallId(): string {
  const existing = getAppMeta(INSTALL_ID_META_KEY)?.trim()
  if (existing) return existing
  const installId = randomUUID()
  writeAppMetaValue(INSTALL_ID_META_KEY, installId)
  return installId
}

function ensureListeningHistoryGeneration(): string {
  const existing = getAppMeta(LISTENING_HISTORY_GENERATION_META_KEY)?.trim()
  if (existing) return existing
  const generation = randomUUID()
  writeAppMetaValue(LISTENING_HISTORY_GENERATION_META_KEY, generation)
  return generation
}

function readListeningHistoryStartedAt(): number | null {
  const raw = getAppMeta(LISTENING_HISTORY_STARTED_AT_META_KEY)
  if (!raw) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

export function getListeningHistoryStatus(): ListeningHistoryStatus {
  return {
    generation: ensureListeningHistoryGeneration(),
    startedAt: readListeningHistoryStartedAt()
  }
}

/**
 * Seeds the per-origin breakdown from the counts a library already had. Everything recorded
 * before this table existed necessarily came from this install, so it all lands under the
 * local origin. Runs once — the flag matters because a later import writes foreign origin
 * rows, and re-running would fold those into the local total.
 */
function backfillTrackPlayOrigins(): void {
  if (!db) return
  if (getAppMeta(PLAY_ORIGIN_BACKFILL_META_KEY)) return

  const installId = ensureInstallId()
  db.run(`
    INSERT INTO track_play_origins (track_path, origin_id, play_count, last_played_at)
    SELECT path, ?, play_count, last_played_at
    FROM tracks
    WHERE play_count > 0 OR last_played_at IS NOT NULL
    ON CONFLICT(track_path, origin_id) DO UPDATE SET
      play_count = MAX(track_play_origins.play_count, excluded.play_count),
      last_played_at = CASE
        WHEN excluded.last_played_at IS NULL THEN track_play_origins.last_played_at
        WHEN track_play_origins.last_played_at IS NULL THEN excluded.last_played_at
        ELSE MAX(track_play_origins.last_played_at, excluded.last_played_at)
      END
  `, [installId])
  writeAppMetaValue(PLAY_ORIGIN_BACKFILL_META_KEY, '1')
}

/** Records one local play against this install's origin row. */
function recordLocalPlayOrigin(trackPath: string, playedAt: number): void {
  if (!db) return
  db.run(`
    INSERT INTO track_play_origins (track_path, origin_id, play_count, last_played_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(track_path, origin_id) DO UPDATE SET
      play_count = track_play_origins.play_count + 1,
      last_played_at = MAX(COALESCE(track_play_origins.last_played_at, 0), excluded.last_played_at)
  `, [trackPath, ensureInstallId(), playedAt])
}

function qualifyListeningSession(track: DbTrack, sourcePlaylistId: number | null, qualifiedAt: number): void {
  if (!db) return
  db.run(
    'UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE id = ?',
    [qualifiedAt, track.id],
    { keepsTrackSnapshot: true }
  )
  recordLocalPlayOrigin(track.path, qualifiedAt)
  db.run('INSERT INTO recently_played (track_path, played_at) VALUES (?, ?)', [track.path, qualifiedAt])
  db.run(`
    DELETE FROM recently_played WHERE id NOT IN (
      SELECT id FROM recently_played ORDER BY played_at DESC LIMIT 200
    )
  `)
  if (sourcePlaylistId !== null) {
    db.run('UPDATE playlists SET last_played_at = ? WHERE id = ?', [qualifiedAt, sourcePlaylistId])
  }
}

const LISTENING_QUALIFICATION_SECONDS = 15
const SHORT_TRACK_COMPLETION_TOLERANCE_SECONDS = 0.5
const SHORT_TRACK_COMPLETION_TOLERANCE_RATIO = 0.1

function listeningSessionQualifies(
  checkpoint: ListeningSessionCheckpoint,
  session: { listened_seconds: number; duration_seconds: number }
): boolean {
  if (session.duration_seconds > 0 && session.duration_seconds < LISTENING_QUALIFICATION_SECONDS) {
    if (checkpoint.finalizeSession !== true || checkpoint.completedNaturally !== true) return false

    const toleranceSeconds = Math.min(
      SHORT_TRACK_COMPLETION_TOLERANCE_SECONDS,
      session.duration_seconds * SHORT_TRACK_COMPLETION_TOLERANCE_RATIO
    )
    return session.listened_seconds >= session.duration_seconds - toleranceSeconds
  }

  return session.listened_seconds >= LISTENING_QUALIFICATION_SECONDS
}

export async function checkpointListeningSession(
  checkpoint: ListeningSessionCheckpoint
): Promise<ListeningSessionCheckpointResult> {
  const status = getListeningHistoryStatus()
  if (!db || checkpoint.generation !== status.generation) {
    return { accepted: false, qualifiedNow: false, status }
  }

  const sessionKey = typeof checkpoint.sessionKey === 'string' ? checkpoint.sessionKey.trim() : ''
  const segmentKey = typeof checkpoint.segmentKey === 'string' ? checkpoint.segmentKey.trim() : ''
  const trackPath = typeof checkpoint.trackPath === 'string' ? checkpoint.trackPath.trim() : ''
  if (!sessionKey || !segmentKey || !trackPath) {
    return { accepted: false, qualifiedNow: false, status }
  }

  const track = getTrackByPath(trackPath)
  if (!track) {
    return { accepted: false, qualifiedNow: false, status }
  }

  const now = Date.now()
  const observedAt = finiteTimestamp(checkpoint.observedAt, now)
  const sessionStartedAt = Math.min(observedAt, finiteTimestamp(checkpoint.sessionStartedAt, observedAt))
  const segmentStartedAt = Math.min(observedAt, finiteTimestamp(checkpoint.segmentStartedAt, observedAt))
  const sessionListenedSeconds = finiteNonNegative(checkpoint.sessionListenedSeconds)
  const segmentListenedSeconds = Math.min(
    sessionListenedSeconds,
    finiteNonNegative(checkpoint.segmentListenedSeconds)
  )
  const durationSeconds = finiteNonNegative(checkpoint.trackDurationSeconds || track.duration)
  const sourcePlaylistId = Number.isInteger(checkpoint.sourcePlaylistId) && Number(checkpoint.sourcePlaylistId) > 0
    && db.get('SELECT id FROM playlists WHERE id = ?', [checkpoint.sourcePlaylistId])
    ? Number(checkpoint.sourcePlaylistId)
    : null
  const sessionEndedAt = checkpoint.finalizeSession ? observedAt : null
  const segmentEndedAt = checkpoint.finalizeSegment || checkpoint.finalizeSession ? observedAt : null
  let qualifiedNow = false

  beginLibraryWriteTransaction()
  try {
    if (sessionListenedSeconds > 0 && readListeningHistoryStartedAt() === null) {
      writeAppMetaValue(LISTENING_HISTORY_STARTED_AT_META_KEY, String(segmentStartedAt), observedAt)
    }

    db.run(
      `INSERT INTO listening_sessions (
         generation, session_key, track_id, track_path, title, artist, album, album_artist,
         album_identity_key, artwork_hash, source_type, duration_seconds, source_playlist_id,
         started_at, ended_at, listened_seconds, qualified_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(generation, session_key) DO UPDATE SET
         track_id = excluded.track_id,
         duration_seconds = MAX(listening_sessions.duration_seconds, excluded.duration_seconds),
         source_playlist_id = COALESCE(listening_sessions.source_playlist_id, excluded.source_playlist_id),
         ended_at = CASE
           WHEN excluded.ended_at IS NULL THEN listening_sessions.ended_at
           WHEN listening_sessions.ended_at IS NULL THEN excluded.ended_at
           ELSE MAX(listening_sessions.ended_at, excluded.ended_at)
         END,
         listened_seconds = MAX(listening_sessions.listened_seconds, excluded.listened_seconds)`,
      [
        status.generation,
        sessionKey,
        track.id,
        track.path,
        track.title,
        track.artist,
        track.album,
        track.album_artist,
        track.album_identity_key ?? `${normalizeKey(track.album_artist ?? track.artist)}\u0000${normalizeKey(track.album)}`,
        track.artwork_hash,
        track.source_type,
        durationSeconds,
        sourcePlaylistId,
        sessionStartedAt,
        sessionEndedAt,
        sessionListenedSeconds
      ]
    )

    const session = db.get<{ id: number; qualified_at: number | null; listened_seconds: number; duration_seconds: number }>(
      'SELECT id, qualified_at, listened_seconds, duration_seconds FROM listening_sessions WHERE generation = ? AND session_key = ?',
      [status.generation, sessionKey]
    )
    if (!session) throw new Error('Failed to persist listening session.')

    db.run(
      `INSERT INTO listening_segments (
         session_id, segment_key, started_at, last_observed_at, ended_at, listened_seconds
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, segment_key) DO UPDATE SET
         last_observed_at = MAX(listening_segments.last_observed_at, excluded.last_observed_at),
         ended_at = CASE
           WHEN excluded.ended_at IS NULL THEN listening_segments.ended_at
           WHEN listening_segments.ended_at IS NULL THEN excluded.ended_at
           ELSE MAX(listening_segments.ended_at, excluded.ended_at)
         END,
         listened_seconds = MAX(listening_segments.listened_seconds, excluded.listened_seconds)`,
      [session.id, segmentKey, segmentStartedAt, observedAt, segmentEndedAt, segmentListenedSeconds]
    )

    if (
      checkpoint.qualificationEligible !== false
      && session.qualified_at === null
      && listeningSessionQualifies(checkpoint, session)
    ) {
      const qualification = db.run(
        'UPDATE listening_sessions SET qualified_at = ? WHERE id = ? AND qualified_at IS NULL',
        [observedAt, session.id]
      )
      if (qualification.changes > 0) {
        qualifiedNow = true
        qualifyListeningSession(track, sourcePlaylistId, observedAt)
        // Missing source metadata from older clients is only trustworthy for playlists.
        let source = normalizePlaybackSourceContext(checkpoint.sourceContext === undefined
          ? (sourcePlaylistId !== null ? { type: 'playlist', playlistId: sourcePlaylistId } : null)
          : checkpoint.sourceContext)
        if (source?.type === 'track' && source.trackPath !== track.path) source = null
        if (source?.type === 'album') {
          source = { ...source, identityKey: track.album_identity_key ?? source.identityKey }
        }
        if (source) upsertHomePlaybackSource(source, track.id, observedAt)
      }
    }

    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }

  await saveDatabase()
  return {
    accepted: true,
    qualifiedNow,
    status: getListeningHistoryStatus()
  }
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function addLocalDays(timestamp: number, days: number): number {
  const date = new Date(timestamp)
  date.setDate(date.getDate() + days)
  return date.getTime()
}

function addLocalMonths(timestamp: number, months: number): number {
  const date = new Date(timestamp)
  date.setMonth(date.getMonth() + months)
  return date.getTime()
}

function startOfLocalMonth(timestamp: number): number {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime()
}

const shortBucketDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const monthBucketDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' })

function normalizeListeningStatsRange(value: unknown): ListeningStatsRange {
  return value === '7d' || value === '1y' || value === 'all' ? value : '30d'
}

function normalizeListeningStatsRankingMetric(value: unknown): ListeningStatsRankingMetric {
  return value === 'time' ? 'time' : 'plays'
}

function getListeningStatsRangeStart(range: ListeningStatsRange, now: number, baseline: number | null): number | null {
  if (range === 'all') return baseline
  const today = startOfLocalDay(now)
  if (range === '7d') return addLocalDays(today, -6)
  if (range === '1y') return addLocalDays(today, -364)
  return addLocalDays(today, -29)
}

function buildListeningActivityBuckets(
  range: ListeningStatsRange,
  rangeStartAt: number | null,
  now: number
): { granularity: ListeningStatsBucketGranularity; buckets: ListeningStatsActivityBucket[] } {
  if (rangeStartAt === null) {
    return { granularity: range === 'all' ? 'month' : range === '1y' ? 'week' : 'day', buckets: [] }
  }

  const buckets: ListeningStatsActivityBucket[] = []
  if (range === '7d' || range === '30d') {
    let cursor = startOfLocalDay(rangeStartAt)
    while (cursor <= now) {
      const endAt = addLocalDays(cursor, 1)
      buckets.push({
        startAt: cursor,
        endAt,
        label: shortBucketDateFormatter.format(cursor),
        listenedSeconds: 0,
        qualifiedPlays: 0
      })
      cursor = endAt
    }
    return { granularity: 'day', buckets }
  }

  if (range === '1y') {
    let cursor = startOfLocalDay(rangeStartAt)
    while (cursor <= now) {
      const endAt = addLocalDays(cursor, 7)
      buckets.push({
        startAt: cursor,
        endAt,
        label: shortBucketDateFormatter.format(cursor),
        listenedSeconds: 0,
        qualifiedPlays: 0
      })
      cursor = endAt
    }
    return { granularity: 'week', buckets }
  }

  let cursor = startOfLocalMonth(rangeStartAt)
  while (cursor <= now) {
    const endAt = addLocalMonths(cursor, 1)
    buckets.push({
      startAt: cursor,
      endAt,
      label: monthBucketDateFormatter.format(cursor),
      listenedSeconds: 0,
      qualifiedPlays: 0
    })
    cursor = endAt
  }
  return { granularity: 'month', buckets }
}

function getSegmentOverlapSeconds(
  segment: ListeningSegmentRow,
  startAt: number,
  endAt: number
): number {
  const segmentStart = Number(segment.started_at)
  const segmentEnd = Math.max(segmentStart, Number(segment.last_observed_at))
  const listenedSeconds = finiteNonNegative(segment.listened_seconds)
  if (listenedSeconds <= 0 || segmentEnd <= startAt || segmentStart >= endAt) return 0

  const wallDurationMs = segmentEnd - segmentStart
  if (wallDurationMs <= 0) {
    return segmentStart >= startAt && segmentStart < endAt ? listenedSeconds : 0
  }
  const overlapMs = Math.max(0, Math.min(segmentEnd, endAt) - Math.max(segmentStart, startAt))
  return listenedSeconds * Math.min(1, overlapMs / wallDurationMs)
}

function resolveListeningIdentity(
  session: ListeningSessionRow,
  artistBrowseMode: ArtistBrowseMode
): ListeningIdentity {
  const available = session.current_path !== null && session.current_is_available === 1
  const title = session.current_title?.trim() || session.title
  const artist = session.current_artist?.trim() || session.artist
  const album = session.current_album?.trim() || session.album
  const currentAlbumArtist = session.current_album_artist?.trim() || session.album_artist?.trim() || null
  const albumArtist = currentAlbumArtist || artist
  const artistTrack = {
    path: session.current_path ?? '',
    artist,
    album_artist: currentAlbumArtist,
    artist_names_json: session.current_artist_names_json,
    album_artist_names_json: session.current_album_artist_names_json
  }
  const browseArtists = artistBrowseMode === 'strict'
    ? [resolveStrictBrowseArtist(artistTrack)]
    : getCanonicalArtistIndexNames(artistTrack)
  const snapshotKey = `${normalizeKey(session.artist)}\u0000${normalizeKey(session.album)}\u0000${normalizeKey(session.title)}`
  return {
    trackKey: session.track_id !== null ? `track:${session.track_id}` : `snapshot:${snapshotKey}`,
    trackPath: available ? session.current_path : null,
    title,
    artist,
    browseArtists,
    album,
    albumKey: session.album_identity_key || `${normalizeKey(albumArtist)}\u0000${normalizeKey(album)}`,
    artworkHash: session.current_artwork_hash?.trim() || session.artwork_hash,
    available
  }
}

function compareListeningAggregate(
  left: ListeningAggregate & { label: string },
  right: ListeningAggregate & { label: string },
  metric: ListeningStatsRankingMetric
): number {
  const primary = metric === 'time'
    ? right.listenedSeconds - left.listenedSeconds
    : right.qualifiedPlays - left.qualifiedPlays
  if (primary !== 0) return primary
  const secondary = metric === 'time'
    ? right.qualifiedPlays - left.qualifiedPlays
    : right.listenedSeconds - left.listenedSeconds
  if (secondary !== 0) return secondary
  return compareBaseLocaleText(left.label, right.label)
}

export function getListeningStatsDashboard(query: ListeningStatsQuery): ListeningStatsDashboard {
  const status = getListeningHistoryStatus()
  const range = normalizeListeningStatsRange(query?.range)
  const rankingMetric = normalizeListeningStatsRankingMetric(query?.rankingMetric)
  const artistBrowseMode = normalizeArtistBrowseMode(query?.artistBrowseMode)
  const now = finiteTimestamp(query?.now, Date.now())
  const rangeStartAt = getListeningStatsRangeStart(range, now, status.startedAt)
  const bucketResult = buildListeningActivityBuckets(range, rangeStartAt, now)
  const empty: ListeningStatsDashboard = {
    status,
    range,
    rankingMetric,
    rangeStartAt,
    rangeEndAt: now,
    granularity: bucketResult.granularity,
    summary: { listenedSeconds: 0, qualifiedPlays: 0, tracksPlayed: 0, activeDays: 0 },
    activity: bucketResult.buckets,
    topTracks: [],
    topArtists: [],
    topAlbums: []
  }
  if (!db || rangeStartAt === null) return empty

  const sessions = db.all<ListeningSessionRow>(`
    SELECT
      s.id,
      s.track_id,
      s.track_path,
      s.title,
      s.artist,
      s.album,
      s.album_artist,
      s.album_identity_key,
      s.artwork_hash,
      s.source_type,
      s.started_at,
      s.ended_at,
      s.listened_seconds,
      s.qualified_at,
      t.path AS current_path,
      COALESCE(o.title, t.title) AS current_title,
      COALESCE(o.artist, t.artist) AS current_artist,
      CASE
        WHEN o.artist IS NULL THEN t.artist_names_json
        ELSE NULL
      END AS current_artist_names_json,
      COALESCE(o.album, t.album) AS current_album,
      COALESCE(o.album_artist, t.album_artist) AS current_album_artist,
      CASE
        WHEN o.album_artist IS NULL THEN t.album_artist_names_json
        ELSE NULL
      END AS current_album_artist_names_json,
      CASE WHEN o.artwork_cleared = 1 THEN NULL ELSE COALESCE(o.artwork_hash, t.artwork_hash) END AS current_artwork_hash,
      t.is_available AS current_is_available
    FROM listening_sessions s
    LEFT JOIN tracks t ON t.id = s.track_id
    LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
    WHERE s.generation = ?
      AND (
        (s.started_at <= ? AND COALESCE(s.ended_at, ?) >= ?)
        OR (s.qualified_at >= ? AND s.qualified_at <= ?)
      )
  `, [status.generation, now, now, rangeStartAt, rangeStartAt, now])
  if (sessions.length === 0) return empty

  const sessionIds = sessions.map((session) => session.id)
  const segments: ListeningSegmentRow[] = []
  for (let offset = 0; offset < sessionIds.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = sessionIds.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    segments.push(...db.all<ListeningSegmentRow>(`
      SELECT session_id, started_at, last_observed_at, listened_seconds
      FROM listening_segments
      WHERE session_id IN (${placeholders})
        AND last_observed_at >= ?
        AND started_at <= ?
    `, [...chunk, rangeStartAt, now]))
  }

  const sessionsById = new Map(sessions.map((session) => [session.id, session]))
  const trackAggregates = new Map<string, ListeningStatsRankedTrack>()
  const artistAggregates = new Map<string, ListeningStatsRankedArtist>()
  const albumAggregates = new Map<string, ListeningStatsRankedAlbum>()
  const tracksPlayed = new Set<string>()
  const activeDays = new Set<number>()
  let listenedSeconds = 0
  let qualifiedPlays = 0

  const ensureAggregates = (identity: ListeningIdentity) => {
    let track = trackAggregates.get(identity.trackKey)
    if (!track) {
      track = {
        key: identity.trackKey,
        trackPath: identity.trackPath,
        title: identity.title,
        artist: identity.artist,
        album: identity.album,
        artworkHash: identity.artworkHash,
        listenedSeconds: 0,
        qualifiedPlays: 0,
        available: identity.available
      }
      trackAggregates.set(identity.trackKey, track)
    }

    const artists: ListeningStatsRankedArtist[] = []
    for (const browseArtist of identity.browseArtists) {
      const artistKey = normalizeKey(browseArtist) || browseArtist
      let artist = artistAggregates.get(artistKey)
      if (!artist) {
        artist = {
          key: artistKey,
          artist: browseArtist,
          artworkHash: identity.artworkHash,
          listenedSeconds: 0,
          qualifiedPlays: 0,
          available: identity.available
        }
        artistAggregates.set(artistKey, artist)
      } else {
        artist.available ||= identity.available
        artist.artworkHash ||= identity.artworkHash
      }
      artists.push(artist)
    }

    let album = albumAggregates.get(identity.albumKey)
    if (!album) {
      album = {
        key: identity.albumKey,
        album: identity.album,
        artist: identity.artist,
        artworkHash: identity.artworkHash,
        listenedSeconds: 0,
        qualifiedPlays: 0,
        available: identity.available
      }
      albumAggregates.set(identity.albumKey, album)
    } else {
      album.available ||= identity.available
      album.artworkHash ||= identity.artworkHash
    }
    return { track, artists, album }
  }

  for (const segment of segments) {
    const session = sessionsById.get(segment.session_id)
    if (!session) continue
    const overlapSeconds = getSegmentOverlapSeconds(segment, rangeStartAt, now + 1)
    if (overlapSeconds <= 0) continue
    const identity = resolveListeningIdentity(session, artistBrowseMode)
    const aggregates = ensureAggregates(identity)
    aggregates.track.listenedSeconds += overlapSeconds
    for (const artist of aggregates.artists) {
      artist.listenedSeconds += overlapSeconds
    }
    aggregates.album.listenedSeconds += overlapSeconds
    tracksPlayed.add(identity.trackKey)
    listenedSeconds += overlapSeconds

    for (const bucket of bucketResult.buckets) {
      bucket.listenedSeconds += getSegmentOverlapSeconds(segment, bucket.startAt, Math.min(bucket.endAt, now + 1))
    }
    let dayCursor = startOfLocalDay(Math.max(segment.started_at, rangeStartAt))
    const dayEnd = Math.min(segment.last_observed_at, now)
    while (dayCursor <= dayEnd) {
      const nextDay = addLocalDays(dayCursor, 1)
      if (getSegmentOverlapSeconds(segment, dayCursor, nextDay) > 0) activeDays.add(dayCursor)
      dayCursor = nextDay
    }
  }

  for (const session of sessions) {
    if (session.qualified_at === null || session.qualified_at < rangeStartAt || session.qualified_at > now) continue
    const identity = resolveListeningIdentity(session, artistBrowseMode)
    const aggregates = ensureAggregates(identity)
    aggregates.track.qualifiedPlays += 1
    for (const artist of aggregates.artists) {
      artist.qualifiedPlays += 1
    }
    aggregates.album.qualifiedPlays += 1
    qualifiedPlays += 1
    const bucket = bucketResult.buckets.find((candidate) => (
      session.qualified_at !== null
      && session.qualified_at >= candidate.startAt
      && session.qualified_at < candidate.endAt
    ))
    if (bucket) bucket.qualifiedPlays += 1
  }

  const topTracks = Array.from(trackAggregates.values())
    .sort((left, right) => compareListeningAggregate(
      { ...left, label: `${left.title}\u0000${left.artist}` },
      { ...right, label: `${right.title}\u0000${right.artist}` },
      rankingMetric
    ))
    .slice(0, LISTENING_STATS_TOP_LIMIT)
  const topArtists = Array.from(artistAggregates.values())
    .sort((left, right) => compareListeningAggregate(
      { ...left, label: left.artist },
      { ...right, label: right.artist },
      rankingMetric
    ))
    .slice(0, LISTENING_STATS_TOP_LIMIT)
  const topAlbums = Array.from(albumAggregates.values())
    .sort((left, right) => compareListeningAggregate(
      { ...left, label: `${left.album}\u0000${left.artist}` },
      { ...right, label: `${right.album}\u0000${right.artist}` },
      rankingMetric
    ))
    .slice(0, LISTENING_STATS_TOP_LIMIT)

  return {
    ...empty,
    summary: {
      listenedSeconds,
      qualifiedPlays,
      tracksPlayed: tracksPlayed.size,
      activeDays: activeDays.size
    },
    activity: bucketResult.buckets,
    topTracks,
    topArtists,
    topAlbums
  }
}

export async function clearDetailedListeningHistory(): Promise<ListeningHistoryStatus> {
  if (!db) return { generation: randomUUID(), startedAt: null }
  const generation = randomUUID()
  beginLibraryWriteTransaction()
  try {
    db.run('DELETE FROM listening_segments')
    db.run('DELETE FROM listening_sessions')
    db.run('DELETE FROM app_meta WHERE key = ?', [LISTENING_HISTORY_STARTED_AT_META_KEY])
    writeAppMetaValue(LISTENING_HISTORY_GENERATION_META_KEY, generation)
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }
  await saveDatabase()
  return { generation, startedAt: null }
}

// ── Listening stats transfer ─────────────────────────────
//
// Serializes play counts, ratings, favorites and detailed listening history so they can
// ride inside the settings transfer file, and merges them back on another install. Track
// paths never match across machines, so every row travels with its metadata identity and
// is re-resolved locally through the same matcher playlist import uses.
//
// Import is merge-only: the larger value always wins, so a mistaken import can never
// destroy local stats. See shared/stats/statsTransfer.ts for the wire format.

/**
 * A backstop against pathological data rather than a real ceiling: settings exports have
 * their own generous write limit, and at roughly 300 bytes per session this is far more
 * history than continuous listening could produce in a lifetime.
 */
export const DEFAULT_LISTENING_HISTORY_EXPORT_MAX_SESSIONS = 500_000

export function getListeningStatsTransferAvailability(): ListeningStatsTransferAvailability {
  if (!db) return { hasHistory: false, sessionCount: 0 }
  const generation = ensureListeningHistoryGeneration()
  const row = db.get<{ count?: unknown }>(
    'SELECT COUNT(*) AS count FROM listening_sessions WHERE generation = ?',
    [generation]
  )
  const sessionCount = Number(row?.count) || 0
  return { hasHistory: sessionCount > 0, sessionCount }
}

export function exportListeningStatsTransfer(
  request: ListeningStatsExportRequest = {}
): ListeningStatsExportBundle {
  const emptyCounts: ListeningCountsPayload = {
    v: LISTENING_STATS_TRANSFER_VERSION,
    tracks: [],
    origins: [],
    plays: [],
    ratings: [],
    favorites: []
  }
  if (!db) {
    return {
      counts: {
        encoded: encodeListeningCountsPayload(emptyCounts),
        trackCount: 0,
        playCount: 0,
        ratingCount: 0,
        favoriteCount: 0
      },
      history: null
    }
  }

  const countsDictionary = createStatsTransferTrackDictionary()
  const plays: StatsTransferPlayTuple[] = []
  const ratings: StatsTransferRatingTuple[] = []
  const favorites: StatsTransferFavoriteTuple[] = []

  // Exported per originating install, not as a single total, so the receiving library can
  // add this machine's plays to its own without either side being counted twice.
  const originIds: string[] = []
  const originIndexById = new Map<string, number>()
  const originIndexOf = (originId: string): number => {
    const existing = originIndexById.get(originId)
    if (existing !== undefined) return existing
    const index = originIds.length
    originIds.push(originId)
    originIndexById.set(originId, index)
    return index
  }

  for (const row of db.all<Record<string, unknown>>(`
    SELECT o.track_path AS path, o.origin_id, o.play_count, o.last_played_at,
           t.title, t.artist, t.album, t.album_artist
    FROM ${PLAY_ORIGIN_TABLE} o
    LEFT JOIN tracks t ON t.path = o.track_path
    WHERE o.play_count > 0 OR o.last_played_at IS NOT NULL
  `)) {
    const path = typeof row.path === 'string' ? row.path : ''
    const originId = typeof row.origin_id === 'string' ? row.origin_id : ''
    if (!path || !originId) continue
    const lastPlayedAt = row.last_played_at === null ? null : Number(row.last_played_at) || null
    plays.push([
      countsDictionary.indexOf(identityFromRow(row)),
      originIndexOf(originId),
      Math.max(0, Math.trunc(Number(row.play_count) || 0)),
      lastPlayedAt
    ])
  }

  // LEFT JOIN, not INNER: track_ratings and favorites deliberately have no foreign key and
  // no delete trigger so they survive a remote resync, which means they legitimately hold
  // paths with no track row. Those export with path-only identity and re-match on the same
  // machine via the exact-path fast path.
  for (const row of db.all<Record<string, unknown>>(`
    SELECT r.track_path AS path, r.rating, r.updated_at,
           t.title, t.artist, t.album, t.album_artist
    FROM track_ratings r
    LEFT JOIN tracks t ON t.path = r.track_path
  `)) {
    const path = typeof row.path === 'string' ? row.path : ''
    if (!path) continue
    const rating = normalizeTrackRating(row.rating)
    if (rating === null) continue
    ratings.push([countsDictionary.indexOf(identityFromRow(row)), rating, Number(row.updated_at) || 0])
  }

  for (const row of db.all<Record<string, unknown>>(`
    SELECT f.track_path AS path, f.added_at,
           t.title, t.artist, t.album, t.album_artist
    FROM favorites f
    LEFT JOIN tracks t ON t.path = f.track_path
  `)) {
    const path = typeof row.path === 'string' ? row.path : ''
    if (!path) continue
    favorites.push([countsDictionary.indexOf(identityFromRow(row)), Number(row.added_at) || 0])
  }

  const counts: ListeningCountsPayload = {
    v: LISTENING_STATS_TRANSFER_VERSION,
    tracks: countsDictionary.tuples(),
    origins: originIds,
    plays,
    ratings,
    favorites
  }

  const bundle: ListeningStatsExportBundle = {
    counts: {
      encoded: encodeListeningCountsPayload(counts),
      trackCount: countsDictionary.size(),
      playCount: plays.length,
      ratingCount: ratings.length,
      favoriteCount: favorites.length
    },
    history: null
  }

  if (request.includeHistory !== true) return bundle

  const generation = ensureListeningHistoryGeneration()
  const maxSessions = Number.isFinite(Number(request.maxSessions)) && Number(request.maxSessions) > 0
    ? Math.trunc(Number(request.maxSessions))
    : DEFAULT_LISTENING_HISTORY_EXPORT_MAX_SESSIONS
  const sessionsTotal = Number(db.get<{ count?: unknown }>(
    'SELECT COUNT(*) AS count FROM listening_sessions WHERE generation = ?',
    [generation]
  )?.count) || 0

  const historyDictionary = createStatsTransferTrackDictionary()
  const sessions: StatsTransferSessionTuple[] = []
  const sessionIndexById = new Map<number, number>()

  for (const row of db.all<Record<string, unknown>>(`
    SELECT id, session_key, track_path, title, artist, album, album_artist,
           source_type, duration_seconds, started_at, ended_at, listened_seconds, qualified_at
    FROM listening_sessions
    WHERE generation = ?
    ORDER BY started_at DESC, id DESC
    LIMIT ?
  `, [generation, maxSessions])) {
    const sessionId = Number(row.id)
    const sessionKey = typeof row.session_key === 'string' ? row.session_key : ''
    if (!Number.isInteger(sessionId) || !sessionKey) continue

    sessionIndexById.set(sessionId, sessions.length)
    sessions.push([
      historyDictionary.indexOf({
        ...trackPathHashes(typeof row.track_path === 'string' ? row.track_path : ''),
        title: typeof row.title === 'string' ? row.title : '',
        artist: typeof row.artist === 'string' ? row.artist : '',
        album: typeof row.album === 'string' ? row.album : '',
        albumArtist: typeof row.album_artist === 'string' ? row.album_artist : ''
      }),
      sessionKey,
      typeof row.source_type === 'string' ? row.source_type : 'local',
      finiteNonNegative(row.duration_seconds),
      Number(row.started_at) || 0,
      row.ended_at === null ? null : Number(row.ended_at) || null,
      finiteNonNegative(row.listened_seconds),
      row.qualified_at === null ? null : Number(row.qualified_at) || null
    ])
  }

  const segments: StatsTransferSegmentTuple[] = []
  const sessionIds = Array.from(sessionIndexById.keys())
  for (let offset = 0; offset < sessionIds.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = sessionIds.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(', ')
    for (const row of db.all<Record<string, unknown>>(`
      SELECT session_id, segment_key, started_at, last_observed_at, ended_at, listened_seconds
      FROM listening_segments
      WHERE session_id IN (${placeholders})
    `, chunk)) {
      const sessionIndex = sessionIndexById.get(Number(row.session_id))
      const segmentKey = typeof row.segment_key === 'string' ? row.segment_key : ''
      if (sessionIndex === undefined || !segmentKey) continue
      segments.push([
        sessionIndex,
        segmentKey,
        Number(row.started_at) || 0,
        Number(row.last_observed_at) || 0,
        row.ended_at === null ? null : Number(row.ended_at) || null,
        finiteNonNegative(row.listened_seconds)
      ])
    }
  }

  bundle.history = {
    encoded: encodeListeningHistoryPayload({
      v: LISTENING_STATS_TRANSFER_VERSION,
      historyStartedAt: readListeningHistoryStartedAt(),
      sessionsTotal,
      truncated: sessionsTotal > sessions.length,
      tracks: historyDictionary.tuples(),
      sessions,
      segments
    }),
    sessionCount: sessions.length,
    segmentCount: segments.length,
    sessionsTotal,
    truncated: sessionsTotal > sessions.length
  }

  return bundle
}

/**
 * A short digest of a track path, for same-machine matching without disclosing the path.
 * Truncated to 16 hex chars: collisions within one library are negligible, and a miss just
 * falls through to the metadata tiers, which is what a different machine does anyway.
 */
function hashTrackPathForTransfer(trackPath: string): string {
  if (!trackPath) return ''
  return createHash('sha256').update(trackPath).digest('hex').slice(0, 16)
}

function trackPathHashes(trackPath: string): { pathHash: string; pathFoldHash: string } {
  const normalized = trackPath ? normalizePlaylistPathForLookup(trackPath) : ''
  if (!normalized) return { pathHash: '', pathFoldHash: '' }
  return {
    pathHash: hashTrackPathForTransfer(normalized),
    pathFoldHash: hashTrackPathForTransfer(normalized.toLocaleLowerCase())
  }
}

function identityFromRow(row: Record<string, unknown>): StatsTransferTrackIdentity {
  const path = typeof row.path === 'string' ? row.path : ''
  return {
    ...trackPathHashes(path),
    title: typeof row.title === 'string' ? row.title : '',
    artist: typeof row.artist === 'string' ? row.artist : '',
    album: typeof row.album === 'string' ? row.album : '',
    albumArtist: typeof row.album_artist === 'string' ? row.album_artist : ''
  }
}

// Joins the fields of a track tuple into one comparable identity key.
const STATS_TRANSFER_IDENTITY_SEPARATOR = '\u001f'

interface StatsTransferResolution {
  trackPath: string | null
  ambiguous: boolean
}

interface StatsTransferResolver {
  resolve: (tuple: StatsTransferTrackTuple) => StatsTransferResolution
  /** Every distinct identity resolved so far, for the import summary. */
  resolutions: () => StatsTransferResolution[]
  rowByPath: Map<string, DbTrackRow>
  albumIdentityKeyByPath: ReadonlyMap<string, string>
}

/**
 * One full-table read feeding the metadata matcher, a path lookup, and the album identity
 * keys. `createTrackMetadataMatcher()` would do the same work but force a second read.
 */
function buildStatsTransferTrackResolver(): StatsTransferResolver {
  const rows = readAllTrackRowsUnordered()
  const lookup = buildPlaylistImportLookupIndex(rows)
  const rowByPath = new Map<string, DbTrackRow>()
  // Local path digests, so a file exported from this same install matches exactly. A file
  // from another machine misses here by definition and resolves on metadata instead.
  const pathByHash = new Map<string, string>()
  const pathByFoldHash = new Map<string, string | null>()
  for (const row of rows) {
    rowByPath.set(row.path, row)
    const { pathHash, pathFoldHash } = trackPathHashes(row.path)
    if (pathHash) pathByHash.set(pathHash, row.path)
    if (pathFoldHash) {
      // null marks an ambiguous digest, mirroring buildPlaylistImportLookupIndex: on a
      // case-sensitive filesystem two files can differ only in case.
      pathByFoldHash.set(pathFoldHash, pathByFoldHash.has(pathFoldHash) ? null : row.path)
    }
  }

  const cache = new Map<StatsTransferTrackTuple, StatsTransferResolution>()

  return {
    rowByPath,
    albumIdentityKeyByPath: buildAlbumIdentityKeysByPath(rows),
    resolutions() {
      // Deduped by identity, not by tuple object: the counts and history payloads carry
      // separate dictionaries, so a track appearing in both would otherwise be reported to
      // the user twice ("4 of 6 tracks matched" for three songs).
      const byIdentity = new Map<string, StatsTransferResolution>()
      for (const [tuple, resolution] of cache) {
        byIdentity.set(tuple.join(STATS_TRANSFER_IDENTITY_SEPARATOR), resolution)
      }
      return Array.from(byIdentity.values())
    },
    resolve(tuple) {
      const cached = cache.get(tuple)
      if (cached) return cached

      let resolution: StatsTransferResolution = { trackPath: null, ambiguous: false }
      const [pathHash, pathFoldHash, title, artist, album] = tuple

      if (pathHash) {
        const exact = pathByHash.get(pathHash)
        if (exact) resolution = { trackPath: exact, ambiguous: false }
      }
      if (!resolution.trackPath && pathFoldHash) {
        const folded = pathByFoldHash.get(pathFoldHash)
        if (typeof folded === 'string') resolution = { trackPath: folded, ambiguous: false }
      }

      // The cross-machine path: paths never line up between installs, so metadata is what
      // actually resolves these rows against whatever this library happens to hold.
      if (!resolution.trackPath) {
        const match = matchPlaylistEntryByMetadata({ title, artist, album }, lookup)
        if (match.kind === 'matched') {
          resolution = { trackPath: match.trackPath, ambiguous: false }
        } else if (match.kind === 'ambiguous') {
          resolution = { trackPath: null, ambiguous: true }
        }
      }

      cache.set(tuple, resolution)
      return resolution
    }
  }
}

// ── External listening imports ───────────────────────────
//
// Data from outside Astra (a Last.fm history, another player) arrives in the public format
// in shared/stats/listeningImportFile.ts and is translated here into the internal payloads.
// The translation is where provenance is enforced rather than trusted: the file supplies the
// listening data, Astra supplies the origin id, the source type and the session-key prefix.
// A file therefore cannot attribute plays to another install, and cannot collide with a
// session this machine recorded itself.

export async function applyExternalListeningImport(
  file: ListeningImportFile
): Promise<ListeningStatsImportResult> {
  if (!db) return createEmptyListeningStatsImportResult()

  const originId = importOriginId(file.source)
  const sourceType = originId

  // External data has no local paths, so both digest slots are empty and every row resolves
  // through the metadata tiers — the same route data from another machine takes.
  const tracks: StatsTransferTrackTuple[] = file.tracks.map(
    ([title, artist, album, albumArtist]) => ['', '', title, artist, album, albumArtist]
  )

  const counts: ListeningCountsPayload = {
    v: LISTENING_STATS_TRANSFER_VERSION,
    tracks,
    origins: [originId],
    plays: file.plays.map(([trackIndex, playCount, lastPlayedAt]) => [
      trackIndex, 0, playCount, lastPlayedAt
    ]),
    // Ratings and favorites remain exclusive to Astra-to-Astra settings transfer. External
    // listening imports carry only data that can be removed cleanly by source.
    ratings: [],
    favorites: []
  }

  const sessions: StatsTransferSessionTuple[] = []
  const segments: StatsTransferSegmentTuple[] = []
  let historyStartedAt: number | null = null
  file.events.forEach(([trackIndex, playKey, startedAt, endedAt, listenedSeconds, countsAsPlay], index) => {
    const resolvedEnd = endedAt ?? startedAt + Math.round(listenedSeconds * 1000)
    historyStartedAt = historyStartedAt === null
      ? startedAt
      : Math.min(historyStartedAt, startedAt)
    sessions.push([
      trackIndex,
      importSessionKey(file.source, playKey),
      sourceType,
      listenedSeconds,
      startedAt,
      resolvedEnd,
      listenedSeconds,
      // qualified_at is what makes a listen count as a play on the Stats page.
      countsAsPlay ? startedAt : null
    ])
    // One segment per listen. Without it the listen contributes a play but no listening
    // time, because every time figure on the dashboard is computed from segments.
    segments.push([index, `${playKey}:s`, startedAt, resolvedEnd, resolvedEnd, listenedSeconds])
  })

  const history: ListeningHistoryPayload = {
    v: LISTENING_STATS_TRANSFER_VERSION,
    historyStartedAt,
    sessionsTotal: sessions.length,
    truncated: false,
    tracks,
    sessions,
    segments
  }

  const result = await applyListeningStatsTransfer({
    counts: encodeListeningCountsPayload(counts),
    history: sessions.length > 0 ? encodeListeningHistoryPayload(history) : undefined
  })

  recordListeningImportSource(file.source, file.generator)
  await saveDatabase()
  return result
}

const LISTENING_IMPORT_SOURCES_META_KEY = 'listening_import_sources_v1'

interface ListeningImportSourceRecord {
  source: string
  generator: string
  importedAt: number
}

function readListeningImportSourceRecords(): ListeningImportSourceRecord[] {
  const raw = getAppMeta(LISTENING_IMPORT_SOURCES_META_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is ListeningImportSourceRecord => (
        Boolean(entry) && typeof entry === 'object' && typeof entry.source === 'string'
      ))
      .map((entry) => ({
        source: entry.source,
        generator: typeof entry.generator === 'string' ? entry.generator : '',
        importedAt: Number(entry.importedAt) || 0
      }))
  } catch {
    return []
  }
}

function recordListeningImportSource(source: string, generator: string): void {
  const records = readListeningImportSourceRecords().filter((entry) => entry.source !== source)
  records.push({ source, generator, importedAt: Date.now() })
  writeAppMetaValue(LISTENING_IMPORT_SOURCES_META_KEY, JSON.stringify(records))
}

export function getImportedListeningSources(): ImportedListeningSource[] {
  if (!db) return []
  const records = new Map(readListeningImportSourceRecords().map((entry) => [entry.source, entry]))
  const generation = ensureListeningHistoryGeneration()
  const sources = new Map<string, ImportedListeningSource>()

  const ensure = (source: string): ImportedListeningSource => {
    let entry = sources.get(source)
    if (!entry) {
      const record = records.get(source)
      entry = {
        source,
        generator: record?.generator ?? '',
        importedAt: record?.importedAt ?? 0,
        sessionCount: 0,
        trackCount: 0,
        playCount: 0
      }
      sources.set(source, entry)
    }
    return entry
  }

  for (const row of db.all<{ source_type?: unknown; count?: unknown }>(`
    SELECT source_type, COUNT(*) AS count
    FROM listening_sessions
    WHERE generation = ? AND source_type LIKE 'import:%'
    GROUP BY source_type
  `, [generation])) {
    const sourceType = typeof row.source_type === 'string' ? row.source_type : ''
    if (!sourceType.startsWith('import:')) continue
    ensure(sourceType.slice('import:'.length)).sessionCount = Number(row.count) || 0
  }

  for (const row of db.all<{ origin_id?: unknown; tracks?: unknown; plays?: unknown }>(`
    SELECT origin_id, COUNT(*) AS tracks, SUM(play_count) AS plays
    FROM ${PLAY_ORIGIN_TABLE}
    WHERE origin_id LIKE 'import:%'
    GROUP BY origin_id
  `)) {
    const originId = typeof row.origin_id === 'string' ? row.origin_id : ''
    if (!originId.startsWith('import:')) continue
    const entry = ensure(originId.slice('import:'.length))
    entry.trackCount = Number(row.tracks) || 0
    entry.playCount = Number(row.plays) || 0
  }

  return Array.from(sources.values()).sort((a, b) => b.importedAt - a.importedAt)
}

/**
 * Removes the play counts and sessions contributed by one external source. Third-party
 * imports do not carry ratings or favorites, so no unrelated library state is involved.
 */
export async function removeImportedListeningSource(source: string): Promise<ImportedListeningSourceRemoval> {
  const removal: ImportedListeningSourceRemoval = { source, sessionsRemoved: 0, tracksAffected: 0 }
  if (!db || !isValidImportSource(source)) return removal

  const originId = importOriginId(source)
  const affectedPaths = new Set<string>()
  for (const row of db.all<{ track_path?: unknown }>(
    `SELECT track_path FROM ${PLAY_ORIGIN_TABLE} WHERE origin_id = ?`,
    [originId]
  )) {
    if (typeof row.track_path === 'string') affectedPaths.add(row.track_path)
  }

  beginLibraryWriteTransaction()
  try {
    // Segments are ON DELETE CASCADE from sessions, but the pragma is not guaranteed on
    // every connection, so they are removed explicitly first.
    db.run(`
      DELETE FROM listening_segments
      WHERE session_id IN (SELECT id FROM listening_sessions WHERE source_type = ?)
    `, [originId])
    const sessions = db.run('DELETE FROM listening_sessions WHERE source_type = ?', [originId])
    removal.sessionsRemoved = Number(sessions.changes) || 0

    db.run(`DELETE FROM ${PLAY_ORIGIN_TABLE} WHERE origin_id = ?`, [originId])
    // The denormalized column has to be rebuilt from whatever origins remain.
    removal.tracksAffected = recomputePlayCountsFromOrigins(Array.from(affectedPaths))

    const records = readListeningImportSourceRecords().filter((entry) => entry.source !== source)
    if (records.length > 0) {
      writeAppMetaValue(LISTENING_IMPORT_SOURCES_META_KEY, JSON.stringify(records))
    } else {
      db.run('DELETE FROM app_meta WHERE key = ?', [LISTENING_IMPORT_SOURCES_META_KEY])
    }

    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }

  await saveDatabase()
  return removal
}

export async function applyListeningStatsTransfer(
  request: ListeningStatsApplyRequest
): Promise<ListeningStatsImportResult> {
  const result = createEmptyListeningStatsImportResult()
  if (!db) return result

  // Decode outside the transaction — a malformed payload must not open a write.
  let counts: ListeningCountsPayload | null = null
  if (typeof request.counts === 'string' && request.counts.trim().length > 0) {
    const decoded = decodeListeningCountsPayload(request.counts)
    if (!decoded.ok) throw new Error(decoded.error)
    counts = decoded.payload
  }

  let history: ListeningHistoryPayload | null = null
  if (typeof request.history === 'string' && request.history.trim().length > 0) {
    const decoded = decodeListeningHistoryPayload(request.history)
    if (!decoded.ok) throw new Error(decoded.error)
    history = decoded.payload
  }

  if (!counts && !history) return result

  // Every read that informs the merge happens here, before the first write. db.run
  // invalidates the track snapshot cache, so a read interleaved with the write loop would
  // rebuild it repeatedly — and a read after a partial write would see half-merged state.
  const resolver = buildStatsTransferTrackResolver()
  const generation = ensureListeningHistoryGeneration()
  const localRatings = new Map<string, number>()
  const localFavorites = new Set<string>()
  const localSessionIdByKey = new Map<string, number>()

  if (counts) {
    for (const row of db.all<{ track_path?: unknown; updated_at?: unknown }>(
      'SELECT track_path, updated_at FROM track_ratings'
    )) {
      if (typeof row.track_path === 'string') {
        localRatings.set(row.track_path, Number(row.updated_at) || 0)
      }
    }
    for (const row of db.all<{ track_path?: unknown }>('SELECT track_path FROM favorites')) {
      if (typeof row.track_path === 'string') localFavorites.add(row.track_path)
    }
  }

  if (history) {
    for (const row of db.all<{ id?: unknown; session_key?: unknown }>(
      'SELECT id, session_key FROM listening_sessions WHERE generation = ?',
      [generation]
    )) {
      if (typeof row.session_key === 'string') {
        localSessionIdByKey.set(row.session_key, Number(row.id))
      }
    }
  }

  const localHistoryStartedAt = readListeningHistoryStartedAt()

  // Each payload carries its own track dictionary, so the same index means different tracks
  // in the counts and history sections. Resolution is therefore keyed on the tuple itself
  // (inside the resolver), never on the index.
  const resolveTrack = (tuples: StatsTransferTrackTuple[], index: number): StatsTransferResolution => {
    return resolver.resolve(tuples[index])
  }

  beginLibraryWriteTransaction()
  try {
    if (counts) {
      applyListeningCountsSection(counts, {
        resolveTrack,
        rowByPath: resolver.rowByPath,
        localRatings,
        localFavorites,
        result
      })
      result.countsApplied = true
    }
    if (history) {
      applyListeningHistorySection(history, {
        resolveTrack,
        rowByPath: resolver.rowByPath,
        albumIdentityKeyByPath: resolver.albumIdentityKeyByPath,
        generation,
        localSessionIdByKey,
        localHistoryStartedAt,
        result
      })
      result.historyApplied = true
    }
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }

  const uniqueResolutions = resolver.resolutions()
  result.identitiesInPayload = uniqueResolutions.length
  result.identitiesMatched = uniqueResolutions.filter((entry) => entry.trackPath !== null).length
  result.identitiesAmbiguous = uniqueResolutions.filter((entry) => entry.ambiguous).length
  result.identitiesUnmatched = result.identitiesInPayload - result.identitiesMatched

  await saveDatabase()
  return result
}

type ResolveTrackFn = (tuples: StatsTransferTrackTuple[], index: number) => StatsTransferResolution

interface ListeningCountsSectionContext {
  resolveTrack: ResolveTrackFn
  rowByPath: Map<string, DbTrackRow>
  localRatings: Map<string, number>
  localFavorites: Set<string>
  result: ListeningStatsImportResult
}

function applyListeningCountsSection(
  payload: ListeningCountsPayload,
  context: ListeningCountsSectionContext
): void {
  if (!db) return
  const { resolveTrack, rowByPath, localRatings, localFavorites, result } = context

  // Each row is one install's running total for one track, so it merges with MAX against
  // the matching origin row. Distinct origins never collide, which is what lets counts from
  // several machines add up while a repeated import of the same file changes nothing.
  // Several source identities can resolve to the same local track (for example, editions
  // with different album tags). Sum those rows within this payload before the idempotent
  // MAX merge, otherwise only the largest contribution would survive the PK collision.
  const playRowsByPath = new Map<string, Map<string, { playCount: number; lastPlayedAt: number | null }>>()
  const touchedPaths = new Set<string>()
  for (const [trackIndex, originIndex, playCount, lastPlayedAt] of payload.plays) {
    const originId = payload.origins[originIndex]
    if (!originId) continue
    const resolution = resolveTrack(payload.tracks, trackIndex)
    if (!resolution.trackPath) continue
    if (!rowByPath.has(resolution.trackPath)) continue
    let rowsByOrigin = playRowsByPath.get(resolution.trackPath)
    if (!rowsByOrigin) {
      rowsByOrigin = new Map()
      playRowsByPath.set(resolution.trackPath, rowsByOrigin)
    }
    const existing = rowsByOrigin.get(originId)
    if (existing) {
      existing.playCount += playCount
      if (
        lastPlayedAt !== null
        && (existing.lastPlayedAt === null || lastPlayedAt > existing.lastPlayedAt)
      ) {
        existing.lastPlayedAt = lastPlayedAt
      }
    } else {
      rowsByOrigin.set(originId, { playCount, lastPlayedAt })
    }
    touchedPaths.add(resolution.trackPath)
  }
  const playRows: Array<[string, string, number, number | null]> = []
  for (const [trackPath, rowsByOrigin] of playRowsByPath) {
    for (const [originId, row] of rowsByOrigin) {
      playRows.push([trackPath, originId, row.playCount, row.lastPlayedAt])
    }
  }

  if (playRows.length > 0) {
    const playsPerChunk = Math.floor(SQLITE_SAFE_MAX_VARIABLES / 4)
    for (let offset = 0; offset < playRows.length; offset += playsPerChunk) {
      const chunk = playRows.slice(offset, offset + playsPerChunk)
      const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ')
      db.run(`
        INSERT INTO ${PLAY_ORIGIN_TABLE} (track_path, origin_id, play_count, last_played_at)
        VALUES ${placeholders}
        ON CONFLICT(track_path, origin_id) DO UPDATE SET
          play_count = MAX(${PLAY_ORIGIN_TABLE}.play_count, excluded.play_count),
          last_played_at = CASE
            WHEN excluded.last_played_at IS NULL THEN ${PLAY_ORIGIN_TABLE}.last_played_at
            WHEN ${PLAY_ORIGIN_TABLE}.last_played_at IS NULL THEN excluded.last_played_at
            ELSE MAX(${PLAY_ORIGIN_TABLE}.last_played_at, excluded.last_played_at)
          END
      `, chunk.flat())
    }

    // tracks.play_count is the denormalized sum, so it is rebuilt from the breakdown rather
    // than merged directly. Only genuinely changed rows are counted.
    result.playCountsUpdated = recomputePlayCountsFromOrigins(Array.from(touchedPaths))
  }

  const ratingRows: Array<[string, number, number]> = []
  for (const [trackIndex, rating, updatedAt] of payload.ratings) {
    const resolution = resolveTrack(payload.tracks, trackIndex)
    if (!resolution.trackPath) continue
    const normalizedRating = normalizeTrackRating(rating)
    if (normalizedRating === null) continue
    const localUpdatedAt = localRatings.get(resolution.trackPath)
    if (localUpdatedAt !== undefined && !shouldReplaceRating(localUpdatedAt, updatedAt)) {
      result.ratingsKeptLocal += 1
      continue
    }
    ratingRows.push([resolution.trackPath, normalizedRating, updatedAt])
  }

  const ratingsPerChunk = Math.floor(SQLITE_SAFE_MAX_VARIABLES / 3)
  for (let offset = 0; offset < ratingRows.length; offset += ratingsPerChunk) {
    const chunk = ratingRows.slice(offset, offset + ratingsPerChunk)
    const placeholders = chunk.map(() => '(?, ?, ?)').join(', ')
    db.run(`
      INSERT INTO track_ratings (track_path, rating, updated_at)
      VALUES ${placeholders}
      ON CONFLICT(track_path) DO UPDATE SET
        rating = CASE
          WHEN excluded.updated_at > track_ratings.updated_at THEN excluded.rating
          ELSE track_ratings.rating
        END,
        updated_at = MAX(track_ratings.updated_at, excluded.updated_at)
    `, chunk.flat())
  }
  result.ratingsApplied = ratingRows.length
  const markImportedRating = db.prepareRun('INSERT OR REPLACE INTO track_rating_overrides (track_path, updated_at) VALUES (?, ?)', { affectsLibrary: false })
  for (const [path, , updatedAt] of ratingRows) markImportedRating([path, updatedAt])

  const favoriteRows: Array<[string, number]> = []
  const insertedFavoritePaths: string[] = []
  for (const [trackIndex, addedAt] of payload.favorites) {
    const resolution = resolveTrack(payload.tracks, trackIndex)
    if (!resolution.trackPath) continue
    favoriteRows.push([resolution.trackPath, addedAt])
    if (localFavorites.has(resolution.trackPath)) {
      result.favoritesAlreadyPresent += 1
    } else {
      insertedFavoritePaths.push(resolution.trackPath)
    }
  }

  const favoritesPerChunk = Math.floor(SQLITE_SAFE_MAX_VARIABLES / 2)
  for (let offset = 0; offset < favoriteRows.length; offset += favoritesPerChunk) {
    const chunk = favoriteRows.slice(offset, offset + favoritesPerChunk)
    const placeholders = chunk.map(() => '(?, ?)').join(', ')
    db.run(`
      INSERT INTO favorites (track_path, added_at)
      VALUES ${placeholders}
      ON CONFLICT(track_path) DO UPDATE SET added_at = MIN(favorites.added_at, excluded.added_at)
    `, chunk.flat())
  }
  result.favoritesAdded = insertedFavoritePaths.length

  // Mirrors addFavoritePaths: a newly favorited path must drop any unfavorite tombstone,
  // otherwise the next LAN sync replays the tombstone and deletes the favorite again.
  if (insertedFavoritePaths.length > 0) {
    result.favoriteTombstonesCleared = countFavoriteTombstonesForPaths(insertedFavoritePaths)
    clearFavoriteSyncRowsForPaths(insertedFavoritePaths)
  }
}

/** Counts the unfavorite tombstones about to be cleared, for the import summary. */
function countFavoriteTombstonesForPaths(trackPaths: readonly string[]): number {
  if (!db || trackPaths.length === 0) return 0
  let count = 0
  for (const row of readEffectiveTrackRowsByPaths(trackPaths)) {
    if (!normalizeSyncKeyPart(row.title)) continue
    const syncKey = buildTrackSyncKey(row.title, row.artist, row.album)
    const existing = db.get<{ count?: unknown }>(
      'SELECT COUNT(*) AS count FROM favorite_tombstones WHERE sync_key = ?',
      [syncKey]
    )
    if ((Number(existing?.count) || 0) > 0) count += 1
  }
  return count
}

interface ListeningHistorySectionContext {
  resolveTrack: ResolveTrackFn
  rowByPath: Map<string, DbTrackRow>
  albumIdentityKeyByPath: ReadonlyMap<string, string>
  generation: string
  localSessionIdByKey: Map<string, number>
  localHistoryStartedAt: number | null
  result: ListeningStatsImportResult
}

function applyListeningHistorySection(
  payload: ListeningHistoryPayload,
  context: ListeningHistorySectionContext
): void {
  if (!db) return
  const {
    resolveTrack,
    rowByPath,
    albumIdentityKeyByPath,
    generation,
    localSessionIdByKey,
    localHistoryStartedAt,
    result
  } = context

  result.sessionsTruncatedAtExport = payload.truncated

  const sessionRows: unknown[][] = []
  // Segment indices point into payload.sessions, including positions that may be skipped.
  // Preserve that index space so a bad session cannot shift its segments onto a later row.
  const sessionKeyByPayloadIndex: Array<string | null> = Array(payload.sessions.length).fill(null)
  let earliestStartedAt: number | null = payload.historyStartedAt

  for (const [payloadIndex, session] of payload.sessions.entries()) {
    const [trackIndex, sessionKey, sourceType, durationSeconds, startedAt, endedAt, listenedSeconds, qualifiedAt] = session
    const tuple = payload.tracks[trackIndex]
    if (!tuple) {
      result.sessionsSkipped += 1
      continue
    }
    const resolution = resolveTrack(payload.tracks, trackIndex)
    const title = tuple[2]
    const artist = tuple[3]
    const album = tuple[4]
    const albumArtist = tuple[5]

    // An unmatched session still imports with track_id NULL — resolveListeningIdentity
    // falls back to the denormalized snapshot, so it renders on the Stats page. Only a row
    // with no usable identity at all is unusable.
    if (!resolution.trackPath && !title) {
      result.sessionsSkipped += 1
      continue
    }

    // A session from another machine names a file this library does not have, and the
    // payload only carries a digest of that path anyway. Fall back to the same synthetic
    // identifier the phone sync uses for unresolved entries rather than storing a hash that
    // reads like a real path.
    const trackPath = resolution.trackPath
      ?? `astra-sync://unmatched/${buildTrackSyncKey(title, artist, album)}`

    const localRow = resolution.trackPath ? rowByPath.get(resolution.trackPath) : undefined
    sessionKeyByPayloadIndex[payloadIndex] = sessionKey
    sessionRows.push([
      generation,
      sessionKey,
      localRow ? localRow.id : null,
      trackPath,
      title,
      artist,
      album,
      albumArtist,
      // A matched track reuses the library's own album identity so imported sessions group
      // with locally recorded ones; only unmatched rows fall back to the derived key, which
      // is the same precedence checkpointListeningSession applies.
      (resolution.trackPath ? albumIdentityKeyByPath.get(resolution.trackPath) : undefined)
        ?? `${normalizeKey(albumArtist || artist)}\u0000${normalizeKey(album)}`,
      sourceType || 'local',
      durationSeconds,
      startedAt,
      endedAt,
      listenedSeconds,
      qualifiedAt
    ])

    earliestStartedAt = earliestStartedAt === null ? startedAt : Math.min(earliestStartedAt, startedAt)
    if (localSessionIdByKey.has(sessionKey)) {
      result.sessionsMerged += 1
    } else {
      result.sessionsInserted += 1
    }
  }

  // artwork_hash and source_playlist_id are local-only and written as literal NULL:
  // the artwork hash names a file in this machine's cache, and the playlist id is a
  // foreign key into a playlists table the source install's ids mean nothing in.
  const sessionsPerChunk = Math.floor(SQLITE_SAFE_MAX_VARIABLES / 15)
  for (let offset = 0; offset < sessionRows.length; offset += sessionsPerChunk) {
    const chunk = sessionRows.slice(offset, offset + sessionsPerChunk)
    const placeholders = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?)')
      .join(', ')
    db.run(`
      INSERT INTO listening_sessions (
        generation, session_key, track_id, track_path, title, artist, album, album_artist,
        album_identity_key, artwork_hash, source_type, duration_seconds, source_playlist_id,
        started_at, ended_at, listened_seconds, qualified_at
      ) VALUES ${placeholders}
      ON CONFLICT(generation, session_key) DO UPDATE SET
        track_id = COALESCE(listening_sessions.track_id, excluded.track_id),
        duration_seconds = MAX(listening_sessions.duration_seconds, excluded.duration_seconds),
        started_at = MIN(listening_sessions.started_at, excluded.started_at),
        ended_at = CASE
          WHEN excluded.ended_at IS NULL THEN listening_sessions.ended_at
          WHEN listening_sessions.ended_at IS NULL THEN excluded.ended_at
          ELSE MAX(listening_sessions.ended_at, excluded.ended_at)
        END,
        listened_seconds = MAX(listening_sessions.listened_seconds, excluded.listened_seconds),
        qualified_at = CASE
          WHEN excluded.qualified_at IS NULL THEN listening_sessions.qualified_at
          WHEN listening_sessions.qualified_at IS NULL THEN excluded.qualified_at
          ELSE MIN(listening_sessions.qualified_at, excluded.qualified_at)
        END
    `, chunk.flat())
  }

  // qualifyListeningSession() is deliberately never called here: qualified_at travels
  // verbatim, and play counts import through their own section. Replaying qualification
  // would increment play_count a second time for every imported session.

  if (sessionRows.length === 0) return

  const sessionIdByKey = new Map<string, number>()
  for (const row of db.all<{ id?: unknown; session_key?: unknown }>(
    'SELECT id, session_key FROM listening_sessions WHERE generation = ?',
    [generation]
  )) {
    if (typeof row.session_key === 'string') {
      sessionIdByKey.set(row.session_key, Number(row.id))
    }
  }

  const segmentRows: unknown[][] = []
  for (const [sessionIndex, segmentKey, startedAt, lastObservedAt, endedAt, listenedSeconds] of payload.segments) {
    const sessionKey = sessionKeyByPayloadIndex[sessionIndex]
    if (!sessionKey) continue
    const sessionId = sessionIdByKey.get(sessionKey)
    if (sessionId === undefined) continue
    segmentRows.push([sessionId, segmentKey, startedAt, lastObservedAt, endedAt, listenedSeconds])
    if (localSessionIdByKey.has(sessionKey)) {
      result.segmentsMerged += 1
    } else {
      result.segmentsInserted += 1
    }
  }

  const segmentsPerChunk = Math.floor(SQLITE_SAFE_MAX_VARIABLES / 6)
  for (let offset = 0; offset < segmentRows.length; offset += segmentsPerChunk) {
    const chunk = segmentRows.slice(offset, offset + segmentsPerChunk)
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')
    db.run(`
      INSERT INTO listening_segments (
        session_id, segment_key, started_at, last_observed_at, ended_at, listened_seconds
      ) VALUES ${placeholders}
      ON CONFLICT(session_id, segment_key) DO UPDATE SET
        started_at = MIN(listening_segments.started_at, excluded.started_at),
        last_observed_at = MAX(listening_segments.last_observed_at, excluded.last_observed_at),
        ended_at = CASE
          WHEN excluded.ended_at IS NULL THEN listening_segments.ended_at
          WHEN listening_segments.ended_at IS NULL THEN excluded.ended_at
          ELSE MAX(listening_segments.ended_at, excluded.ended_at)
        END,
        listened_seconds = MAX(listening_segments.listened_seconds, excluded.listened_seconds)
    `, chunk.flat())
  }

  // The "history since" baseline must move back to cover imported listens. When nothing was
  // recorded locally the imported value wins outright rather than staying unset.
  if (earliestStartedAt !== null && Number.isFinite(earliestStartedAt) && earliestStartedAt > 0) {
    const next = localHistoryStartedAt === null
      ? earliestStartedAt
      : Math.min(localHistoryStartedAt, earliestStartedAt)
    if (next !== localHistoryStartedAt) {
      writeAppMetaValue(LISTENING_HISTORY_STARTED_AT_META_KEY, String(next))
      result.historyStartedAtMovedTo = next
    }
  }
}

export function getRecentlyPlayed(limit: number = 50): DbTrack[] {
  return readEffectiveTracks(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${VISIBLE_TRACK_FROM_CLAUSE}
    INNER JOIN recently_played r ON r.track_path = t.path
    ORDER BY r.played_at DESC
    LIMIT ${limit}
  `)
}

export async function markTrackLatestSyncSeen(trackPath: string): Promise<void> {
  if (!db) return
  db.run('UPDATE tracks SET latest_sync_dismissed_at = ? WHERE path = ?', [Date.now(), trackPath],
    { keepsTrackSnapshot: true })
  await saveDatabase()
}

export async function addRecentlyPlayed(trackPath: string): Promise<void> {
  if (!db) return
  const playedAt = Date.now()
  const result = db.run(
    'UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE path = ?',
    [playedAt, trackPath]
  )
  if (result.changes === 0) return
  recordLocalPlayOrigin(trackPath, playedAt)
  db.run('INSERT INTO recently_played (track_path, played_at) VALUES (?, ?)', [trackPath, playedAt])
  // Prune old entries, keep last 200
  db.run(`
    DELETE FROM recently_played WHERE id NOT IN (
      SELECT id FROM recently_played ORDER BY played_at DESC LIMIT 200
    )
  `)
  await saveDatabase()
}

// ── Playlists ────────────────────────────────────────────

interface PlaylistSummaryRow {
  id: number
  name: string
  kind?: unknown
  dynamic_rules_json?: unknown
  created_at: number
  updated_at: number
  last_played_at: number | null
  custom_cover_hash: string | null
  auto_cover_hash: string | null
  track_count: number
  missing_track_count: number
}

interface PlaylistRuleRow {
  id?: unknown
  kind?: unknown
  dynamic_rules_json?: unknown
}

const DYNAMIC_PLAYLIST_PREVIEW_TRACK_LIMIT = 25

const DYNAMIC_TEXT_FIELD_SQL: Record<DynamicPlaylistTextField, string> = {
  title: 'COALESCE(o.title, t.title)',
  artist: 'COALESCE(o.artist, t.artist)',
  album: 'COALESCE(o.album, t.album)',
  album_artist: 'COALESCE(o.album_artist, t.album_artist)',
  genre: 'COALESCE(o.genre, t.genre)',
  format: 't.format',
  musical_key: 't.musical_key'
}

const DYNAMIC_NUMERIC_FIELD_SQL: Record<DynamicPlaylistNumericField, string> = {
  play_count: 'COALESCE(t.play_count, 0)',
  year: 'COALESCE(o.year, t.year)',
  duration_seconds: 't.duration',
  bpm: 't.bpm',
  // NULL for unrated tracks, so numeric conditions never match them; the
  // 'rated' exact field is the way to target unrated tracks.
  rating: 'r.rating'
}

const DYNAMIC_DATE_FIELD_SQL: Record<DynamicPlaylistDateField, string> = {
  last_played_at: 't.last_played_at',
  added_at: 't.added_at'
}

const DYNAMIC_SORT_FIELD_SQL: Record<DynamicPlaylistSortField, { expression: string; nullable: boolean; text?: boolean }> = {
  title: { expression: 'COALESCE(o.title, t.title)', nullable: false, text: true },
  artist: { expression: 'COALESCE(o.artist, t.artist)', nullable: false, text: true },
  album: { expression: 'COALESCE(o.album, t.album)', nullable: false, text: true },
  added_at: { expression: 't.added_at', nullable: false },
  last_played_at: { expression: 't.last_played_at', nullable: true },
  play_count: { expression: 'COALESCE(t.play_count, 0)', nullable: false },
  year: { expression: 'COALESCE(o.year, t.year)', nullable: true },
  duration_seconds: { expression: 't.duration', nullable: false },
  bpm: { expression: 't.bpm', nullable: true },
  rating: { expression: 'r.rating', nullable: true }
}

function normalizePlaylistKind(value: unknown): PlaylistKind {
  return value === 'dynamic' ? 'dynamic' : 'normal'
}

function parseDynamicPlaylistRules(rawRules: unknown): DynamicPlaylistRulesV2 {
  if (typeof rawRules !== 'string' || !rawRules.trim()) {
    throw new Error('Dynamic playlist rules are missing.')
  }
  return normalizeDynamicPlaylistRules(JSON.parse(rawRules))
}

function readPlaylistRuleRow(playlistId: number): PlaylistRuleRow | null {
  if (!db || !Number.isInteger(playlistId) || playlistId <= 0) return null
  return db.get<PlaylistRuleRow>('SELECT id, kind, dynamic_rules_json FROM playlists WHERE id = ? LIMIT 1', [playlistId]) ?? null
}

function getPlaylistKindById(playlistId: number): PlaylistKind | null {
  const row = readPlaylistRuleRow(playlistId)
  if (!row) return null
  return normalizePlaylistKind(row.kind)
}

function assertNormalPlaylist(playlistId: number, action: string): void {
  const kind = getPlaylistKindById(playlistId)
  if (kind === 'dynamic') {
    throw new Error(`Dynamic playlists cannot ${action}.`)
  }
}

function requireDynamicPlaylistRulesForId(playlistId: number): DynamicPlaylistRulesV2 {
  const row = readPlaylistRuleRow(playlistId)
  if (!row) {
    throw new Error('Playlist not found.')
  }
  if (normalizePlaylistKind(row.kind) !== 'dynamic') {
    throw new Error('Playlist is not dynamic.')
  }
  return parseDynamicPlaylistRules(row.dynamic_rules_json)
}

function normalizeDynamicPlaylistText(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  // Use the same Unicode casing and canonical spelling on both sides of SQL
  // comparisons, preserving accents. Fold final sigma so Greek substrings match
  // regardless of the letter's position in the complete metadata value.
  return text.normalize('NFC').toLowerCase().replace(/\u03c2/g, '\u03c3').normalize('NFC')
}

function appendDynamicTextCondition(
  condition: Extract<DynamicPlaylistCondition, { kind: 'text' }>,
  whereClauses: string[],
  params: unknown[]
): void {
  const expression = DYNAMIC_TEXT_FIELD_SQL[condition.field]
  const normalizedValue = normalizeDynamicPlaylistText(condition.value)
  if (condition.operator === 'contains') {
    whereClauses.push(`astra_dynamic_text_key(COALESCE(${expression}, '')) LIKE ?`)
    params.push(`%${normalizedValue}%`)
    return
  }

  whereClauses.push(`astra_dynamic_text_key(COALESCE(${expression}, '')) ${condition.operator === 'is' ? '=' : '<>'} ?`)
  params.push(normalizedValue)
}

function appendDynamicExactCondition(
  condition: Extract<DynamicPlaylistCondition, { kind: 'exact' }>,
  whereClauses: string[],
  params: unknown[]
): void {
  if (condition.field === 'source_type') {
    whereClauses.push(`t.source_type ${condition.operator === 'is' ? '=' : '<>'} ?`)
    params.push(condition.value)
    return
  }

  if (condition.field === 'rated') {
    const expectsRated = condition.operator === 'is' ? condition.value : !condition.value
    whereClauses.push(`r.track_path IS ${expectsRated ? 'NOT NULL' : 'NULL'}`)
    return
  }

  const expectsFavorite = condition.operator === 'is' ? condition.value : !condition.value
  whereClauses.push(`f.track_path IS ${expectsFavorite ? 'NOT NULL' : 'NULL'}`)
}

function appendDynamicNumericCondition(
  condition: Extract<DynamicPlaylistCondition, { kind: 'numeric' }>,
  whereClauses: string[],
  params: unknown[]
): void {
  const expression = DYNAMIC_NUMERIC_FIELD_SQL[condition.field]
  const operator = condition.operator === 'eq'
    ? '='
    : condition.operator === 'gte'
      ? '>='
      : '<='
  whereClauses.push(`${expression} ${operator} ?`)
  params.push(condition.value)
}

function appendDynamicDateCondition(
  condition: Extract<DynamicPlaylistCondition, { kind: 'date' }>,
  whereClauses: string[],
  params: unknown[],
  now: number
): void {
  const expression = DYNAMIC_DATE_FIELD_SQL[condition.field]
  if (condition.field === 'last_played_at' && condition.operator === 'never') {
    whereClauses.push(`${expression} IS NULL`)
    return
  }

  const dayValue = typeof condition.value === 'number' ? condition.value : 1
  const cutoff = now - dayValue * 24 * 60 * 60 * 1000
  if (condition.field === 'last_played_at') {
    if (condition.operator === 'within_days') {
      whereClauses.push(`${expression} >= ?`)
      params.push(cutoff)
      return
    }
    whereClauses.push(`(${expression} IS NULL OR ${expression} < ?)`)
    params.push(cutoff)
    return
  }

  whereClauses.push(`${expression} ${condition.operator === 'within_days' ? '>=' : '<'} ?`)
  params.push(cutoff)
}

function buildDynamicPlaylistWhereClause(
  rules: DynamicPlaylistRulesV2,
  now: number = Date.now()
): { joins: string; where: string; params: unknown[] } {
  const params: unknown[] = []
  const conditions = dynamicPlaylistConditions(rules.filter)
  const needsFavoriteJoin = conditions.some((condition) => condition.kind === 'exact' && condition.field === 'favorite')
  const needsRatingJoin = rules.sort.field === 'rating' || conditions.some((condition) => (
    (condition.kind === 'exact' && condition.field === 'rated')
    || (condition.kind === 'numeric' && condition.field === 'rating')
  ))
  const compileNode = (node: DynamicPlaylistNode): string => {
    if (node.kind === 'group') {
      if (node.children.length === 0) return '1 = 1'
      return `(${node.children.map(compileNode).join(node.match === 'all' ? ' AND ' : ' OR ')})`
    }
    const clauses: string[] = []
    if (node.kind === 'text') appendDynamicTextCondition(node, clauses, params)
    else if (node.kind === 'exact') appendDynamicExactCondition(node, clauses, params)
    else if (node.kind === 'numeric') appendDynamicNumericCondition(node, clauses, params)
    else appendDynamicDateCondition(node, clauses, params, now)
    return clauses[0]
  }
  // Availability always constrains the entire expression, including root ORs.
  const where = `COALESCE(t.is_available, 1) = 1 AND (${compileNode(rules.filter)})`

  const joins: string[] = []
  if (needsFavoriteJoin) joins.push('LEFT JOIN favorites f ON f.track_path = t.path')
  if (needsRatingJoin) joins.push('LEFT JOIN track_ratings r ON r.track_path = t.path')

  return {
    joins: joins.join('\n      '),
    where,
    params
  }
}

function buildDynamicPlaylistOrderByClause(rules: DynamicPlaylistRulesV2): string {
  const sort = DYNAMIC_SORT_FIELD_SQL[rules.sort.field] ?? DYNAMIC_SORT_FIELD_SQL.title
  const direction = rules.sort.direction === 'desc' ? 'DESC' : 'ASC'
  const expression = sort.text ? `${sort.expression} COLLATE NOCASE` : sort.expression
  const nullablePrefix = sort.nullable ? `CASE WHEN ${sort.expression} IS NULL THEN 1 ELSE 0 END ASC, ` : ''
  return `${nullablePrefix}${expression} ${direction}, t.path COLLATE NOCASE ASC`
}

function getDynamicPlaylistTracksForRules(rules: DynamicPlaylistRules): DbTrack[] {
  return measureLibraryQuery('getDynamicPlaylistTracks', () => {
    const normalizedRules = normalizeDynamicPlaylistRules(rules)
    const { joins, where, params } = buildDynamicPlaylistWhereClause(normalizedRules)
    const orderBy = buildDynamicPlaylistOrderByClause(normalizedRules)
    const limitSql = normalizedRules.limit === null ? '' : '\n    LIMIT ?'
    const limitParams = normalizedRules.limit === null ? [] : [normalizedRules.limit]

    return readEffectiveTracks(`
      SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
      ${VISIBLE_TRACK_FROM_CLAUSE}
      ${joins}
      WHERE ${where}
      ORDER BY ${orderBy}${limitSql}
    `, undefined, [...params, ...limitParams])
  })
}

function getDynamicPlaylistTracksForId(playlistId: number): DbTrack[] {
  return getDynamicPlaylistTracksForRules(requireDynamicPlaylistRulesForId(playlistId))
}

function buildDynamicPlaylistSummary(row: PlaylistSummaryRow): Playlist {
  // A broken playlist must not hide the rest of the playlist library. Opening
  // it still reports the original validation error through the normal API.
  let tracks: DbTrack[] = []
  try { tracks = getDynamicPlaylistTracksForRules(parseDynamicPlaylistRules(row.dynamic_rules_json)) } catch { /* invalid rules */ }
  return {
    id: row.id,
    name: row.name,
    kind: 'dynamic',
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_played_at: row.last_played_at,
    custom_cover_hash: row.custom_cover_hash,
    auto_cover_hash: tracks[0]?.artwork_hash ?? null,
    track_count: tracks.length,
    missing_track_count: 0
  }
}

function buildNormalPlaylistSummary(row: PlaylistSummaryRow): Playlist {
  return {
    id: row.id,
    ...(getRemotePlaylistLink(row.id) ? { remote: getRemotePlaylistLink(row.id)! } : {}),
    name: row.name,
    kind: 'normal',
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_played_at: row.last_played_at,
    custom_cover_hash: row.custom_cover_hash,
    auto_cover_hash: row.auto_cover_hash,
    track_count: row.track_count,
    missing_track_count: row.missing_track_count
  }
}

export function getPlaylists(): Playlist[] {
  if (!db) return []
  return db.all<PlaylistSummaryRow>(`
    SELECT
      p.id,
      p.name,
      p.kind,
      p.dynamic_rules_json,
      p.created_at,
      p.updated_at,
      p.last_played_at,
      p.custom_cover_hash,
      (
        SELECT t.artwork_hash
        FROM playlist_tracks ptc
        INNER JOIN tracks t ON t.path = ptc.track_path
        WHERE ptc.playlist_id = p.id
        ORDER BY ptc.position ASC
        LIMIT 1
      ) as auto_cover_hash,
      (
        SELECT COUNT(*)
        FROM playlist_tracks pt
        INNER JOIN tracks t ON t.path = pt.track_path
        WHERE pt.playlist_id = p.id
      ) as track_count,
      (
        SELECT COUNT(*)
        FROM playlist_tracks ptm
        LEFT JOIN tracks t ON t.path = ptm.track_path
        WHERE ptm.playlist_id = p.id
          AND t.path IS NULL
      ) as missing_track_count
    FROM playlists p
    WHERE ${visiblePlaylistsSql('p')}
    ORDER BY
      CASE WHEN p.last_played_at IS NULL THEN 1 ELSE 0 END,
      p.last_played_at DESC,
      p.updated_at DESC
  `).map((row) => (
    normalizePlaylistKind(row.kind) === 'dynamic'
      ? buildDynamicPlaylistSummary(row)
      : buildNormalPlaylistSummary(row)
  ))
}

/** Stable creation order, bounded at the database; never evaluates dynamic rules. */
export function getCompanionApiPlaylistPage(afterId: number, limit: number): {
  items: Array<{ id: number; track_count: number | null }>
  total: number
} {
  if (!db) return { items: [], total: 0 }
  if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 51) {
    throw new Error('Invalid companion playlist page.')
  }
  const items = db.all<{ id: number; track_count: number | null }>(`
    SELECT p.id, CASE WHEN p.kind = 'dynamic' THEN NULL ELSE (
      SELECT COUNT(*) FROM playlist_tracks pt
      INNER JOIN tracks t ON t.path = pt.track_path WHERE pt.playlist_id = p.id
    ) END AS track_count
    FROM playlists p WHERE ${visiblePlaylistsSql('p')} AND p.id > ? ORDER BY p.id ASC LIMIT ?
  `, [afterId, limit])
  const total = db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM playlists p WHERE ${visiblePlaylistsSql('p')}`)?.count ?? 0
  return { items, total }
}

export function getCompanionApiPlaylistTarget(playlistId: number): CompanionApiPlaylistTarget | null {
  if (!db || !Number.isInteger(playlistId) || playlistId <= 0 || !isPlaylistVisible(playlistId)) return null
  const row = db.get<{
    id?: unknown
    name?: unknown
    kind?: unknown
    remote_source_id?: unknown
    custom_cover_hash?: unknown
    auto_cover_hash?: unknown
  }>(`
    SELECT
      p.id,
      p.name,
      p.kind,
      p.remote_source_id,
      p.custom_cover_hash,
      (
        SELECT t.artwork_hash
        FROM playlist_tracks pt
        INNER JOIN tracks t ON t.path = pt.track_path
        WHERE pt.playlist_id = p.id
        ORDER BY pt.position ASC, pt.id ASC
        LIMIT 1
      ) AS auto_cover_hash
    FROM playlists p
    WHERE p.id = ?
    LIMIT 1
  `, [playlistId])
  const id = Number(row?.id)
  if (!Number.isInteger(id) || id <= 0 || typeof row?.name !== 'string') return null
  return {
    id,
    name: row.name,
    kind: row.kind === 'dynamic' ? 'dynamic' : 'normal',
    remote_source_id: row.remote_source_id !== null
      && row.remote_source_id !== undefined
      && Number.isInteger(Number(row.remote_source_id))
      ? Number(row.remote_source_id)
      : null,
    artwork_hash: typeof row.custom_cover_hash === 'string'
      ? row.custom_cover_hash
      : typeof row.auto_cover_hash === 'string'
        ? row.auto_cover_hash
        : null
  }
}

export function isCompanionApiPlaylistWritable(playlistId: number): boolean {
  const playlist = getCompanionApiPlaylistTarget(playlistId)
  return Boolean(playlist && playlist.kind === 'normal' && playlist.remote_source_id === null)
}

export async function createPlaylist(name: string): Promise<Playlist> {
  if (!db) throw new Error('Database not initialized')
  const now = Date.now()
  const insertResult = db.run('INSERT INTO playlists (name, created_at, updated_at, last_played_at, custom_cover_hash) VALUES (?, ?, ?, ?, ?)', [
    name,
    now,
    now,
    null,
    null
  ])
  const id = Number(insertResult.lastInsertRowid)
  await saveDatabase()
  return {
    id,
    name,
    kind: 'normal',
    created_at: now,
    updated_at: now,
    last_played_at: null,
    custom_cover_hash: null,
    auto_cover_hash: null,
    track_count: 0,
    missing_track_count: 0
  }
}

export async function createDynamicPlaylist(name: string, rules: DynamicPlaylistRules): Promise<Playlist> {
  if (!db) throw new Error('Database not initialized')
  const trimmedName = name.trim()
  if (!trimmedName) {
    throw new Error('Playlist name is required.')
  }

  const normalizedRules = normalizeDynamicPlaylistRules(rules)
  const now = Date.now()
  const insertResult = db.run(
    `INSERT INTO playlists (
      name,
      created_at,
      updated_at,
      last_played_at,
      custom_cover_hash,
      kind,
      dynamic_rules_json
    ) VALUES (?, ?, ?, NULL, NULL, 'dynamic', ?)`,
    [trimmedName, now, now, serializeDynamicPlaylistRules(normalizedRules)]
  )
  await saveDatabase()

  return buildDynamicPlaylistSummary({
    id: Number(insertResult.lastInsertRowid),
    name: trimmedName,
    kind: 'dynamic',
    dynamic_rules_json: serializeDynamicPlaylistRules(normalizedRules),
    created_at: now,
    updated_at: now,
    last_played_at: null,
    custom_cover_hash: null,
    auto_cover_hash: null,
    track_count: 0,
    missing_track_count: 0
  })
}

export function getDynamicPlaylistRules(playlistId: number): DynamicPlaylistRulesV2 {
  return requireDynamicPlaylistRulesForId(playlistId)
}

export async function updateDynamicPlaylistRules(playlistId: number, rules: DynamicPlaylistRules): Promise<void> {
  if (!db) throw new Error('Database not initialized')
  if (!Number.isInteger(playlistId) || playlistId <= 0) {
    throw new Error('Playlist id is required.')
  }

  requireDynamicPlaylistRulesForId(playlistId)
  const normalizedRules = normalizeDynamicPlaylistRules(rules)
  db.run('UPDATE playlists SET dynamic_rules_json = ?, updated_at = ? WHERE id = ?', [
    serializeDynamicPlaylistRules(normalizedRules),
    Date.now(),
    playlistId
  ])
  await saveDatabase()
}

export function previewDynamicPlaylist(rules: DynamicPlaylistRules): DynamicPlaylistPreview {
  const tracks = getDynamicPlaylistTracksForRules(normalizeDynamicPlaylistRules(rules))
  return {
    track_count: tracks.length,
    tracks: tracks.slice(0, DYNAMIC_PLAYLIST_PREVIEW_TRACK_LIMIT)
  }
}

/** One playlist collection/opt-in per Plex account and server, across libraries. */
export function getPlexPlaylistSources(sourceId: number): PlexSource[] {
  const source = getPlexSourceById(sourceId)
  return source ? listPlexSources().filter(peer => peer.account_id === source.account_id && peer.server_id === source.server_id)
    .sort((a, b) => a.id - b.id) : []
}
export function normalizeRemotePlaylistRef(ref: ProviderSyncRef): ProviderSyncRef {
  return ref.provider === 'plex' ? { ...ref, sourceId: getPlexPlaylistSources(ref.sourceId)[0]?.id ?? ref.sourceId } : ref
}
export function getRemotePlaylistDestinations(paths: string[]): RemotePlaylistDestination[] {
  if (!Array.isArray(paths) || paths.length > 250_000 || paths.some(path => typeof path !== 'string' || !path.trim())) throw new Error('Invalid playlist tracks.')
  const uniquePaths = [...new Set(paths)]
  const tracks = getTracksByPaths(uniquePaths)
  const sources = [
    ...listSubsonicSources().map(source => ({ provider: 'subsonic' as const, source })),
    ...listJellyfinSources().map(source => ({ provider: 'jellyfin' as const, source })),
    ...listPlexSources().filter(source => normalizeRemotePlaylistRef({ provider: 'plex', sourceId: source.id }).sourceId === source.id)
      .map(source => ({ provider: 'plex' as const, source }))
  ]
  return sources.map(({ provider, source }) => {
    const ref = { provider, sourceId: source.id }
    const enabledSources = provider === 'plex' ? getPlexPlaylistSources(source.id).filter(peer => peer.enabled === 1).map(peer => peer.id)
      : source.enabled === 1 ? [source.id] : []
    const reasonKind = !enabledSources.length ? 'not-in-use' as const
      : !remotePlaylistsEnabled(ref) ? 'sync-off' as const
        : tracks.length !== uniquePaths.length || tracks.some(track => track.source_type !== provider
          || !enabledSources.includes(track.source_id!) || track.is_available !== 1) ? 'tracks' as const : null
    const reason = reasonKind === 'not-in-use' ? 'Connect this server to create playlists.'
      : reasonKind === 'sync-off' ? 'Enable Sync playlists in this server’s settings.'
        : reasonKind === 'tracks' ? 'Selected tracks must be available from this server.' : null
    return { ...ref, name: `${source.name} · ${source.username}`, reason, reasonKind }
  })
}
export function remotePlaylistFingerprint(ref: ProviderSyncRef): string | null {
  if (ref.provider === 'plex') {
    const source = getPlexSourceById(ref.sourceId)
    if (!source || !getPlexPlaylistSources(source.id).some(peer => peer.enabled === 1)) return null
    return createHash('sha256').update(JSON.stringify([source.account_id, source.server_id])).digest('hex')
  }
  const source = ref.provider === 'subsonic' ? getSubsonicSourceById(ref.sourceId) : getJellyfinSourceById(ref.sourceId)
  if (!source || source.enabled !== 1) return null
  return createHash('sha256').update(JSON.stringify([source.base_url, source.username, source.secret_encrypted])).digest('hex')
}
export function remotePlaylistsEnabled(ref: ProviderSyncRef): boolean {
  ref = normalizeRemotePlaylistRef(ref)
  const row = db?.get<{ enabled: number; fingerprint: string }>('SELECT enabled, fingerprint FROM remote_playlist_sync WHERE provider = ? AND source_id = ?', [ref.provider, ref.sourceId])
  return row?.enabled === 1 && row.fingerprint === remotePlaylistFingerprint(ref)
}
export async function setRemotePlaylistsEnabled(ref: ProviderSyncRef, enabled: boolean): Promise<void> {
  if (!db) throw new Error('Database not initialized')
  ref = normalizeRemotePlaylistRef(ref)
  const fingerprint = remotePlaylistFingerprint(ref)
  if (enabled && !fingerprint) throw new Error('Connect this server before enabling playlist sync.')
  db.run(`INSERT INTO remote_playlist_sync (provider, source_id, fingerprint, enabled) VALUES (?, ?, ?, ?)
    ON CONFLICT(provider, source_id) DO UPDATE SET fingerprint = excluded.fingerprint, enabled = excluded.enabled`,
  [ref.provider, ref.sourceId, fingerprint ?? '', Number(enabled)])
  await saveDatabase()
}
function visiblePlaylistsSql(alias: string): string {
  const refs = db?.all<ProviderSyncRef>('SELECT provider, source_id AS sourceId FROM remote_playlist_sync WHERE enabled = 1') ?? []
  const predicates = refs.filter(ref => ['subsonic', 'jellyfin', 'plex'].includes(ref.provider) && Number.isSafeInteger(ref.sourceId) && remotePlaylistsEnabled(ref))
    .map(ref => `(${alias}.remote_source_type = '${ref.provider}' AND ${alias}.remote_source_id = ${ref.sourceId})`)
  return `(${alias}.remote_source_id IS NULL${predicates.length ? ` OR ${predicates.join(' OR ')}` : ''})`
}
export function getRemotePlaylistLink(id: number): RemotePlaylistLink | null {
  const row = db?.get<{ remote_source_type: ProviderSyncRef['provider']; remote_source_id: number; remote_playlist_id: string; remote_writable: number; remote_deletable: number | null }>(
    'SELECT remote_source_type, remote_source_id, remote_playlist_id, remote_writable, remote_deletable FROM playlists WHERE id = ? AND remote_source_id IS NOT NULL', [id])
  return row ? { provider: row.remote_source_type, sourceId: row.remote_source_id, id: row.remote_playlist_id,
    writable: row.remote_writable === 1, deletable: (row.remote_deletable ?? row.remote_writable) === 1 } : null
}
function isPlaylistVisible(id: number): boolean {
  const link = getRemotePlaylistLink(id)
  return !link || remotePlaylistsEnabled(link)
}
export function getRemotePlaylistLocal(id: number): RemotePlaylistLocal | null {
  const ref = getRemotePlaylistLink(id)
  if (!ref || !db) return null
  const row = db.get<{ name: string }>('SELECT name FROM playlists WHERE id = ?', [id])!
  const tracks = db.all<{ entryId: number; path: string; title: string | null; artist: string | null; album: string | null; remoteEntryId: string | null }>(
    `SELECT id AS entryId, track_path AS path, fallback_title AS title, fallback_artist AS artist, fallback_album AS album, remote_entry_id AS remoteEntryId
      FROM playlist_tracks WHERE playlist_id = ? ORDER BY position, id`, [id])
    .map(({ remoteEntryId, ...track }) => ({ ...track, ...(remoteEntryId === null ? {} : { remoteEntryId }) }))
  return { localId: id, ref: { provider: ref.provider, sourceId: ref.sourceId }, id: ref.id, name: row.name,
    writable: ref.writable, deletable: ref.deletable, tracks }
}

export async function applyRemotePlaylists(ref: ProviderSyncRef, snapshots: RemotePlaylistSnapshot[],
  options: { prune?: boolean; persist?: boolean } = {}): Promise<{ created: number; updated: number; removed: number }> {
  if (!db) throw new Error('Database not initialized')
  if (new Set(snapshots.map(s => s.id)).size !== snapshots.length || snapshots.some(s => !s.id || !s.name || !Array.isArray(s.tracks))) throw new Error('Invalid server playlists.')
  const existing = new Map(db.all<{ id: number; remote_playlist_id: string }>(
    'SELECT id, remote_playlist_id FROM playlists WHERE remote_source_type = ? AND remote_source_id = ?', [ref.provider, ref.sourceId])
    .map(row => [row.remote_playlist_id, row.id]))
  let created = 0, updated = 0, removed = 0
  beginLibraryWriteTransaction()
  try {
    for (const snapshot of snapshots) {
      let id = existing.get(snapshot.id)
      const before = id === undefined ? null : getRemotePlaylistLocal(id)
      const normalize = (tracks: RemotePlaylistSnapshot['tracks']) => tracks.map(t => [t.path, t.title ?? null, t.artist ?? null, t.album ?? null, t.remoteEntryId ?? null])
      if (before && before.name === snapshot.name && before.writable === snapshot.writable
        && before.deletable === (snapshot.deletable ?? snapshot.writable)
        && JSON.stringify(normalize(before.tracks)) === JSON.stringify(normalize(snapshot.tracks))
        && snapshot.tracks.every((t, i) => t.entryId === undefined || t.entryId === before.tracks[i].entryId)) continue
      if (id === undefined) {
        id = Number(db.run(`INSERT INTO playlists (name, created_at, updated_at, remote_source_type, remote_source_id, remote_playlist_id, remote_writable)
          VALUES (?, ?, ?, ?, ?, ?, ?)`, [snapshot.name, Date.now(), Date.now(), ref.provider, ref.sourceId, snapshot.id, Number(snapshot.writable)]).lastInsertRowid)
        created++
      } else updated++
      const old = before?.tracks ?? []
      const used = new Set<number>()
      const reserved = new Set(snapshot.tracks.flatMap(t => t.entryId === undefined ? [] : [t.entryId]))
      for (const [position, track] of snapshot.tracks.entries()) {
        const match = track.entryId !== undefined ? old.find(t => t.entryId === track.entryId && t.path === track.path)
          : track.remoteEntryId !== undefined ? old.find(t => t.remoteEntryId === track.remoteEntryId)
            : old.find(t => t.path === track.path && !used.has(t.entryId!) && !reserved.has(t.entryId!))
        if (match && !used.has(match.entryId!)) {
          used.add(match.entryId!)
          db.run('UPDATE playlist_tracks SET track_path = ?, position = ?, fallback_title = ?, fallback_artist = ?, fallback_album = ?, remote_entry_id = ? WHERE id = ?',
            [track.path, position, track.title ?? null, track.artist ?? null, track.album ?? null, track.remoteEntryId ?? null, match.entryId!])
        } else {
          const entry = db.run(`INSERT INTO playlist_tracks (playlist_id, track_path, position, added_at, fallback_title, fallback_artist, fallback_album, remote_entry_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, track.path, position, Date.now(), track.title ?? null, track.artist ?? null, track.album ?? null, track.remoteEntryId ?? null])
          used.add(Number(entry.lastInsertRowid))
        }
      }
      for (const track of old) if (!used.has(track.entryId!)) db.run('DELETE FROM playlist_tracks WHERE id = ?', [track.entryId!])
      db.run('UPDATE playlists SET name = ?, remote_writable = ?, remote_deletable = ?, updated_at = ? WHERE id = ?',
        [snapshot.name, Number(snapshot.writable), Number(snapshot.deletable ?? snapshot.writable), Date.now(), id])
    }
    if (options.prune) for (const [remoteId, id] of existing) if (!snapshots.some(s => s.id === remoteId)) {
      db.run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [id])
      db.run('DELETE FROM playlists WHERE id = ?', [id]); removed++
    }
    commitLibraryWriteTransaction()
  } catch (error) { rollbackLibraryWriteTransaction(); throw error }
  if (options.persist !== false && (created || updated || removed)) await saveDatabase()
  return { created, updated, removed }
}

export async function syncSubsonicRemotePlaylists(sourceId: number, playlists: SubsonicRemotePlaylistSyncInput[],
  options: { persist?: boolean } = {}): Promise<{ created: number; updated: number; removed: number }> {
  return applyRemotePlaylists({ provider: 'subsonic', sourceId }, playlists.map(p => ({ id: p.source_playlist_id,
    name: p.name, tracks: p.tracks, writable: false })), { ...options, prune: true })
}

export async function renamePlaylist(id: number, name: string): Promise<void> {
  if (!db) return
  db.run('UPDATE playlists SET name = ?, updated_at = ? WHERE id = ?', [name, Date.now(), id])
  await saveDatabase()
}

export async function deletePlaylist(id: number): Promise<void> {
  if (!db) return
  // Tombstone sync-eligible playlists so a mobile LAN sync propagates the
  // deletion (server-mirrored playlists are excluded from that sync).
  const row = db.get<{ sync_uid?: unknown; remote_source_id?: unknown }>(
    'SELECT sync_uid, remote_source_id FROM playlists WHERE id = ?',
    [id]
  )
  if (
    row &&
    typeof row.sync_uid === 'string' &&
    row.sync_uid.length > 0 &&
    (row.remote_source_id === null || row.remote_source_id === undefined)
  ) {
    db.run('INSERT OR REPLACE INTO playlist_tombstones (sync_uid, deleted_at) VALUES (?, ?)', [row.sync_uid, Date.now()])
  }
  db.run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [id])
  db.run('DELETE FROM playlists WHERE id = ?', [id])
  await saveDatabase()
}

export async function markPlaylistPlayed(id: number): Promise<void> {
  if (!db) return
  if (id <= 0) return
  db.run('UPDATE playlists SET last_played_at = ? WHERE id = ?', [Date.now(), id])
  await saveDatabase()
}

export function getPlaylistTracks(playlistId: number): DbTrack[] {
  if (!isPlaylistVisible(playlistId)) return []
  if (getPlaylistKindById(playlistId) === 'dynamic') {
    return getDynamicPlaylistTracksForId(playlistId)
  }

  return readEffectiveTracks(`
    SELECT ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    ${EFFECTIVE_TRACK_FROM_CLAUSE}
    INNER JOIN playlist_tracks pt ON pt.track_path = t.path
    WHERE pt.playlist_id = ${playlistId}
    ORDER BY pt.position ASC, pt.id ASC
  `, undefined, [], true)
}

type PlaylistTrackEntryRow = Partial<DbTrackRow> & {
  playlist_track_id?: unknown
  playlist_track_path?: unknown
  playlist_position?: unknown
  playlist_added_at?: unknown
  fallback_title?: unknown
  fallback_artist?: unknown
  fallback_album?: unknown
}

function getDynamicPlaylistTrackEntries(playlistId: number): PlaylistTrackEntry[] {
  return getDynamicPlaylistTracksForId(playlistId).map((track, index) => ({
    id: -(index + 1),
    track_path: track.path,
    position: index,
    added_at: track.added_at,
    missing: false,
    title: null,
    artist: null,
    album: null,
    track
  }))
}

export function getPlaylistTrackEntries(playlistId: number): PlaylistTrackEntry[] {
  if (!isPlaylistVisible(playlistId)) return []
  if (!db) return []
  if (!Number.isInteger(playlistId) || playlistId <= 0) return []
  if (getPlaylistKindById(playlistId) === 'dynamic') {
    return getDynamicPlaylistTrackEntries(playlistId)
  }

  const rows = db.all<PlaylistTrackEntryRow>(`
    SELECT
      pt.id AS playlist_track_id,
      pt.track_path AS playlist_track_path,
      pt.position AS playlist_position,
      pt.added_at AS playlist_added_at,
      pt.fallback_title AS fallback_title,
      pt.fallback_artist AS fallback_artist,
      pt.fallback_album AS fallback_album,
      ${EFFECTIVE_TRACK_SELECT_COLUMNS}
    FROM playlist_tracks pt
    LEFT JOIN tracks t ON t.path = pt.track_path
    LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
    WHERE pt.playlist_id = ?
    ORDER BY pt.position ASC, pt.id ASC
  `, [playlistId])

  const availableRows: DbTrackRow[] = []
  for (const row of rows) {
    if (typeof row.path === 'string' && Number(row.id) > 0) {
      availableRows.push(row as DbTrackRow)
    }
  }
  const tracksByPath = new Map(attachAlbumIdentityKeys(availableRows, undefined, undefined, true).map((track) => [track.path, track]))

  return rows.map((row, index) => {
    const entryId = Number(row.playlist_track_id)
    const position = Number(row.playlist_position)
    const addedAt = Number(row.playlist_added_at)
    const trackPath = typeof row.playlist_track_path === 'string' ? row.playlist_track_path : ''
    if (!Number.isInteger(entryId) || entryId <= 0 || !trackPath) {
      throw new Error('Invalid playlist track rows for playlist entry lookup.')
    }

    const track = tracksByPath.get(trackPath) ?? null
    return {
      id: entryId,
      track_path: trackPath,
      position: Number.isFinite(position) ? position : index,
      added_at: Number.isFinite(addedAt) ? addedAt : 0,
      missing: track === null,
      title: typeof row.fallback_title === 'string' && row.fallback_title.trim().length > 0 ? row.fallback_title : null,
      artist: typeof row.fallback_artist === 'string' && row.fallback_artist.trim().length > 0 ? row.fallback_artist : null,
      album: typeof row.fallback_album === 'string' && row.fallback_album.trim().length > 0 ? row.fallback_album : null,
      track
    }
  })
}

interface PlaylistEntryInsertInput {
  trackPath: string
  fallbackTitle?: string | null
  fallbackArtist?: string | null
  fallbackAlbum?: string | null
}

async function addPlaylistEntries(
  playlistId: number,
  entries: PlaylistEntryInsertInput[],
  options: { preserveOccurrences?: boolean } = {}
): Promise<void> {
  if (!db || entries.length === 0) return

  const normalizedEntries: PlaylistEntryInsertInput[] = []
  for (const entry of entries) {
    const trackPath = typeof entry.trackPath === 'string' ? entry.trackPath.trim() : ''
    if (!trackPath) continue
    normalizedEntries.push({
      trackPath,
      fallbackTitle: normalizeOptionalTextField(entry.fallbackTitle ?? null),
      fallbackArtist: normalizeOptionalTextField(entry.fallbackArtist ?? null),
      fallbackAlbum: normalizeOptionalTextField(entry.fallbackAlbum ?? null)
    })
  }
  if (normalizedEntries.length === 0) return

  let pendingEntries = normalizedEntries
  if (!options.preserveOccurrences) {
    const existingTrackPaths = new Set<string>()
    for (const row of db.iterate<{ track_path?: unknown }>('SELECT track_path FROM playlist_tracks WHERE playlist_id = ?', [playlistId])) {
      if (typeof row.track_path === 'string' && row.track_path.length > 0) {
        existingTrackPaths.add(row.track_path)
      }
    }

    const seenTrackPaths = new Set(existingTrackPaths)
    pendingEntries = normalizedEntries.filter((entry) => {
      if (seenTrackPaths.has(entry.trackPath)) return false
      seenTrackPaths.add(entry.trackPath)
      return true
    })
  }
  if (pendingEntries.length === 0) return

  const maxPosRow = db.get<{ max_pos?: unknown }>('SELECT COALESCE(MAX(position), -1) as max_pos FROM playlist_tracks WHERE playlist_id = ?', [playlistId])
  const maxPos = typeof maxPosRow?.max_pos === 'number' ? maxPosRow.max_pos : -1
  let position = maxPos + 1
  const now = Date.now()
  for (const entry of pendingEntries) {
    db.run(
      'INSERT INTO playlist_tracks (playlist_id, track_path, position, added_at, fallback_title, fallback_artist, fallback_album) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [playlistId, entry.trackPath, position++, now, entry.fallbackTitle ?? null, entry.fallbackArtist ?? null, entry.fallbackAlbum ?? null]
    )
  }
  db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, playlistId])
  await saveDatabase()
}

export async function addToPlaylist(playlistId: number, trackPaths: string[]): Promise<void> {
  await insertTracksIntoPlaylist(playlistId, trackPaths, 'end')
}

export async function insertTracksIntoPlaylist(
  playlistId: number,
  trackPaths: string[],
  requestedPosition: PlaylistInsertPosition
): Promise<PlaylistInsertResult> {
  const emptyResult = (): PlaylistInsertResult => ({
    insertedEntryIds: [],
    insertedTrackPaths: [],
    skippedTrackPaths: []
  })
  if (!db) return emptyResult()
  if (!Number.isInteger(playlistId) || playlistId <= 0 || getPlaylistKindById(playlistId) === null) {
    throw new Error('Playlist not found.')
  }
  assertNormalPlaylist(playlistId, 'accept manual tracks')
  if (!Array.isArray(trackPaths) || trackPaths.length === 0) return emptyResult()

  const existingRows = db.all<{ id?: unknown; track_path?: unknown }>(`
    SELECT id, track_path
    FROM playlist_tracks
    WHERE playlist_id = ?
    ORDER BY position ASC, id ASC
  `, [playlistId])
  const existingTrackPaths = new Set(
    existingRows
      .map((row) => typeof row.track_path === 'string' ? row.track_path : '')
      .filter(Boolean)
  )
  const pendingTrackPaths: string[] = []
  const skippedTrackPaths: string[] = []
  const seenTrackPaths = new Set(existingTrackPaths)
  for (const rawTrackPath of trackPaths) {
    const trackPath = typeof rawTrackPath === 'string' ? rawTrackPath.trim() : ''
    if (!trackPath) continue
    if (seenTrackPaths.has(trackPath)) {
      skippedTrackPaths.push(trackPath)
      continue
    }
    seenTrackPaths.add(trackPath)
    pendingTrackPaths.push(trackPath)
  }
  if (pendingTrackPaths.length === 0) {
    return { ...emptyResult(), skippedTrackPaths }
  }

  const position = requestedPosition === 'end'
    ? existingRows.length
    : Math.min(existingRows.length, Math.max(0, Math.trunc(Number(requestedPosition))))
  if (!Number.isFinite(position)) {
    throw new Error('Playlist insertion position is invalid.')
  }

  const insertedEntryIds: number[] = []
  const now = Date.now()
  beginLibraryWriteTransaction()
  try {
    for (let index = 0; index < pendingTrackPaths.length; index += 1) {
      const insert = db.run(
        'INSERT INTO playlist_tracks (playlist_id, track_path, position, added_at, fallback_title, fallback_artist, fallback_album) VALUES (?, ?, ?, ?, NULL, NULL, NULL)',
        [playlistId, pendingTrackPaths[index], existingRows.length + index, now]
      )
      const entryId = Number(insert.lastInsertRowid)
      if (!Number.isInteger(entryId) || entryId <= 0) {
        throw new Error('Failed to create playlist entry.')
      }
      insertedEntryIds.push(entryId)
    }

    const existingEntryIds = existingRows.map((row) => Number(row.id))
    if (existingEntryIds.some((entryId) => !Number.isInteger(entryId) || entryId <= 0)) {
      throw new Error('Invalid playlist track rows for insertion operation.')
    }
    const orderedEntryIds = [
      ...existingEntryIds.slice(0, position),
      ...insertedEntryIds,
      ...existingEntryIds.slice(position)
    ]
    orderedEntryIds.forEach((entryId, index) => {
      db!.run('UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND id = ?', [index, playlistId, entryId])
    })
    db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, playlistId])
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }
  await saveDatabase()
  return {
    insertedEntryIds,
    insertedTrackPaths: pendingTrackPaths,
    skippedTrackPaths
  }
}

export async function movePlaylistEntries(
  playlistId: number,
  entryIds: number[],
  requestedPosition: number
): Promise<PlaylistMoveResult> {
  if (!db) return { changed: false }
  if (!Number.isInteger(playlistId) || playlistId <= 0 || getPlaylistKindById(playlistId) === null) {
    throw new Error('Playlist not found.')
  }
  assertNormalPlaylist(playlistId, 'reorder tracks manually')
  if (!Array.isArray(entryIds) || entryIds.length === 0) return { changed: false }
  if (!Number.isFinite(requestedPosition)) {
    throw new Error('Playlist move position is invalid.')
  }

  const orderedRows = db.all<{ id?: unknown }>(`
    SELECT id
    FROM playlist_tracks
    WHERE playlist_id = ?
    ORDER BY position ASC, id ASC
  `, [playlistId])
  const currentEntryIds = orderedRows.map((row) => Number(row.id))
  if (currentEntryIds.some((entryId) => !Number.isInteger(entryId) || entryId <= 0)) {
    throw new Error('Invalid playlist track rows for move operation.')
  }

  const currentEntryIdSet = new Set(currentEntryIds)
  const movedEntryIdSet = new Set<number>()
  for (const entryId of entryIds) {
    if (!Number.isInteger(entryId) || entryId <= 0 || !currentEntryIdSet.has(entryId) || movedEntryIdSet.has(entryId)) {
      throw new Error('Playlist move payload does not match current playlist content.')
    }
    movedEntryIdSet.add(entryId)
  }

  const clampedPosition = Math.min(currentEntryIds.length, Math.max(0, Math.trunc(requestedPosition)))
  const removedBeforeTarget = currentEntryIds
    .slice(0, clampedPosition)
    .reduce((count, entryId) => count + (movedEntryIdSet.has(entryId) ? 1 : 0), 0)
  const remainingEntryIds = currentEntryIds.filter((entryId) => !movedEntryIdSet.has(entryId))
  const adjustedPosition = Math.min(
    remainingEntryIds.length,
    Math.max(0, clampedPosition - removedBeforeTarget)
  )
  const orderedEntryIds = [
    ...remainingEntryIds.slice(0, adjustedPosition),
    ...entryIds,
    ...remainingEntryIds.slice(adjustedPosition)
  ]
  const changed = orderedEntryIds.some((entryId, index) => entryId !== currentEntryIds[index])
  if (!changed) return { changed: false }

  const now = Date.now()
  beginLibraryWriteTransaction()
  try {
    orderedEntryIds.forEach((entryId, index) => {
      db!.run('UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND id = ?', [index, playlistId, entryId])
    })
    db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, playlistId])
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }
  await saveDatabase()
  return { changed: true }
}

export async function removeFromPlaylist(playlistId: number, trackPath: string): Promise<void> {
  if (!db) return
  assertNormalPlaylist(playlistId, 'remove tracks manually')
  db.run('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_path = ?', [playlistId, trackPath])
  renumberPlaylistEntries(playlistId)
  db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), playlistId])
  await saveDatabase()
}

function renumberPlaylistEntries(playlistId: number): void {
  if (!db) return
  const idRows: Array<{ id?: unknown }> = []
  for (const row of db.iterate<{ id?: unknown }>('SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, id ASC', [playlistId])) {
    idRows.push(row)
  }
  idRows.forEach((row, i) => {
    db!.run('UPDATE playlist_tracks SET position = ? WHERE id = ?', [i, row.id])
  })
}

export async function removePlaylistEntry(playlistId: number, entryId: number): Promise<void> {
  if (!db) return
  assertNormalPlaylist(playlistId, 'remove tracks manually')
  if (!Number.isInteger(entryId) || entryId <= 0) return

  const result = db.run('DELETE FROM playlist_tracks WHERE playlist_id = ? AND id = ?', [playlistId, entryId])
  if (result.changes <= 0) return

  renumberPlaylistEntries(playlistId)
  db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), playlistId])
  await saveDatabase()
}

export async function moveCompanionApiPlaylistTrack(
  playlistId: number,
  trackPath: string,
  requestedPosition: number
): Promise<boolean> {
  if (!db || !isCompanionApiPlaylistWritable(playlistId)) return false
  if (typeof trackPath !== 'string' || !trackPath || !Number.isInteger(requestedPosition) || requestedPosition < 0) {
    return false
  }

  const rows = db.all<{ id?: unknown; track_path?: unknown }>(`
    SELECT id, track_path
    FROM playlist_tracks
    WHERE playlist_id = ?
    ORDER BY position ASC, id ASC
  `, [playlistId])
  const currentIndex = rows.findIndex((row) => row.track_path === trackPath)
  if (currentIndex < 0) return false

  const [moved] = rows.splice(currentIndex, 1)
  const targetIndex = Math.min(requestedPosition, rows.length)
  rows.splice(targetIndex, 0, moved)
  const now = Date.now()
  beginLibraryWriteTransaction()
  try {
    rows.forEach((row, index) => {
      db!.run('UPDATE playlist_tracks SET position = ? WHERE id = ?', [index, row.id])
    })
    db!.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, playlistId])
    commitLibraryWriteTransaction()
  } catch (error) {
    rollbackLibraryWriteTransaction()
    throw error
  }
  await saveDatabase()
  return true
}

export async function reassociatePlaylistEntry(
  playlistId: number,
  entryId: number,
  targetTrackPath: string
): Promise<void> {
  if (!db) throw new Error('Database not initialized')
  if (!Number.isInteger(playlistId) || playlistId <= 0) {
    throw new Error('Playlist not found.')
  }
  if (!Number.isInteger(entryId) || entryId <= 0) {
    throw new Error('Playlist entry not found.')
  }

  const playlistKind = getPlaylistKindById(playlistId)
  if (playlistKind === null) {
    throw new Error('Playlist not found.')
  }
  if (playlistKind !== 'normal') {
    throw new Error('Dynamic playlists cannot change associated files.')
  }

  const entry = db.get<{ track_path?: unknown; indexed_track_path?: unknown }>(`
    SELECT pt.track_path, t.path AS indexed_track_path
    FROM playlist_tracks pt
    LEFT JOIN tracks t ON t.path = pt.track_path
    WHERE pt.playlist_id = ? AND pt.id = ?
    LIMIT 1
  `, [playlistId, entryId])
  if (!entry) {
    throw new Error('Playlist entry not found.')
  }
  if (typeof entry.indexed_track_path === 'string') {
    throw new Error('Only missing playlist entries can change their associated file.')
  }

  const normalizedTargetPath = typeof targetTrackPath === 'string' ? targetTrackPath.trim() : ''
  const targetTrack = normalizedTargetPath ? getTrackByPath(normalizedTargetPath) : null
  if (!targetTrack || targetTrack.source_type !== 'local' || targetTrack.is_available !== 1) {
    throw new Error("That file isn't in your Astra library. Add or rescan its folder first.")
  }

  db.run(`
    UPDATE playlist_tracks
    SET track_path = ?, fallback_title = ?, fallback_artist = ?, fallback_album = ?
    WHERE playlist_id = ? AND id = ?
  `, [targetTrack.path, targetTrack.title, targetTrack.artist, targetTrack.album, playlistId, entryId])
  db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), playlistId])
  await saveDatabase()
}

export async function reorderPlaylistEntries(playlistId: number, orderedEntryIds: number[]): Promise<void> {
  if (!db) return
  if (!Number.isInteger(playlistId) || playlistId <= 0) return
  assertNormalPlaylist(playlistId, 'reorder tracks manually')
  if (!Array.isArray(orderedEntryIds) || orderedEntryIds.length === 0) return

  const existingEntryIds: number[] = []

  for (const row of db.iterate<{ id?: unknown }>('SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, id ASC', [playlistId])) {
    const rowId = Number(row.id)
    if (!Number.isInteger(rowId) || rowId <= 0) {
      throw new Error('Invalid playlist track rows for reorder operation.')
    }
    existingEntryIds.push(rowId)
  }

  if (existingEntryIds.length === 0) {
    throw new Error('Cannot reorder an empty playlist.')
  }

  if (orderedEntryIds.length !== existingEntryIds.length) {
    throw new Error('Playlist reorder payload length does not match current playlist tracks.')
  }

  const existingEntryIdSet = new Set(existingEntryIds)
  const orderedEntryIdSet = new Set<number>()
  for (const entryId of orderedEntryIds) {
    if (!Number.isInteger(entryId) || entryId <= 0) {
      throw new Error('Playlist reorder payload contains an invalid entry id.')
    }
    if (!existingEntryIdSet.has(entryId) || orderedEntryIdSet.has(entryId)) {
      throw new Error('Playlist reorder payload does not match current playlist content.')
    }
    orderedEntryIdSet.add(entryId)
  }

  const now = Date.now()
  for (let index = 0; index < orderedEntryIds.length; index += 1) {
    db.run('UPDATE playlist_tracks SET position = ? WHERE id = ?', [index, orderedEntryIds[index]])
  }
  db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, playlistId])

  await saveDatabase()
}

function normalizePlaylistCoverExtension(imagePath: string): string {
  const rawExtension = extname(imagePath).toLowerCase()
  if (rawExtension === '.png') return '.png'
  if (rawExtension === '.webp') return '.webp'
  if (rawExtension === '.gif') return '.gif'
  if (rawExtension === '.bmp') return '.bmp'
  if (rawExtension === '.jpg' || rawExtension === '.jpeg') return '.jpg'
  return '.jpg'
}

export async function setPlaylistCustomCoverFromFile(playlistId: number, imagePath: string): Promise<void> {
  if (!db || playlistId <= 0) return

  const normalizedPath = imagePath.trim()
  if (!normalizedPath) return

  const imageData = await readFile(normalizedPath)
  if (imageData.length === 0) return

  const extension = normalizePlaylistCoverExtension(normalizedPath)
  const contentHash = createHash('sha256').update(imageData).digest('hex')
  const fileName = `${contentHash}${extension}`
  const prefixedHash = `${PLAYLIST_COVER_HASH_PREFIX}${fileName}`
  const targetPath = join(playlistCoverDir, fileName)

  try {
    await writeFile(targetPath, imageData, { flag: 'wx' })
  } catch (error: unknown) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
  }

  db.run('UPDATE playlists SET custom_cover_hash = ?, updated_at = ? WHERE id = ?', [prefixedHash, Date.now(), playlistId])
  await saveDatabase()
}

export async function clearPlaylistCustomCover(playlistId: number): Promise<void> {
  if (!db || playlistId <= 0) return
  db.run('UPDATE playlists SET custom_cover_hash = NULL, updated_at = ? WHERE id = ?', [Date.now(), playlistId])
  await saveDatabase()
}

export function getPlaylistsContainingTrack(trackPath: string): number[] {
  if (!db) return []
  const ids: number[] = []
  for (const row of db.iterate<{ playlist_id?: unknown }>('SELECT DISTINCT playlist_id FROM playlist_tracks WHERE track_path = ? ORDER BY playlist_id', [trackPath])) {
    const playlistId = Number(row.playlist_id)
    if (Number.isFinite(playlistId) && playlistId > 0 && isPlaylistVisible(playlistId)) {
      ids.push(playlistId)
    }
  }
  return ids
}

export interface PlaylistTrackMembershipSummary {
  playlistId: number
  matchedTrackCount: number
}

export function getPlaylistsContainingTracks(trackPaths: string[]): PlaylistTrackMembershipSummary[] {
  if (!db || !Array.isArray(trackPaths) || trackPaths.length === 0) return []

  const uniqueTrackPaths: string[] = []
  const seen = new Set<string>()
  for (const trackPath of trackPaths) {
    if (typeof trackPath !== 'string') continue
    const normalizedPath = trackPath.trim()
    if (!normalizedPath || seen.has(normalizedPath)) continue
    seen.add(normalizedPath)
    uniqueTrackPaths.push(normalizedPath)
  }
  if (uniqueTrackPaths.length === 0) return []

  const summaryByPlaylistId = new Map<number, number>()
  for (let offset = 0; offset < uniqueTrackPaths.length; offset += SQLITE_SAFE_MAX_VARIABLES) {
    const chunk = uniqueTrackPaths.slice(offset, offset + SQLITE_SAFE_MAX_VARIABLES)
    const placeholders = chunk.map(() => '?').join(',')
    const rows = db.all<{ playlist_id?: unknown; matched_track_count?: unknown }>(`
      SELECT playlist_id, COUNT(DISTINCT track_path) AS matched_track_count
      FROM playlist_tracks
      WHERE track_path IN (${placeholders})
      GROUP BY playlist_id
      ORDER BY playlist_id
    `, chunk)

    for (const row of rows) {
      const playlistId = Number(row.playlist_id)
      const matchedTrackCount = Number(row.matched_track_count)
      if (!Number.isInteger(playlistId) || playlistId <= 0 || !Number.isFinite(matchedTrackCount) || matchedTrackCount <= 0) {
        continue
      }
      summaryByPlaylistId.set(playlistId, (summaryByPlaylistId.get(playlistId) ?? 0) + matchedTrackCount)
    }
  }

  return Array.from(summaryByPlaylistId.entries())
    .filter(([id]) => isPlaylistVisible(id))
    .sort((left, right) => left[0] - right[0])
    .map(([playlistId, matchedTrackCount]) => ({ playlistId, matchedTrackCount }))
}

interface PlaylistImportLookupIndex {
  exactPath: Map<string, string>
  caseInsensitivePath: Map<string, string | null>
  metadataByTitleArtistAlbum: Map<string, string | null>
  metadataByTitleArtist: Map<string, string | null>
  metadataByTitle: Map<string, string | null>
}

type MetadataMatchResult =
  | { kind: 'matched'; trackPath: string }
  | { kind: 'ambiguous' }
  | { kind: 'none' }

interface TrackReferenceQuery {
  path?: string | null
  title?: string | null
  artist?: string | null
  album?: string | null
}

function buildPlaylistImportLookupIndex(
  tracks: Array<Pick<DbTrackRow, 'path' | 'title' | 'artist' | 'artist_names_json' | 'album' | 'album_artist_names_json'>>
): PlaylistImportLookupIndex {
  const index: PlaylistImportLookupIndex = {
    exactPath: new Map(),
    caseInsensitivePath: new Map(),
    metadataByTitleArtistAlbum: new Map(),
    metadataByTitleArtist: new Map(),
    metadataByTitle: new Map()
  }

  for (const track of tracks) {
    const normalizedTrackPath = normalizePlaylistPathForLookup(track.path)
    if (normalizedTrackPath) {
      index.exactPath.set(normalizedTrackPath, track.path)
      upsertUniqueLookupEntry(index.caseInsensitivePath, normalizedTrackPath.toLocaleLowerCase(), track.path)
    }

    const titleKey = normalizeKey(track.title)
    const artistKeys = new Set<string>()
    const displayArtistKey = normalizeKey(track.artist)
    if (displayArtistKey) artistKeys.add(displayArtistKey)
    for (const artistName of getParsedTrackArtistNames(track)) {
      const key = normalizeKey(artistName)
      if (key) artistKeys.add(key)
    }
    for (const artistName of getParsedAlbumArtistNames(track)) {
      const key = normalizeKey(artistName)
      if (key) artistKeys.add(key)
    }
    const albumKey = normalizeKey(track.album)

    if (titleKey) {
      upsertUniqueLookupEntry(index.metadataByTitle, titleKey, track.path)
    }
    for (const artistKey of artistKeys) {
      if (titleKey && artistKey) {
        upsertUniqueLookupEntry(index.metadataByTitleArtist, `${titleKey}\u0000${artistKey}`, track.path)
      }
      if (titleKey && artistKey && albumKey) {
        upsertUniqueLookupEntry(index.metadataByTitleArtistAlbum, `${titleKey}\u0000${artistKey}\u0000${albumKey}`, track.path)
      }
    }
  }

  return index
}

function upsertUniqueLookupEntry(map: Map<string, string | null>, key: string, value: string): void {
  if (!key) return
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, value)
    return
  }
  if (existing !== value) {
    map.set(key, null)
  }
}

function matchPlaylistEntryByMetadata(entry: ParsedPlaylistEntry, index: PlaylistImportLookupIndex): MetadataMatchResult {
  const titleKey = normalizeKey(entry.title ?? '')
  if (!titleKey) {
    return { kind: 'none' }
  }

  const artistKey = normalizeKey(entry.artist ?? '')
  const albumKey = normalizeKey(entry.album ?? '')

  if (artistKey && albumKey) {
    const candidate = index.metadataByTitleArtistAlbum.get(`${titleKey}\u0000${artistKey}\u0000${albumKey}`)
    if (typeof candidate === 'string') return { kind: 'matched', trackPath: candidate }
    if (candidate === null) return { kind: 'ambiguous' }
  }

  if (artistKey) {
    const candidate = index.metadataByTitleArtist.get(`${titleKey}\u0000${artistKey}`)
    if (typeof candidate === 'string') return { kind: 'matched', trackPath: candidate }
    if (candidate === null) return { kind: 'ambiguous' }
  }

  const titleOnlyCandidate = index.metadataByTitle.get(titleKey)
  if (typeof titleOnlyCandidate === 'string') return { kind: 'matched', trackPath: titleOnlyCandidate }
  if (titleOnlyCandidate === null) return { kind: 'ambiguous' }

  return { kind: 'none' }
}

// Shared identity resolver for playlist imports, mobile sync, and recovery of
// path-keyed library state. A real path is stronger than metadata; metadata
// then follows the same permissive-but-unambiguous tiers playlist import uses.
function matchTrackReference(entry: TrackReferenceQuery, index: PlaylistImportLookupIndex): MetadataMatchResult {
  const sourcePath = typeof entry.path === 'string' ? entry.path.trim() : ''
  let pathWasAmbiguous = false
  if (sourcePath) {
    const normalizedPath = normalizePlaylistPathForLookup(sourcePath)
    if (normalizedPath) {
      const exact = index.exactPath.get(normalizedPath)
      if (exact) return { kind: 'matched', trackPath: exact }
      const caseInsensitive = index.caseInsensitivePath.get(normalizedPath.toLocaleLowerCase())
      if (typeof caseInsensitive === 'string') return { kind: 'matched', trackPath: caseInsensitive }
      pathWasAmbiguous = caseInsensitive === null
    }
  }

  const metadataMatch = matchPlaylistEntryByMetadata({
    title: entry.title ?? undefined,
    artist: entry.artist ?? undefined,
    album: entry.album ?? undefined
  }, index)
  if (metadataMatch.kind !== 'none') return metadataMatch
  return pathWasAmbiguous ? { kind: 'ambiguous' } : metadataMatch
}

function deriveImportedPlaylistName(filePath: string): string {
  const rawName = basename(filePath, extname(filePath)).trim()
  return rawName.length > 0 ? rawName : 'Imported Playlist'
}

function normalizePreservedPlaylistImportEntryPath(rawPath: string): string | null {
  const normalized = stripPlaylistEntryOuterQuotes(rawPath.trim())
  return normalized.length > 0 ? normalized : null
}

const SYSTEM_FAVORITES_PLAYLIST_ID = -1

interface PlaylistM3uExportEntry {
  trackPath: string
  title: string | null
  artist: string | null
  duration: number | null
  sourceType: TrackSourceType | null
}

function derivePlaylistExportFormat(filePath: string): 'm3u' | 'm3u8' {
  const extension = extname(filePath).toLowerCase()
  if (extension === '.m3u') return 'm3u'
  if (extension === '.m3u8') return 'm3u8'
  throw new Error('Unsupported playlist export format. Use .m3u or .m3u8.')
}

function isWindowsAbsolutePlaylistPath(inputPath: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(inputPath)
    || /^\\\\[^\\]/.test(inputPath)
    || /^\/\/[^/]/.test(inputPath)
}

function hasNonFilePlaylistUriScheme(inputPath: string): boolean {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(inputPath)
  if (!schemeMatch || isWindowsAbsolutePlaylistPath(inputPath)) return false
  return schemeMatch[1].toLocaleLowerCase() !== 'file'
}

function canWriteRelativeM3uPath(inputPath: string): boolean {
  if (process.platform !== 'win32' && isWindowsAbsolutePlaylistPath(inputPath)) {
    return false
  }
  return isAbsolutePath(inputPath)
}

function normalizeM3uLineValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

function normalizeM3uPathValue(value: string): string {
  return normalizeM3uLineValue(value).replace(/\\/g, '/')
}

function basenameFromPlaylistPath(value: string): string {
  const normalized = normalizeM3uLineValue(value)
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || normalized
}

function formatM3uDuration(duration: number | null): number {
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
    return -1
  }
  return Math.max(0, Math.round(duration))
}

function formatM3uDisplayTitle(entry: PlaylistM3uExportEntry): string {
  const title = normalizeM3uLineValue(entry.title ?? '')
  const artist = normalizeM3uLineValue(entry.artist ?? '')

  if (title && artist) return `${artist} - ${title}`
  if (title) return title
  if (artist) return artist
  return basenameFromPlaylistPath(entry.trackPath)
}

function formatM3uEntryPath(entry: PlaylistM3uExportEntry, exportFilePath: string): string {
  const rawPath = normalizeM3uLineValue(entry.trackPath)
  if (!rawPath) return rawPath

  if (entry.sourceType === 'local' && canWriteRelativeM3uPath(rawPath)) {
    const relativeExportPath = relativePath(dirname(exportFilePath), rawPath)
    if (relativeExportPath && !isAbsolutePath(relativeExportPath)) {
      return normalizeM3uPathValue(relativeExportPath)
    }
  }

  return normalizeM3uPathValue(rawPath)
}

function serializePlaylistEntriesToM3u(entries: PlaylistM3uExportEntry[], exportFilePath: string): string {
  const lines = ['#EXTM3U']

  for (const entry of entries) {
    const entryPath = formatM3uEntryPath(entry, exportFilePath)
    if (!entryPath) continue

    lines.push(`#EXTINF:${formatM3uDuration(entry.duration)},${formatM3uDisplayTitle(entry)}`)
    lines.push(entryPath)
  }

  return `${lines.join('\n')}\n`
}

function getPlaylistM3uExportEntries(playlistId: number): PlaylistM3uExportEntry[] {
  if (!db) throw new Error('Database not initialized')
  if (!Number.isInteger(playlistId)) {
    throw new Error('Playlist id is required.')
  }

  if (playlistId === SYSTEM_FAVORITES_PLAYLIST_ID) {
    return getFavorites().map((track) => ({
      trackPath: track.path,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      sourceType: track.source_type
    }))
  }

  if (playlistId <= 0) {
    throw new Error('Playlist id is required.')
  }

  const playlistRow = db.get<{ id?: unknown }>('SELECT id FROM playlists WHERE id = ? LIMIT 1', [playlistId])
  if (!playlistRow) {
    throw new Error('Playlist not found.')
  }

  return getPlaylistTrackEntries(playlistId).map((entry) => ({
    trackPath: entry.track_path,
    title: entry.track?.title ?? entry.title,
    artist: entry.track?.artist ?? entry.artist,
    duration: entry.track?.duration ?? null,
    sourceType: entry.track?.source_type ?? (hasNonFilePlaylistUriScheme(entry.track_path) ? null : 'local')
  }))
}

function countPotentiallyNonPortableM3uEntries(entries: PlaylistM3uExportEntry[]): number {
  return entries.reduce((count, entry) => {
    if (entry.sourceType && entry.sourceType !== 'local') {
      return count + 1
    }
    if (entry.sourceType === null && hasNonFilePlaylistUriScheme(entry.trackPath)) {
      return count + 1
    }
    return count
  }, 0)
}

export async function exportPlaylistToM3u(playlistId: number, filePath: string): Promise<PlaylistExportResult> {
  if (!db) throw new Error('Database not initialized')

  const exportFilePath = filePath.trim()
  if (!exportFilePath) {
    throw new Error('Playlist export file path is required.')
  }

  const format = derivePlaylistExportFormat(exportFilePath)
  const entries = getPlaylistM3uExportEntries(playlistId)
  const warnings: string[] = []
  const nonPortableEntryCount = countPotentiallyNonPortableM3uEntries(entries)
  if (nonPortableEntryCount > 0) {
    warnings.push(`${nonPortableEntryCount} entries reference remote or app-specific locations and may not work outside Astra.`)
  }

  await writeFile(exportFilePath, serializePlaylistEntriesToM3u(entries, exportFilePath), 'utf-8')

  return {
    filePath: exportFilePath,
    format,
    playlistId,
    exportedCount: entries.length,
    warnings
  }
}

interface MissingPlaylistReferenceRow {
  id?: unknown
  playlist_id?: unknown
  track_path?: unknown
  fallback_title?: unknown
  fallback_artist?: unknown
  fallback_album?: unknown
}

interface OrphanListeningReferenceRow {
  id?: unknown
  track_path?: unknown
  title?: unknown
  artist?: unknown
  album?: unknown
}

interface StalePathResolutionState {
  targets: Set<string>
  unresolved: boolean
}

/**
 * Reattaches references whose original track row has already disappeared. Listening
 * sessions and playlist rows retain metadata snapshots, which makes this a best-effort
 * upgrade path for libraries that were reorganized before path recovery existed.
 *
 * Individual rows are safe to relink on their own unique match. Path-keyed state is broader
 * (ratings, favorites, play origins, recent plays...), so it moves only when every saved
 * identity for that stale path resolves and all of them agree on one target.
 */
function reconcileMissingTrackReferencesByMetadata(): number {
  if (!db) return 0

  const playlistRows = db.all<MissingPlaylistReferenceRow>(`
    SELECT
      pt.id,
      pt.playlist_id,
      pt.track_path,
      pt.fallback_title,
      pt.fallback_artist,
      pt.fallback_album
    FROM playlist_tracks pt
    LEFT JOIN tracks t ON t.path = pt.track_path
    WHERE t.path IS NULL
      AND pt.fallback_title IS NOT NULL
      AND TRIM(pt.fallback_title) <> ''
    ORDER BY pt.playlist_id ASC, pt.position ASC, pt.id ASC
  `)
  const sessionRows = db.all<OrphanListeningReferenceRow>(`
    SELECT id, track_path, title, artist, album
    FROM listening_sessions
    WHERE track_id IS NULL
      AND TRIM(title) <> ''
    ORDER BY id ASC
  `)
  if (playlistRows.length === 0 && sessionRows.length === 0) return 0

  const allTracks = readAllTrackRowsUnordered()
  const availableTracks = allTracks.filter((track) => track.is_available === 1)
  if (availableTracks.length === 0) return 0

  const lookup = buildPlaylistImportLookupIndex(availableTracks)
  const targetByPath = new Map(availableTracks.map((track) => [track.path, track]))
  const albumIdentityKeyByPath = buildAlbumIdentityKeysByPath(allTracks)
  const stalePathStates = new Map<string, StalePathResolutionState>()
  const matchedPlaylistRows: Array<{ id: number; trackPath: string }> = []
  const matchedSessionIdsByPath = new Map<string, number[]>()
  const matchByIdentity = new Map<string, MetadataMatchResult>()

  const resolveReference = (entry: TrackReferenceQuery): MetadataMatchResult => {
    const key = [entry.path ?? '', entry.title ?? '', entry.artist ?? '', entry.album ?? ''].join('\u001f')
    const cached = matchByIdentity.get(key)
    if (cached) return cached
    const match = matchTrackReference(entry, lookup)
    matchByIdentity.set(key, match)
    return match
  }

  const recordResolution = (stalePath: string, match: MetadataMatchResult): void => {
    let state = stalePathStates.get(stalePath)
    if (!state) {
      state = { targets: new Set(), unresolved: false }
      stalePathStates.set(stalePath, state)
    }
    if (match.kind === 'matched') state.targets.add(match.trackPath)
    else state.unresolved = true
  }

  for (const row of playlistRows) {
    const rowId = Number(row.id)
    const playlistId = Number(row.playlist_id)
    const stalePath = typeof row.track_path === 'string' ? row.track_path.trim() : ''
    if (
      !Number.isInteger(rowId) || rowId <= 0
      || !Number.isInteger(playlistId) || playlistId <= 0
      || !stalePath
    ) {
      continue
    }
    const match = resolveReference({
      path: stalePath,
      title: typeof row.fallback_title === 'string' ? row.fallback_title : null,
      artist: typeof row.fallback_artist === 'string' ? row.fallback_artist : null,
      album: typeof row.fallback_album === 'string' ? row.fallback_album : null
    })
    recordResolution(stalePath, match)
    if (match.kind === 'matched') matchedPlaylistRows.push({ id: rowId, trackPath: match.trackPath })
  }

  for (const row of sessionRows) {
    const rowId = Number(row.id)
    const stalePath = typeof row.track_path === 'string' ? row.track_path.trim() : ''
    if (!Number.isInteger(rowId) || rowId <= 0 || !stalePath) continue
    const match = resolveReference({
      path: stalePath,
      title: typeof row.title === 'string' ? row.title : null,
      artist: typeof row.artist === 'string' ? row.artist : null,
      album: typeof row.album === 'string' ? row.album : null
    })
    recordResolution(stalePath, match)
    if (match.kind !== 'matched') continue
    const ids = matchedSessionIdsByPath.get(match.trackPath)
    if (ids) ids.push(rowId)
    else matchedSessionIdsByPath.set(match.trackPath, [rowId])
  }

  let reconciled = 0
  const migratedTargetPaths = new Set<string>()
  for (const [stalePath, state] of stalePathStates) {
    if (state.unresolved || state.targets.size !== 1) continue
    const [targetPath] = state.targets
    if (!targetByPath.has(targetPath) || stalePath === targetPath) continue
    moveTrackChildRows(stalePath, targetPath)
    migratedTargetPaths.add(targetPath)
    reconciled += 1
  }

  for (const row of matchedPlaylistRows) {
    reconciled += db.run(
      'UPDATE playlist_tracks SET track_path = ? WHERE id = ?',
      [row.trackPath, row.id]
    ).changes
  }

  for (const [targetPath, sessionIds] of matchedSessionIdsByPath) {
    const target = targetByPath.get(targetPath)
    if (!target) continue
    const albumIdentityKey = albumIdentityKeyByPath.get(targetPath)
      ?? buildFallbackAlbumIdentityKeyFromTrack(target)
    const idsPerChunk = SQLITE_SAFE_MAX_VARIABLES - 2
    for (let offset = 0; offset < sessionIds.length; offset += idsPerChunk) {
      const chunk = sessionIds.slice(offset, offset + idsPerChunk)
      const placeholders = chunk.map(() => '?').join(', ')
      reconciled += db.run(`
        UPDATE listening_sessions
        SET track_id = ?, album_identity_key = ?
        WHERE id IN (${placeholders})
          AND track_id IS NULL
      `, [target.id, albumIdentityKey, ...chunk]).changes
    }
  }

  reconciled += recomputePlayCountsFromOrigins(Array.from(migratedTargetPaths))
  return reconciled
}

function snapshotPlaylistFallbackMetadata(track: { path: string; title: string; artist: string; album: string }): void {
  if (!db) return
  db.run(`
    UPDATE playlist_tracks
    SET
      fallback_title = CASE
        WHEN fallback_title IS NULL OR TRIM(fallback_title) = '' THEN ?
        ELSE fallback_title
      END,
      fallback_artist = CASE
        WHEN fallback_artist IS NULL OR TRIM(fallback_artist) = '' THEN ?
        ELSE fallback_artist
      END,
      fallback_album = CASE
        WHEN fallback_album IS NULL OR TRIM(fallback_album) = '' THEN ?
        ELSE fallback_album
      END
    WHERE track_path = ?
  `, [track.title, track.artist, track.album, track.path])
}

export async function importPlaylistFromFile(filePath: string): Promise<PlaylistImportResult> {
  if (!db) throw new Error('Database not initialized')

  const sourceFilePath = filePath.trim()
  if (!sourceFilePath) {
    throw new Error('Playlist file path is required.')
  }

  const content = await readFile(sourceFilePath, 'utf-8')
  const parsed = parsePlaylistDocument(sourceFilePath, content)
  const lookup = buildPlaylistImportLookupIndex(readAllTrackRowsUnordered())
  const matchedTrackPaths: string[] = []
  const playlistEntries: PlaylistEntryInsertInput[] = []
  const warnings = [...parsed.warnings]

  let matchedByPathCount = 0
  let matchedByMetadataCount = 0
  let missingEntryCount = 0
  let unmatchedCount = 0
  let ambiguousMetadataCount = 0
  let unsupportedEntryCount = 0

  for (const entry of parsed.entries) {
    let matchedTrackPath: string | null = null
    let missingTrackPath: string | null = null
    let hasUnsupportedPath = false

    if (entry.path) {
      const resolvedPaths = resolveImportedPlaylistEntryPaths(entry.path, sourceFilePath)
      if (!resolvedPaths) {
        hasUnsupportedPath = true
        missingTrackPath = normalizePreservedPlaylistImportEntryPath(entry.path)
      } else {
        missingTrackPath = resolvedPaths[0]?.normalizedPath ?? null
        for (const resolvedPath of resolvedPaths) {
          matchedTrackPath = lookup.exactPath.get(resolvedPath.normalizedPath)
            ?? null

          if (!matchedTrackPath) {
            const caseInsensitiveMatch = lookup.caseInsensitivePath.get(resolvedPath.caseInsensitivePath)
            if (typeof caseInsensitiveMatch === 'string') {
              matchedTrackPath = caseInsensitiveMatch
            }
          }

          if (matchedTrackPath) break
        }

        if (matchedTrackPath) {
          matchedByPathCount += 1
        }
      }
    }

    if (!matchedTrackPath) {
      const metadataMatch = matchPlaylistEntryByMetadata(entry, lookup)
      if (metadataMatch.kind === 'matched') {
        matchedTrackPath = metadataMatch.trackPath
        matchedByMetadataCount += 1
      } else if (metadataMatch.kind === 'ambiguous') {
        if (missingTrackPath) {
          playlistEntries.push({
            trackPath: missingTrackPath,
            fallbackTitle: entry.title ?? null,
            fallbackArtist: entry.artist ?? null,
            fallbackAlbum: entry.album ?? null
          })
          missingEntryCount += 1
          unmatchedCount += 1
          continue
        }
        ambiguousMetadataCount += 1
        if (hasUnsupportedPath) {
          unsupportedEntryCount += 1
        }
        unmatchedCount += 1
        continue
      }
    }

    if (!matchedTrackPath) {
      if (missingTrackPath) {
        playlistEntries.push({
          trackPath: missingTrackPath,
          fallbackTitle: entry.title ?? null,
          fallbackArtist: entry.artist ?? null,
          fallbackAlbum: entry.album ?? null
        })
        missingEntryCount += 1
        unmatchedCount += 1
        continue
      }
      if (hasUnsupportedPath) {
        unsupportedEntryCount += 1
      }
      unmatchedCount += 1
      continue
    }

    matchedTrackPaths.push(matchedTrackPath)
    playlistEntries.push({ trackPath: matchedTrackPath })
  }

  const importedCount = matchedTrackPaths.length
  let playlistId: number | null = null
  let playlistName: string | null = null

  if (playlistEntries.length > 0) {
    playlistName = deriveImportedPlaylistName(sourceFilePath)
    const playlist = await createPlaylist(playlistName)
    await addPlaylistEntries(playlist.id, playlistEntries, { preserveOccurrences: true })
    playlistId = playlist.id
  }

  if (unsupportedEntryCount > 0) {
    warnings.push(`${unsupportedEntryCount} entries were skipped due to unsupported path/URI formats.`)
  }
  if (ambiguousMetadataCount > 0) {
    warnings.push(`${ambiguousMetadataCount} entries were skipped due to ambiguous metadata matches.`)
  }
  if (missingEntryCount > 0) {
    warnings.push(`${missingEntryCount} unmatched entries were preserved as missing playlist tracks.`)
  }
  const unmatchedNonAmbiguous = unmatchedCount - ambiguousMetadataCount - missingEntryCount
  if (unmatchedNonAmbiguous > 0) {
    warnings.push(`${unmatchedNonAmbiguous} entries could not be matched to library tracks.`)
  }

  return {
    sourceFilePath,
    detectedFormat: parsed.detectedFormat,
    playlistId,
    playlistName,
    entriesTotal: parsed.entries.length,
    importedCount,
    missingEntryCount,
    matchedByPathCount,
    matchedByMetadataCount,
    unmatchedCount,
    ambiguousMetadataCount,
    unsupportedEntryCount,
    warnings
  }
}

interface MissingTrackCleanupRow {
  id: number
  path: string
  title: string
  artist: string
  album: string
  base_title: string
  base_artist: string
  base_album: string
}

// Remove tracks that no longer exist on disk or that should never have been
// indexed. The filesystem pass finishes before any write so moved files can be
// matched against the complete set of verified survivors and merged before delete
// triggers discard path-keyed user data.
export async function cleanupMissingTracks(options: ScanWriteOptions = {}): Promise<number> {
  const { persist = true, signal, onIssue, onCleanupDiagnostics } = options
  if (!db) return 0

  const totalStartedAt = libraryDiagnosticNow()
  const queryStartedAt = libraryDiagnosticNow()
  const tracks = db.all<MissingTrackCleanupRow>(`
    SELECT
      t.id,
      t.path,
      COALESCE(o.title, t.title) AS title,
      COALESCE(o.artist, t.artist) AS artist,
      COALESCE(o.album, t.album) AS album,
      t.title AS base_title,
      t.artist AS base_artist,
      t.album AS base_album
    FROM tracks t
    LEFT JOIN track_metadata_overrides o ON o.track_path = t.path
    WHERE t.source_type = 'local'
  `)
  const queryMs = libraryDiagnosticNow() - queryStartedAt
  let removed = 0
  let reconciled = 0
  let filesystemErrorCount = 0
  let appleDoubleTrackDeleteCount = 0
  let caseDuplicateMergeCount = 0
  let missingTrackMergeCount = 0
  let missingTrackDeleteCount = 0
  const appleDoubleTracks: MissingTrackCleanupRow[] = []
  const missingTracks: MissingTrackCleanupRow[] = []
  const survivingTrackIds = new Set<number>()
  const caseFoldedGroups = comparableFsPathFoldsCase()
    ? new Map<string, Array<{ id: number; path: string; dev: number; ino: number }>>()
    : null

  const filesystemValidationStartedAt = libraryDiagnosticNow()
  const session = options.session
  const roots = new Map<string, string>()
  for (const path of [...getLibraryFolders().map(folder => folder.path), ...(session?.roots ?? [])]) {
    roots.set(normalizeComparableFsPath(path), path)
  }
  // Resolve once per directory. The closest mapped root owns the row, including
  // nested mounts that could be offline while their parent is accessible.
  const rootByDirectory = new Map<string, string | null>()
  function owner(directory: string): string | null {
    const root = roots.get(directory)
    if (root) return root
    if (rootByDirectory.has(directory)) return rootByDirectory.get(directory)!
    const parent = dirname(directory)
    const result = parent === directory ? null : owner(parent)
    rootByDirectory.set(directory, result)
    return result
  }
  const canValidateDirectory = new Map<string, boolean>()
  function covered(directory: string): boolean {
    if (!session) return true
    if (session.unreadable.has(directory)) return false
    if (roots.has(directory)) return session.completedRoots.has(directory)
    if (canValidateDirectory.has(directory)) return canValidateDirectory.get(directory)!
    const parent = dirname(directory)
    const result = parent !== directory && covered(parent)
    canValidateDirectory.set(directory, result)
    return result
  }
  const physicalRootsToCheck = new Set<string>()
  let filesystemStatCount = 0
  for (const track of tracks) {
    throwIfScanCancelled(signal)
    const verified = session?.verified.get(track.path)
    if (!verified && (session?.failedStats.has(track.path) || !covered(normalizeComparableFsPath(dirname(track.path))))) continue
    if (isAppleDoubleFileName(basename(track.path))) {
      appleDoubleTracks.push(track)
      continue
    }
    try {
      if (!verified) filesystemStatCount++
      const trackStat = verified ?? await stat(track.path)
      survivingTrackIds.add(track.id)
      if (caseFoldedGroups) {
        const key = normalizeComparableFsPath(track.path)
        const entry = { id: track.id, path: track.path, dev: trackStat.dev, ino: trackStat.ino }
        const group = caseFoldedGroups.get(key)
        if (group) group.push(entry)
        else caseFoldedGroups.set(key, [entry])
      }
    } catch (err: unknown) {
      const code = getErrorCode(err)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        missingTracks.push(track)
        const root = owner(normalizeComparableFsPath(dirname(track.path)))
        if (root) physicalRootsToCheck.add(root)
      } else {
        filesystemErrorCount += 1
        onIssue?.(createLibraryScanIssue('cleanup', track.path, err))
        console.warn(`Failed to validate track during cleanup for ${track.path}:`, err)
      }
    }
  }
  // ENOENT for every file is also what a disconnected drive looks like. Check
  // the root immediately before treating candidate paths as removed.
  const offlineRoots = new Set<string>()
  for (const root of physicalRootsToCheck) {
    try {
      const folder = db.get<{ scan_mount_path: string | null }>('SELECT scan_mount_path FROM folders WHERE path=?', [root])
      // A v1 library may first open with its USB/NAS mount already gone. An
      // empty leftover directory cannot establish the identity of that volume.
      const unverifiedLegacyRoot = folder?.scan_mount_path === null && !tracks.some(track =>
        survivingTrackIds.has(track.id) && owner(normalizeComparableFsPath(dirname(track.path))) === root)
      if (unverifiedLegacyRoot || !(await stat(root)).isDirectory()
        || (folder?.scan_mount_path && !await scanMountIsPresent(folder.scan_mount_path))) {
        offlineRoots.add(root)
      }
    } catch (error) {
      offlineRoots.add(root)
      onIssue?.(createLibraryScanIssue('cleanup', root, error))
    }
  }
  const confirmedMissing = offlineRoots.size
    ? missingTracks.filter(track => !offlineRoots.has(owner(normalizeComparableFsPath(dirname(track.path))) ?? ''))
    : missingTracks
  const filesystemValidationMs = libraryDiagnosticNow() - filesystemValidationStartedAt

  throwIfScanCancelled(signal)
  const ownsTransaction = !db.inTransaction
  if (ownsTransaction) beginLibraryWriteTransaction()
  try {
    const mergedTargetPaths = new Set<string>()
    for (const track of appleDoubleTracks) {
      throwIfScanCancelled(signal)
      snapshotPlaylistFallbackMetadata(track)
      db.run('DELETE FROM tracks WHERE id = ?', [track.id])
      removed += 1
      appleDoubleTrackDeleteCount += 1
    }

    // Case-variant duplicate rows for one physical file (casing-only folder
    // rename, #180): stat resolves for every casing on a case-insensitive FS,
    // so the missing-file path above never prunes them. Collapse each group
    // whose rows all point at the same inode. Mixed inodes are distinct files.
    if (caseFoldedGroups) {
      for (const group of caseFoldedGroups.values()) {
        if (group.length < 2) continue
        const first = group[0]
        if (!group.every((entry) => entry.dev === first.dev && entry.ino === first.ino)) continue
        const survivor = group.reduce((lowest, entry) => (entry.id < lowest.id ? entry : lowest))
        const losers = group.filter((entry) => entry.id !== survivor.id)
        mergeDuplicateTrackRows(survivor.id, survivor.path, losers)
        mergedTargetPaths.add(survivor.path)
        for (const loser of losers) survivingTrackIds.delete(loser.id)
        removed += losers.length
        caseDuplicateMergeCount += losers.length
      }
    }

    if (confirmedMissing.length > 0) {
      const survivingTracks = readAllTrackRowsUnordered().filter((track) => (
        track.source_type === 'local'
        && track.is_available === 1
        && survivingTrackIds.has(track.id)
      ))
      const survivingLookup = buildPlaylistImportLookupIndex(survivingTracks)
      const survivorByPath = new Map(survivingTracks.map((track) => [track.path, track]))

      for (const track of confirmedMissing) {
        throwIfScanCancelled(signal)
        let match = matchTrackReference({
          path: track.path,
          title: track.base_title,
          artist: track.base_artist,
          album: track.base_album
        }, survivingLookup)
        if (match.kind === 'none') {
          match = matchTrackReference({
            path: track.path,
            title: track.title,
            artist: track.artist,
            album: track.album
          }, survivingLookup)
        }

        // Keep playlist display metadata even when the row can be merged directly;
        // it remains useful if the recovered target disappears again later.
        snapshotPlaylistFallbackMetadata(track)
        const survivor = match.kind === 'matched' ? survivorByPath.get(match.trackPath) : undefined
        if (survivor) {
          mergeDuplicateTrackRows(survivor.id, survivor.path, [{ id: track.id, path: track.path }])
          mergedTargetPaths.add(survivor.path)
          missingTrackMergeCount += 1
        } else {
          db.run('DELETE FROM tracks WHERE id = ?', [track.id])
          missingTrackDeleteCount += 1
        }
        removed += 1
      }
    }

    const reconcileStartedAt = libraryDiagnosticNow()
    reconciled += refreshListeningSessionAlbumIdentities(Array.from(mergedTargetPaths))
    reconciled += reconcileMissingTrackReferencesByMetadata()
    const reconcileMs = libraryDiagnosticNow() - reconcileStartedAt
    if (ownsTransaction) commitLibraryWriteTransaction()

    if (onCleanupDiagnostics) {
      try {
        onCleanupDiagnostics({
          totalMs: roundDiagnosticMs(libraryDiagnosticNow() - totalStartedAt),
          queryMs: roundDiagnosticMs(queryMs),
          localTrackCount: tracks.length,
          filesystemStatCount,
          filesystemValidationMs: roundDiagnosticMs(filesystemValidationMs),
          filesystemMissingCount: confirmedMissing.length,
          filesystemErrorCount,
          appleDoubleTrackDeleteCount,
          caseDuplicateMergeCount,
          missingTrackMergeCount,
          missingTrackDeleteCount,
          reconcileMs: roundDiagnosticMs(reconcileMs),
          reconciledReferenceCount: reconciled
        })
      } catch (error) {
        console.warn('Library cleanup diagnostics callback failed:', error)
      }
    }
  } catch (error) {
    if (ownsTransaction) rollbackLibraryWriteTransaction()
    throw error
  }

  if (removed > 0 || reconciled > 0) rebuildDerivedLibraryState()
  if (persist && (removed > 0 || reconciled > 0)) await saveDatabase()

  return removed
}

// ── Desktop<->Mobile LAN sync (phoneSync.ts) ─────────────────────────────────
// Favorites and playlist entries cross devices as metadata identity keys
// (shared/sync/identity.ts); playlists cross as sync_uid rows. Everything here
// either serializes local state for GET /v1/sync/state or applies a merged
// diff from POST /v1/sync/apply. Apply-variants deliberately use the caller's
// timestamps and never write tombstones for the rows they touch — otherwise an
// applied change would look like a fresh local edit on the next sync and
// ping-pong between devices.

export interface TrackMetadataQuery {
  title: string
  artist: string
  album: string
  sourcePath?: string | null
}

export type TrackMetadataMatch = MetadataMatchResult

export type TrackMetadataMatcher = (query: TrackMetadataQuery) => TrackMetadataMatch

function trackSyncKeyForPath(trackPath: string): string | null {
  const row = readEffectiveTrackRowsByPaths([trackPath])[0]
  if (!row) return null
  if (!normalizeSyncKeyPart(row.title)) return null
  return buildTrackSyncKey(row.title, row.artist, row.album)
}

function clearFavoriteSyncRowsForPaths(trackPaths: readonly string[]): void {
  if (!db || trackPaths.length === 0) return
  for (const row of readEffectiveTrackRowsByPaths(trackPaths)) {
    if (!normalizeSyncKeyPart(row.title)) continue
    const syncKey = buildTrackSyncKey(row.title, row.artist, row.album)
    db.run('DELETE FROM favorite_tombstones WHERE sync_key = ?', [syncKey])
    db.run('DELETE FROM favorite_sync_pending WHERE sync_key = ?', [syncKey])
  }
}

export function createTrackMetadataMatcher(): TrackMetadataMatcher {
  const lookup = buildPlaylistImportLookupIndex(readAllTrackRowsUnordered())
  return (query) => matchTrackReference({
    path: query.sourcePath,
    title: query.title,
    artist: query.artist,
    album: query.album
  }, lookup)
}

export function ensurePlaylistSyncUids(): void {
  if (!db) return
  const rows = db.all<{ id?: unknown }>(`
    SELECT id FROM playlists
    WHERE sync_uid IS NULL
      AND remote_source_type IS NULL
      AND remote_source_id IS NULL
  `)
  for (const row of rows) {
    const id = Number(row.id)
    if (!Number.isInteger(id) || id <= 0) continue
    // Assigning identity is not an edit: leave updated_at untouched.
    db.run('UPDATE playlists SET sync_uid = ? WHERE id = ?', [randomUUID(), id])
  }
}

export function getSyncFavoritesState(): { favorites: SyncFavorite[]; tombstones: SyncKeyTombstone[] } {
  if (!db) return { favorites: [], tombstones: [] }

  const addedAtByPath = new Map<string, number>()
  for (const row of db.all<{ track_path?: unknown; added_at?: unknown }>('SELECT track_path, added_at FROM favorites')) {
    if (typeof row.track_path === 'string' && row.track_path.length > 0) {
      addedAtByPath.set(row.track_path, Number(row.added_at) || 0)
    }
  }

  const favoritesByKey = new Map<string, SyncFavorite>()
  for (const row of readEffectiveTrackRowsByPaths(Array.from(addedAtByPath.keys()))) {
    if (!normalizeSyncKeyPart(row.title)) continue
    const key = buildTrackSyncKey(row.title, row.artist, row.album)
    const addedAt = addedAtByPath.get(row.path) ?? 0
    const existing = favoritesByKey.get(key)
    if (!existing || existing.addedAt < addedAt) {
      favoritesByKey.set(key, { key, title: row.title, artist: row.artist, album: row.album, addedAt })
    }
  }

  // Pending favorites re-enter sync state so they keep propagating to peers
  // even while unresolved locally.
  for (const row of db.all<{ sync_key?: unknown; title?: unknown; artist?: unknown; album?: unknown; added_at?: unknown }>(
    'SELECT sync_key, title, artist, album, added_at FROM favorite_sync_pending'
  )) {
    if (typeof row.sync_key !== 'string' || row.sync_key.length === 0) continue
    if (favoritesByKey.has(row.sync_key)) continue
    favoritesByKey.set(row.sync_key, {
      key: row.sync_key,
      title: typeof row.title === 'string' ? row.title : '',
      artist: typeof row.artist === 'string' ? row.artist : '',
      album: typeof row.album === 'string' ? row.album : '',
      addedAt: Number(row.added_at) || 0
    })
  }

  const tombstones: SyncKeyTombstone[] = []
  for (const row of db.all<{ sync_key?: unknown; deleted_at?: unknown }>('SELECT sync_key, deleted_at FROM favorite_tombstones')) {
    if (typeof row.sync_key !== 'string' || row.sync_key.length === 0) continue
    tombstones.push({ key: row.sync_key, deletedAt: Number(row.deleted_at) || 0 })
  }

  return { favorites: Array.from(favoritesByKey.values()), tombstones }
}

export function getFavoriteTrackPathsBySyncKey(): Map<string, string[]> {
  const result = new Map<string, string[]>()
  if (!db) return result
  const paths = getFavoritePaths()
  for (const row of readEffectiveTrackRowsByPaths(paths)) {
    if (!normalizeSyncKeyPart(row.title)) continue
    const key = buildTrackSyncKey(row.title, row.artist, row.album)
    const bucket = result.get(key)
    if (bucket) {
      bucket.push(row.path)
    } else {
      result.set(key, [row.path])
    }
  }
  return result
}

/** Read-only preflight includes playlists which have not received a sync UID yet. */
export function getDynamicPlaylistSyncRules(): { kind: 'dynamic'; dynamicRules: string | null }[] {
  if (!db) return []
  return db.all<{ dynamic_rules_json: string | null }>(`
    SELECT dynamic_rules_json FROM playlists
    WHERE kind = 'dynamic' AND remote_source_type IS NULL AND remote_source_id IS NULL
  `).map((row) => ({ kind: 'dynamic', dynamicRules: row.dynamic_rules_json }))
}

export function getSyncPlaylistsState(): { playlists: SyncPlaylist[]; tombstones: SyncUidTombstone[] } {
  if (!db) return { playlists: [], tombstones: [] }

  const playlists: SyncPlaylist[] = []
  const rows = db.all<{
    id?: unknown
    name?: unknown
    kind?: unknown
    dynamic_rules_json?: unknown
    created_at?: unknown
    updated_at?: unknown
    sync_uid?: unknown
  }>(`
    SELECT id, name, kind, dynamic_rules_json, created_at, updated_at, sync_uid
    FROM playlists
    WHERE sync_uid IS NOT NULL
      AND remote_source_type IS NULL
      AND remote_source_id IS NULL
  `)

  for (const row of rows) {
    const id = Number(row.id)
    if (!Number.isInteger(id) || id <= 0) continue
    if (typeof row.sync_uid !== 'string' || row.sync_uid.length === 0) continue
    const kind = row.kind === 'dynamic' ? 'dynamic' : 'normal'

    let entries: SyncPlaylistEntry[] | null = null
    if (kind === 'normal') {
      entries = getPlaylistTrackEntries(id).map((entry) => ({
        title: entry.track?.title ?? entry.title ?? '',
        artist: entry.track?.artist ?? entry.artist ?? '',
        album: entry.track?.album ?? entry.album ?? '',
        durationSeconds: typeof entry.track?.duration === 'number' ? entry.track.duration : null,
        position: entry.position,
        addedAt: entry.added_at,
        sourcePath: entry.track_path || null
      }))
    }

    playlists.push({
      syncUid: row.sync_uid,
      name: typeof row.name === 'string' ? row.name : '',
      kind,
      dynamicRules: kind === 'dynamic' && typeof row.dynamic_rules_json === 'string' ? row.dynamic_rules_json : null,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      entries
    })
  }

  const tombstones: SyncUidTombstone[] = []
  for (const row of db.all<{ sync_uid?: unknown; deleted_at?: unknown }>('SELECT sync_uid, deleted_at FROM playlist_tombstones')) {
    if (typeof row.sync_uid !== 'string' || row.sync_uid.length === 0) continue
    tombstones.push({ syncUid: row.sync_uid, deletedAt: Number(row.deleted_at) || 0 })
  }

  return { playlists, tombstones }
}

export function resolvePendingSyncFavorites(matcher?: TrackMetadataMatcher): number {
  if (!db) return 0
  const pending = db.all<{ sync_key?: unknown; title?: unknown; artist?: unknown; album?: unknown; added_at?: unknown }>(
    'SELECT sync_key, title, artist, album, added_at FROM favorite_sync_pending'
  )
  if (pending.length === 0) return 0

  const match = matcher ?? createTrackMetadataMatcher()
  let resolved = 0
  for (const row of pending) {
    if (typeof row.sync_key !== 'string' || row.sync_key.length === 0) continue
    const result = match({
      title: typeof row.title === 'string' ? row.title : '',
      artist: typeof row.artist === 'string' ? row.artist : '',
      album: typeof row.album === 'string' ? row.album : ''
    })
    if (result.kind !== 'matched') continue
    db.run('INSERT OR IGNORE INTO favorites (track_path, added_at) VALUES (?, ?)', [
      result.trackPath,
      Number(row.added_at) || Date.now()
    ])
    db.run('DELETE FROM favorite_sync_pending WHERE sync_key = ?', [row.sync_key])
    resolved += 1
  }
  return resolved
}

export function upsertPendingSyncFavorite(item: SyncFavorite): void {
  if (!db) return
  db.run(
    'INSERT OR REPLACE INTO favorite_sync_pending (sync_key, title, artist, album, added_at) VALUES (?, ?, ?, ?, ?)',
    [item.key, item.title, item.artist, item.album, item.addedAt]
  )
}

export function applySyncedFavoriteAdd(trackPath: string, syncKey: string, addedAt: number): void {
  if (!db) return
  db.run('INSERT OR REPLACE INTO favorites (track_path, added_at) VALUES (?, ?)', [trackPath, addedAt])
  db.run('DELETE FROM favorite_tombstones WHERE sync_key = ?', [syncKey])
  db.run('DELETE FROM favorite_sync_pending WHERE sync_key = ?', [syncKey])
}

export function applySyncedFavoriteRemove(trackPaths: readonly string[], syncKey: string, deletedAt: number): void {
  if (!db) return
  for (const trackPath of trackPaths) {
    db.run('DELETE FROM favorites WHERE track_path = ?', [trackPath])
  }
  db.run('DELETE FROM favorite_sync_pending WHERE sync_key = ?', [syncKey])
  db.run('INSERT OR REPLACE INTO favorite_tombstones (sync_key, deleted_at) VALUES (?, ?)', [syncKey, deletedAt])
}

export function replaceSyncedPlaylist(
  input: SyncPlaylist,
  matcher: TrackMetadataMatcher
): { status: 'created' | 'replaced' | 'skipped-incompatible'; entriesMatched: number; entriesFallback: number } {
  if (!db) throw new Error('Database not initialized')

  const kind = input.kind === 'dynamic' ? 'dynamic' : 'normal'
  let rulesJson: string | null = null
  if (kind === 'dynamic') {
    try {
      rulesJson = serializeDynamicPlaylistRules(normalizeDynamicPlaylistRules(JSON.parse(input.dynamicRules ?? '')))
    } catch {
      return { status: 'skipped-incompatible', entriesMatched: 0, entriesFallback: 0 }
    }
  }

  const existing = db.get<{ id?: unknown }>('SELECT id FROM playlists WHERE sync_uid = ?', [input.syncUid])
  const existingId = existing ? Number(existing.id) : NaN
  let playlistId: number
  let created = false
  if (Number.isInteger(existingId) && existingId > 0) {
    playlistId = existingId
    db.run('UPDATE playlists SET name = ?, kind = ?, dynamic_rules_json = ?, updated_at = ? WHERE id = ?', [
      input.name,
      kind,
      rulesJson,
      input.updatedAt,
      playlistId
    ])
  } else {
    const insertResult = db.run(
      'INSERT INTO playlists (name, kind, dynamic_rules_json, created_at, updated_at, sync_uid) VALUES (?, ?, ?, ?, ?, ?)',
      [input.name, kind, rulesJson, input.createdAt, input.updatedAt, input.syncUid]
    )
    playlistId = Number(insertResult.lastInsertRowid)
    created = true
  }

  db.run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [playlistId])
  db.run('DELETE FROM playlist_tombstones WHERE sync_uid = ?', [input.syncUid])

  let entriesMatched = 0
  let entriesFallback = 0
  if (kind === 'normal' && Array.isArray(input.entries)) {
    const orderedEntries = [...input.entries].sort((a, b) => a.position - b.position)
    let position = 0
    for (const entry of orderedEntries) {
      const match = matcher({
        title: entry.title,
        artist: entry.artist,
        album: entry.album,
        sourcePath: entry.sourcePath
      })
      let trackPath: string
      let matched = false
      if (match.kind === 'matched') {
        trackPath = match.trackPath
        matched = true
      } else {
        const sourcePath = typeof entry.sourcePath === 'string' ? entry.sourcePath.trim() : ''
        trackPath = sourcePath || `astra-sync://unmatched/${buildTrackSyncKey(entry.title, entry.artist, entry.album)}`
      }
      db.run(
        'INSERT INTO playlist_tracks (playlist_id, track_path, position, added_at, fallback_title, fallback_artist, fallback_album) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          playlistId,
          trackPath,
          position++,
          Number(entry.addedAt) || input.updatedAt,
          matched ? null : entry.title || null,
          matched ? null : entry.artist || null,
          matched ? null : entry.album || null
        ]
      )
      if (matched) {
        entriesMatched += 1
      } else {
        entriesFallback += 1
      }
    }
  }

  return { status: created ? 'created' : 'replaced', entriesMatched, entriesFallback }
}

export function applySyncedPlaylistDelete(syncUid: string, deletedAt: number): void {
  if (!db) return
  const row = db.get<{ id?: unknown }>('SELECT id FROM playlists WHERE sync_uid = ?', [syncUid])
  const id = row ? Number(row.id) : NaN
  if (Number.isInteger(id) && id > 0) {
    db.run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [id])
    db.run('DELETE FROM playlists WHERE id = ?', [id])
  }
  db.run('INSERT OR REPLACE INTO playlist_tombstones (sync_uid, deleted_at) VALUES (?, ?)', [syncUid, deletedAt])
}
