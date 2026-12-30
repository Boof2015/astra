import assert from 'node:assert/strict'
import test from 'node:test'
import { AudioEngine } from './AudioEngine.ts'
import { createMonoChunkMerger } from './visualizerSampleQueue.ts'
import type { NativeAudioVisualizerTapDemand } from '../../types/nativeAudio.ts'

type Internals = {
  playbackOutputMode: 'standard' | 'exclusive' | 'bitperfect'
  _playbackState: 'playing'
  visualizerConsumerDemand: Map<string, Record<string, boolean>>
  pollNativeScopeData: () => void
  notifyTrackChange: () => void
  queueVisualizerSamples: (channels: Float32Array[]) => void
  normalizeBitPerfectVisualizerSamples: (channels: Float32Array[]) => Float32Array[] | null
  getNativeVisualizerTapDemand: () => NativeAudioVisualizerTapDemand
}

test('native scopes share one drain and one normalization pass, with balanced mono and unsliced oscilloscope PCM', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const left = new Float32Array(800).fill(0.8)
  const right = new Float32Array(800).fill(-0.4)
  let flushes = 0
  let frames = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    nativeAudioAPI: { flushVisualizerChunks: () => { flushes++; return [{ channels: [left, right] }] } },
    requestAnimationFrame: () => { frames++; return 1 },
  } })
  try {
    const engine = new AudioEngine()
    const internals = engine as unknown as Internals
    internals.playbackOutputMode = 'exclusive'
    internals._playbackState = 'playing'
    internals.visualizerConsumerDemand.set('all', {
      oscilloscope: true, spectrum: true, spectrumStereo: true, spectrogram: true,
      vectorscope: true, lufsmeter: true, vumeter: true, waveform: true, waveformStereo: true,
    })
    let normalizations = 0
    internals.normalizeBitPerfectVisualizerSamples = () => { normalizations++; return null }
    internals.pollNativeScopeData()
    assert.equal(flushes, 1)
    assert.equal(frames, 1, 'continue at display refresh cadence')
    assert.equal(normalizations, 1)
    assert.deepEqual(engine.flushPendingOscilloscopeSamples(), [left])
    const mono = engine.flushPendingSpectrumSamples()[0]
    assert.ok(Math.abs(mono[0] - 0.2) < 1e-6, 'mono must be (L + R) / 2')
    assert.equal(engine.flushPendingSpectrogramSamples()[0], mono)
    assert.equal(engine.flushPendingVectorscopeSamples()[0].right, right)
    assert.equal(engine.flushPendingSpectrumStereoSamples()[0].left, left)
    assert.equal(engine.flushPendingVUMeterSamples()[0].channels[1], right)
    assert.equal(engine.flushPendingWaveformSamples()[0], left)
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('fullscreen shares mono PCM without draining pop-out or mini queues', () => {
  const engine = new AudioEngine()
  const internals = engine as unknown as Internals
  const streaming: boolean[] = []
  Object.assign(engine, { workletNode: { port: { postMessage: ({ enabled }: { enabled: boolean }) => streaming.push(enabled) } } })
  engine.setVisualizerConsumerDemand('fullscreen', { fullscreenSpectrum: true })
  assert.equal(streaming.at(-1), true)
  const mono = Float32Array.of(0.25, -0.5)
  internals.queueVisualizerSamples([mono])
  assert.equal(engine.getDiagnosticsSnapshot().pendingVisualizerChunksTotal, 1)
  assert.equal(engine.flushPendingFullscreenSpectrumSamples()[0], mono)
  assert.deepEqual(engine.flushPendingSpectrumSamples(), [])

  engine.setVisualizerConsumerDemand('pop-out', { spectrum: true })
  engine.setVisualizerConsumerDemand('mini', { miniSpectrum: true })
  internals.queueVisualizerSamples([mono, Float32Array.of(0.75, 0)])
  const shared = engine.flushPendingFullscreenSpectrumSamples()[0]
  assert.deepEqual(shared, Float32Array.of(0.5, -0.25))
  assert.equal(engine.flushPendingMiniVisualizerChunks()[0].mono, shared)
  assert.equal(engine.flushPendingSpectrumSamples()[0], shared)
  internals.queueVisualizerSamples([mono])
  internals.notifyTrackChange()
  assert.deepEqual(engine.flushPendingFullscreenSpectrumSamples(), [])
  internals.queueVisualizerSamples([mono])
  engine.clearVisualizerConsumerDemand('fullscreen')
  assert.deepEqual(engine.flushPendingFullscreenSpectrumSamples(), [])
  assert.equal(engine.flushPendingSpectrumSamples()[0], mono)
  assert.equal(streaming.at(-1), true)
  engine.clearVisualizerConsumerDemand('pop-out')
  engine.clearVisualizerConsumerDemand('mini')
  assert.equal(streaming.at(-1), false)
})

test('fullscreen alone starts and releases the spectrum tap in both native output modes', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const taps: NativeAudioVisualizerTapDemand[] = []
  const callbacks = new Map<number, () => void>()
  let id = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    nativeAudioAPI: {
      setVisualizerTapDemand: async (demand: NativeAudioVisualizerTapDemand) => { taps.push(demand) },
      flushVisualizerChunks: () => [{ channels: [Float32Array.of(1), Float32Array.of(0)] }],
    },
    requestAnimationFrame: (cb: () => void) => { callbacks.set(++id, cb); return id },
    cancelAnimationFrame: (key: number) => callbacks.delete(key),
  } })
  try {
    for (const mode of ['exclusive', 'bitperfect'] as const) {
      const engine = new AudioEngine()
      const internals = engine as unknown as Internals
      internals.playbackOutputMode = mode
      internals._playbackState = 'playing'
      // Keep this assertion independent of the adaptive Bit-Perfect display gain.
      internals.normalizeBitPerfectVisualizerSamples = () => null
      engine.setVisualizerConsumerDemand('fullscreen', { fullscreenSpectrum: true })
      assert.deepEqual(taps.at(-1), { oscilloscope: false, spectrum: true, vectorscope: false, vumeter: false })
      assert.equal(callbacks.size, 1)
      const poll = callbacks.get(id)!
      callbacks.delete(id)
      poll()
      assert.deepEqual(engine.flushPendingFullscreenSpectrumSamples(), [Float32Array.of(0.5)])
      engine.clearVisualizerConsumerDemand('fullscreen')
      assert.equal(taps.at(-1)?.spectrum, false)
      assert.equal(callbacks.size, 0)
    }
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('mono frame batching preserves ordering and reuses storage without stale trailing samples', () => {
  const merge = createMonoChunkMerger()
  const mono = Float32Array.of(1, 2)
  assert.equal(merge([mono]), mono)
  const batch = merge([mono, Float32Array.of(3, 4)])
  assert.deepEqual(batch, Float32Array.of(1, 2, 3, 4))
  const next = merge([Float32Array.of(0), mono])
  assert.equal(batch.buffer, next.buffer)
  assert.deepEqual(next, Float32Array.of(0, 1, 2))
})

test('spectrum-only and Side-only demand retain stereo capture, mono sources stay unity gain', () => {
  const engine = new AudioEngine()
  const internals = engine as unknown as Internals
  internals.normalizeBitPerfectVisualizerSamples = () => null
  for (const scope of ['spectrum', 'spectrumStereo']) {
    internals.visualizerConsumerDemand.clear()
    internals.visualizerConsumerDemand.set('single', { [scope]: true })
    assert.equal(internals.getNativeVisualizerTapDemand().spectrum, true)
  }
  internals.visualizerConsumerDemand.set('single', { spectrum: true })
  internals.queueVisualizerSamples([Float32Array.of(0.4, -0.6)])
  assert.deepEqual(Array.from(engine.flushPendingSpectrumSamples()[0]), Array.from(Float32Array.of(0.4, -0.6)))
})

test('mini scopes share the feed and mono waveform demand captures only the left channel', () => {
  const engine = new AudioEngine()
  const internals = engine as unknown as Internals
  internals.normalizeBitPerfectVisualizerSamples = () => null
  internals.visualizerConsumerDemand.set('mini', { miniSpectrum: true, miniOscilloscope: true, spectrum: true })
  const left = Float32Array.of(0.2, 0.4)
  const right = Float32Array.of(0.6, 0.8)
  internals.queueVisualizerSamples([left, right])
  const mini = engine.flushPendingMiniVisualizerChunks()[0]
  assert.equal(mini.left, left)
  assert.equal(mini.mono, engine.flushPendingSpectrumSamples()[0])
  assert.deepEqual(Array.from(mini.mono), Array.from(Float32Array.of(0.4, 0.6)))
  internals.visualizerConsumerDemand.clear()
  internals.visualizerConsumerDemand.set('waveform', { waveform: true })
  assert.deepEqual(internals.getNativeVisualizerTapDemand(), { oscilloscope: true, spectrum: false, vectorscope: false, vumeter: false })
})
