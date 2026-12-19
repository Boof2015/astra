import { strict as assert } from 'node:assert'
import test from 'node:test'
import { dec3HasAtmosJoc, mp4HasAtmosJocTrack } from './mp4Atmos.ts'

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, out.length, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function audioSampleEntry(fourcc: string, children: Uint8Array, version = 0): Uint8Array {
  const fixedLen = version === 1 ? 44 : (version === 2 ? 64 : 28)
  const header = new Uint8Array(fixedLen)
  const view = new DataView(header.buffer)
  view.setUint16(6, 1, false)
  view.setUint16(8, version, false)
  return box(fourcc, concat(header, children))
}

function wrapInMoov(sampleEntries: Uint8Array[]): Uint8Array {
  const stsdHeader = new Uint8Array(8)
  new DataView(stsdHeader.buffer).setUint32(4, sampleEntries.length, false)
  const stsd = box('stsd', concat(stsdHeader, ...sampleEntries))
  const stbl = box('stbl', stsd)
  const minf = box('minf', stbl)
  const mdia = box('mdia', minf)
  const trak = box('trak', mdia)
  return box('moov', trak)
}

test('dec3HasAtmosJoc detects JOC extension on single independent substream', () => {
  // data_rate=768, num_ind_sub=0 (1 substream), num_dep_sub=0 (3 bytes),
  // flag_ec3_extension_type_a=1, complexity_index_type_a=16
  const payload = new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00, 0x01, 0x10])
  assert.equal(dec3HasAtmosJoc(payload), true)
})

test('dec3HasAtmosJoc handles dependent substreams before JOC extension', () => {
  // 1 independent substream with num_dep_sub=1 (bits 4..1 = 1 -> 0x02), so 4 bytes + 2 JOC bytes
  const payload = new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x02, 0x00, 0x01, 0x0c])
  assert.equal(dec3HasAtmosJoc(payload), true)
})

test('dec3HasAtmosJoc rejects plain E-AC-3 without JOC or with zero complexity', () => {
  assert.equal(dec3HasAtmosJoc(new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00])), false)
  assert.equal(dec3HasAtmosJoc(new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00, 0x00, 0x10])), false)
  assert.equal(dec3HasAtmosJoc(new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00, 0x01, 0x00])), false)
  assert.equal(dec3HasAtmosJoc(new Uint8Array([0x0c])), false)
})

test('mp4HasAtmosJocTrack detects ec-3 JOC across AudioSampleEntry versions and ignores plain ec-3 or mp4a', () => {
  const jocDec3 = box('dec3', new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00, 0x01, 0x10]))
  const plainDec3 = box('dec3', new Uint8Array([0x0c, 0x00, 0x10, 0x0f, 0x00]))

  const v0Atmos = wrapInMoov([audioSampleEntry('ec-3', jocDec3, 0)])
  const v1Atmos = wrapInMoov([audioSampleEntry('ec-3', jocDec3, 1)])
  const ftypPlusMoov = concat(box('ftyp', new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0])), v0Atmos)
  const multiTrack = box('moov', concat(
    box('trak', box('mdia', box('minf', box('stbl', box('stsd', concat(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), audioSampleEntry('mp4a', new Uint8Array(0), 0))))))),
    box('trak', box('mdia', box('minf', box('stbl', box('stsd', concat(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), audioSampleEntry('ec-3', jocDec3, 0)))))))
  ))
  const plainEc3 = wrapInMoov([audioSampleEntry('ec-3', plainDec3, 0)])
  const plainAac = wrapInMoov([audioSampleEntry('mp4a', new Uint8Array(0), 0)])

  assert.equal(mp4HasAtmosJocTrack(v0Atmos), true)
  assert.equal(mp4HasAtmosJocTrack(v1Atmos), true)
  assert.equal(mp4HasAtmosJocTrack(ftypPlusMoov), true)
  assert.equal(mp4HasAtmosJocTrack(multiTrack), true)
  assert.equal(mp4HasAtmosJocTrack(plainEc3), false)
  assert.equal(mp4HasAtmosJocTrack(plainAac), false)
  assert.equal(mp4HasAtmosJocTrack(new Uint8Array([0, 1, 2, 3])), false)
})
