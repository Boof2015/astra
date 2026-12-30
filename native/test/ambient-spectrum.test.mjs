import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { ambientSpectrum, spectrum } = require('../build/Release/visualizer_dsp.node')

function tone(frequency, rate = 48000, amplitude = 0.1) {
  return Float32Array.from({ length: 4096 }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * i / rate))
}

test('fullscreen maps tones logarithmically up to Nyquist, including narrow treble peaks', () => {
  for (const rate of [32000, 44100, 48000, 96000]) {
    for (const hz of [375, 1500, 6000, 15000]) {
      ambientSpectrum.reset()
      ambientSpectrum.pushSamples(tone(hz, rate), rate)
      for (const width of [1920, 800, 1920]) {
        const frame = ambientSpectrum.getFrame(width)
        assert.equal(frame.length, width)
        assert.ok(frame.every(y => y >= 0 && y <= 1))
        const peak = Math.max(...frame)
        const expected = width * Math.log(hz / 20) / Math.log(Math.min(rate / 2, 20000) / 20)
        assert.ok(peak > 0.5 && Math.abs(frame.indexOf(peak) - expected) <= 2, [rate, hz, width].join('/'))
      }
    }
  }
})

test('fullscreen smooths linear magnitudes and dB once per batch, independent of frame reads', () => {
  // At 40.96 kHz, 200 Hz is bin 20 and column 100 in a 300-column log view.
  const rate = 40960
  ambientSpectrum.reset()
  let linear = 0
  let db
  for (const amplitude of [0.1, 0.01, 0, 0.25]) {
    ambientSpectrum.pushSamples(tone(200, rate, amplitude), rate)
    const frame = ambientSpectrum.getFrame(300)
    linear = 0.7 * linear + 0.3 * amplitude * 0.21 // Blackman coherent gain / 2
    const raw = 20 * Math.log10(linear)
    db = db === undefined ? raw : 0.92 * db + 0.08 * raw
    const expected = ((db + 100 + 2.4 * Math.log2(200 / 20)) / (70 + 2.4 * Math.log2(1000))) ** 0.86
    assert.ok(Math.abs(frame[100] - expected) < 0.00001)
    assert.deepEqual(ambientSpectrum.getFrame(300), frame)
  }
})

test('silence, rate changes and resets clear fullscreen history without disturbing docked DSP', () => {
  spectrum.setFFTSize(2048)
  spectrum.pushSamples(tone(375))
  const before = spectrum.getFrame()
  ambientSpectrum.reset()
  const silence = new Float32Array(128)
  ambientSpectrum.pushSamples(silence, 48000)
  assert.ok(ambientSpectrum.getFrame(320).every(y => y === 0))
  ambientSpectrum.pushSamples(tone(1500), 48000)
  assert.ok(ambientSpectrum.getFrame(320).some(y => y > 0))
  ambientSpectrum.pushSamples(silence, 44100)
  assert.ok(ambientSpectrum.getFrame(320).every(y => y === 0))
  ambientSpectrum.pushSamples(tone(375), 48000)
  ambientSpectrum.reset()
  assert.ok(ambientSpectrum.getFrame(320).every(y => y === 0))
  assert.equal(spectrum.getFFTSize(), 2048)
  assert.deepEqual(spectrum.getFrame(), before)
})

test('invalid fullscreen input is bounded at the addon boundary', () => {
  assert.throws(() => ambientSpectrum.pushSamples(new Uint8Array(16), 48000), TypeError)
  assert.throws(() => ambientSpectrum.pushSamples(tone(375), NaN), RangeError)
  for (const width of [-1, NaN, 1.5, 1e9]) assert.throws(() => ambientSpectrum.getFrame(width), RangeError)
})
