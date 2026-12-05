import * as electron from 'electron'
import { fileTypeFromBuffer } from 'file-type'
import type { IAudioMetadata, IPicture } from 'music-metadata'

export function artworkMimeFromHeader(data: Uint8Array): string | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png'
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  const header = bytes.toString('latin1', 0, 6)
  if (header === 'GIF89a' || header === 'GIF87a') return 'image/gif'
  if (header.startsWith('RIFF') && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

export async function selectEmbeddedCover(metadata: IAudioMetadata): Promise<IPicture | undefined> {
  const pictures = metadata.common.picture
  if (!pictures?.length) return

  // APEv2 records the role in the field name. The common picture retains
  // the same bytes, but loses that role on Monkey's Audio and WavPack.
  const fronts = new Set<Uint8Array>()
  for (const tag of metadata.native.APEv2 ?? []) {
    if (tag.id.toLowerCase() === 'cover art (front)' && typeof tag.value === 'object' &&
        tag.value !== null && 'data' in tag.value && tag.value.data instanceof Uint8Array) {
      fronts.add(tag.value.data)
    }
  }
  const isFront = (pic: IPicture) => fronts.has(pic.data) || /^(?:front|cover|cover \(front\))$/i.test(pic.type ?? '')
  // Preserve file order among equally ranked pictures (including unlabelled MP4 covers).
  const ordered = pictures.length === 1 ? pictures : [...pictures].sort((a, b) => Number(isFront(b)) - Number(isFront(a)))
  for (const pic of ordered) {
    try {
      const mime = artworkMimeFromHeader(pic.data) ?? (await fileTypeFromBuffer(pic.data))?.mime
      if (!mime?.startsWith('image/')) continue
      if (mime === 'image/png' && (pic.data.length < 33 || pic.data[12] !== 0x49 || pic.data[13] !== 0x48 ||
          pic.data[14] !== 0x44 || pic.data[15] !== 0x52)) continue
      // When alternatives exist, check the preferred PNG/JPEG actually decodes.
      // Single-cover scans avoid allocating a second, uncompressed copy.
      if (ordered.length > 1 && (mime === 'image/png' || mime === 'image/jpeg') && electron.nativeImage) {
        const bytes = Buffer.from(pic.data.buffer, pic.data.byteOffset, pic.data.byteLength)
        if (electron.nativeImage.createFromBuffer(bytes).isEmpty()) continue
      }
      return mime === pic.format ? pic : { ...pic, format: mime }
    } catch {
      // A truncated embedded image can fail identification or decoding.
    }
  }
}
