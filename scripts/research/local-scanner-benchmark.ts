// ELECTRON_RUN_AS_NODE=1 electron --experimental-strip-types --loader ./scripts/node/electron-test-loader.mjs scripts/research/local-scanner-benchmark.ts
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { availableParallelism, tmpdir } from 'node:os'
import { join, relative, dirname } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import * as library from '../../src/main/services/library.ts'

const { values } = parseArgs({ options: {
  count: { type: 'string', default: '400' }, roots: { type: 'string', default: '4' },
  rounds: { type: 'string', default: '4' }, workers: { type: 'string' }, probes: { type: 'string' },
  playback: { type: 'boolean' }, output: { type: 'string' }, storage: { type: 'string', default: tmpdir() }
} })
function positive(raw: string): number {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Expected a positive integer')
  return value
}
const count = positive(values.count)
const roots = positive(values.roots)
const rounds = positive(values.rounds)
assert(count >= roots && rounds >= 2)
const require = createRequire(import.meta.url)
const binary = require('ffmpeg-static')
const playback = values.playback ? require('../../native/build/Release/visualizer_dsp.node').playback : null
const formats = ['mp3', 'flac', 'ogg', 'opus', 'm4a']
const root = await mkdtemp(join(values.storage, 'astra-local-scan-'))
const metadataDigests: string[] = []
const samples: Record<string, Record<string, number>>[] = []
const ms = () => performance.now()

async function runScenario(directories: string[], force: boolean, expectedParses: number) {
  const metrics: Record<string, number> = {}
  function add(key: string, n: number) { metrics[key] = (metrics[key] ?? 0) + n }
  let previous = ms(), maxGap = 0
  const audioStart = playback?.getPlaybackSnapshot()
  let audioSampleAt = previous, audioTime = audioStart?.currentTime ?? 0, interruptions = 0
  // Compare the native playhead with elapsed wall time. Allow for hardware buffering.
  function sampleAudio(now: number, current: number) {
    if (now - audioSampleAt - (current - audioTime) * 1000 > 100) interruptions++
    audioSampleAt = now
    audioTime = current
  }
  const sampleGap = () => {
    const now = ms()
    maxGap = Math.max(maxGap, now - previous)
    previous = now
    if (playback && now - audioSampleAt >= 100) sampleAudio(now, playback.getPlaybackSnapshot().currentTime)
  }
  const timer = setInterval(sampleGap, 5)
  const start = ms()
  let transactionOpen = true
  library.beginLibraryWriteTransaction()
  try {
    // The same harness can run against v1 to establish a baseline.
    const scan = library.createLocalScanSession?.(directories, {
      fileWorkers: values.workers ? positive(values.workers) : undefined,
      probeWorkers: values.probes ? positive(values.probes) : undefined
    })
    for (const dir of directories) {
      const result = await library.scanFolder(dir, undefined, { session: scan, diagnostics: true, persist: false, mode: force ? 'force' : 'incremental' })
      assert.equal(result.errors, 0)
      for (const [key, value] of Object.entries(result.diagnostics)) {
        if (typeof value !== 'number') continue
        if (key === 'workerCount' || key === 'probeWorkerLimit') metrics[key] = Math.max(metrics[key] ?? 0, value)
        else add(key, value)
      }
    }
    const finalizing = ms()
    await library.cleanupMissingTracks({ session: scan, persist: false, onCleanupDiagnostics: d => {
      metrics.cleanupMs = d.totalMs
      metrics.cleanupStats = d.filesystemStatCount ?? d.localTrackCount
    } })
    metrics.artistImagesMs = (await library.refreshDetectedArtistImages()).totalMs
    library.commitLibraryWriteTransaction()
    transactionOpen = false
    await library.persistLibraryDatabase()
    metrics.finalizeMs = ms() - finalizing
  } catch (error) {
    if (transactionOpen) library.rollbackLibraryWriteTransaction()
    throw error
  } finally { clearInterval(timer) }
  metrics.elapsedMs = ms() - start
  sampleGap()
  metrics.maxMainLoopGapMs = maxGap
  if (playback) {
    const end = playback.getPlaybackSnapshot()
    assert.equal(end.playbackState, 'playing')
    sampleAudio(ms(), end.currentTime)
    metrics.playheadStallsOver100Ms = interruptions
    metrics.playbackAdvancedMs = (end.currentTime - audioStart.currentTime) * 1000
    metrics.playbackErrors = playback.drainEvents().filter((e: { type: string }) => e.type === 'error').length
  }
  assert.equal(metrics.metadataParsedFileCount, expectedParses)
  return metrics
}

try {
  for (const format of formats) {
    const args = ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo']
    // Include full-length files and real embedded cover bytes for the FLAC path.
    if (format === 'flac') args.push('-i', 'resources/icon.png', '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic')
    args.push('-t', format === 'flac' ? '180' : '1', '-metadata', 'artist=Scan artist', '-metadata', 'album=Scan album', join(root, 'seed.' + format))
    await promisify(execFile)(binary, args)
  }
  for (let round = 0; round < rounds; round++) {
    const directories = Array.from({ length: roots }, (_, i) => join(root, String(round), 'music-' + i))
    await Promise.all(directories.map(dir => mkdir(dir, { recursive: true })))
    const track = (i: number) => join(directories[i % roots], i + '.' + formats[i % formats.length])
    for (let i = 0; i < count; i++) await copyFile(join(root, 'seed.' + formats[i % formats.length]), track(i))
    process.env.ASTRA_TEST_USER_DATA = join(root, String(round), 'profile')
    await library.initDatabase()
    for (const dir of directories) await library.addLibraryFolder(dir)
    if (playback) {
      playback.configureOutput({ policy: 'direct' })
      playback.loadTrack(Buffer.alloc(48000 * 4 * 120), 48000, 2, 's16', 120)
      await playback.play()
    }
    const sample: typeof samples[number] = {}
    sample.initial = await runScenario(directories, false, count)
    sample.unchanged = await runScenario(directories, false, 0)
    const album = join(directories[0], 'New album')
    await mkdir(album)
    for (let i = 0; i < 12; i++) await copyFile(join(root, 'seed.flac'), join(album, i + '.flac'))
    sample.album = await runScenario(directories, false, 12)
    const stamp = new Date(Date.now() + 5000)
    await utimes(track(0), stamp, stamp)
    sample.edited = await runScenario(directories, false, 1)
    sample.force = await runScenario(directories, true, count + 12)
    playback?.stop()
    const metadata = library.getAllTracks().map(t => [
      relative(dirname(directories[0]), t.path), t.title, t.artist, t.album, t.duration, t.format, t.sample_rate,
      t.bit_depth, t.channels, t.codec, t.codec_profile, t.is_atmos_joc, t.is_iamf, t.artwork_hash,
      t.replaygain_track_gain_db, t.replaygain_album_gain_db
    ]).sort((a,b) => String(a[0]).localeCompare(String(b[0])))
    metadataDigests.push(createHash('sha256').update(JSON.stringify(metadata)).digest('hex'))
    library.closeDatabase()
    samples.push(sample)
    await rm(join(root, String(round)), { recursive: true })
  }
  const summary: Record<string, Record<string, number>> = {}
  for (const [scenario, metrics] of Object.entries(samples[0])) {
    const medians: Record<string, number> = {}
    for (const name of Object.keys(metrics)) {
      const times = samples.slice(1).map(round => round[scenario][name]).sort((a, b) => a - b)
      medians[name] = times[Math.floor(times.length / 2)]
    }
    summary[scenario] = medians
  }
  assert.equal(new Set(metadataDigests).size, 1, 'metadata must agree across repeated imports')
  const report = { settings: values, cpus: availableParallelism(), metadataDigest: metadataDigests[0], summary, samples }
  if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2))
  console.table(Object.fromEntries(Object.entries(summary).map(([name, m]) => [name, {
    elapsed: m.elapsedMs.toFixed(1), files: m.processingWallMs.toFixed(1), finalize: m.finalizeMs.toFixed(1), gap: m.maxMainLoopGapMs.toFixed(1)
  }])))
} finally {
  playback?.stop()
  library.closeDatabase()
  await rm(root, { recursive: true, force: true })
}
