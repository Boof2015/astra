// ISO-BMFF (MP4/M4A) inspection for Dolby Digital Plus with Joint Object Coding
// (E-AC-3 JOC / Dolby Atmos). Per ETSI TS 102 366 Annex F and the Dolby Digital
// Plus JOC in ISO-BMFF specification, an 'ec-3' sample entry carries a 'dec3'
// (EC3SpecificBox) whose trailing extension bytes signal JOC via
// flag_ec3_extension_type_a == 1 and complexity_index_type_a > 0.

interface Box {
  type: string
  start: number
  end: number
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0
}

function readU32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function readU64(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) * 4294967296 + readU32(bytes, offset + 4)
}

function boxType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

function* boxes(bytes: Uint8Array, start: number, end: number): Generator<Box> {
  let offset = start
  while (offset + 8 <= end) {
    let size = readU32(bytes, offset)
    const type = boxType(bytes, offset + 4)
    let payloadStart = offset + 8
    if (size === 1) {
      if (offset + 16 > end) return
      size = readU64(bytes, offset + 8)
      payloadStart = offset + 16
    } else if (size === 0) {
      size = end - offset
    }
    if (size < payloadStart - offset) return
    const boxEnd = offset + size
    if (boxEnd > end) return
    yield { type, start: payloadStart, end: boxEnd }
    offset = boxEnd
  }
}

function findBox(bytes: Uint8Array, start: number, end: number, type: string): Box | null {
  for (const box of boxes(bytes, start, end)) {
    if (box.type === type) return box
  }
  return null
}

function findBoxPath(bytes: Uint8Array, start: number, end: number, path: string[]): Box | null {
  let scope: Box | null = null
  let s = start
  let e = end
  for (const type of path) {
    scope = findBox(bytes, s, e, type)
    if (!scope) return null
    s = scope.start
    e = scope.end
  }
  return scope
}

function audioSampleEntryChildOffset(bytes: Uint8Array, entry: Box): number {
  if (entry.start + 10 > entry.end) return 28
  const version = readU16(bytes, entry.start + 8)
  if (version === 1) return 44
  if (version === 2) return 64
  return 28
}

/**
 * Parses an EC3SpecificBox ('dec3') payload and returns true when Dolby Digital
 * Plus JOC (Atmos) signaling is present.
 */
export function dec3HasAtmosJoc(payload: Uint8Array): boolean {
  if (payload.length < 2) return false
  const substreamCount = (payload[1] & 0x07) + 1
  let offset = 2

  for (let i = 0; i < substreamCount; i++) {
    if (offset + 3 > payload.length) return false
    const numDepSub = (payload[offset + 2] >> 1) & 0x0f
    offset += numDepSub > 0 ? 4 : 3
    if (offset > payload.length) return false
  }

  if (offset + 2 > payload.length) return false
  const flagEc3ExtensionTypeA = (payload[offset] & 0x01) !== 0
  const complexityIndexTypeA = payload[offset + 1]
  return flagEc3ExtensionTypeA && complexityIndexTypeA > 0
}

/**
 * Returns true when an MP4/M4A buffer (or standalone moov box) contains an
 * 'ec-3' audio track whose 'dec3' box signals Dolby Atmos JOC.
 */
export function mp4HasAtmosJocTrack(bytes: Uint8Array): boolean {
  const moov = findBox(bytes, 0, bytes.length, 'moov')
  if (!moov) return false

  for (const trak of boxes(bytes, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue
    const stbl = findBoxPath(bytes, trak.start, trak.end, ['mdia', 'minf', 'stbl'])
    if (!stbl) continue
    const stsd = findBox(bytes, stbl.start, stbl.end, 'stsd')
    if (!stsd || stsd.start + 8 > stsd.end) continue

    for (const entry of boxes(bytes, stsd.start + 8, stsd.end)) {
      if (entry.type !== 'ec-3') continue
      const childOffset = audioSampleEntryChildOffset(bytes, entry)
      let dec3 = entry.start + childOffset <= entry.end
        ? findBox(bytes, entry.start + childOffset, entry.end, 'dec3')
        : null
      if (!dec3 && childOffset !== 28 && entry.start + 28 <= entry.end) {
        dec3 = findBox(bytes, entry.start + 28, entry.end, 'dec3')
      }
      if (dec3 && dec3HasAtmosJoc(bytes.subarray(dec3.start, dec3.end))) {
        return true
      }
    }
  }

  return false
}
