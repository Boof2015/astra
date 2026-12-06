import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveMetadataYear } from './musicMetadata.ts'

test('resolveMetadataYear parses supported date layouts', () => {
  assert.equal(resolveMetadataYear({ date: '2018-05-12' }), 2018)
  assert.equal(resolveMetadataYear({ date: '05-12-2018' }), 2018)
  assert.equal(resolveMetadataYear({ date: '12-05-2018' }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018/05/12' }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018.05.12' }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018-05-12T12:34:56Z' }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018-05-12 12:34:56' }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018' }), 2018)
})

test('resolveMetadataYear corrects years music-metadata derives from date prefixes', () => {
  assert.equal(resolveMetadataYear({ date: '05-12-2018', year: 5 }), 2018)
  assert.equal(resolveMetadataYear({ date: '12-05-2018', year: 12 }), 2018)
})

test('resolveMetadataYear falls back to the derived year', () => {
  assert.equal(resolveMetadataYear({ year: 1999 }), 1999)
  assert.equal(resolveMetadataYear({ date: 'not a date', year: 2018 }), 2018)
  assert.equal(resolveMetadataYear({ date: '2018-13-01', year: 2018 }), 2018)
})

test('resolveMetadataYear prefers the raw date over the derived year', () => {
  assert.equal(resolveMetadataYear({ date: '2018-05-12', releasedate: '1999', year: 2001 }), 2018)
  assert.equal(resolveMetadataYear({ releasedate: '05-12-2018', year: 5 }), 2018)
})

test('resolveMetadataYear reads supported dates from raw year tags', () => {
  assert.equal(resolveMetadataYear(
    { year: 5 },
    { 'ID3v2.3': [{ id: 'TYER', value: '05-12-2018' }] }
  ), 2018)
  assert.equal(resolveMetadataYear(
    { year: 12 },
    { 'ID3v2.3': [{ id: 'TYER', value: '12-05-2018' }] }
  ), 2018)
})

test('resolveMetadataYear rejects unusable dates and years', () => {
  assert.equal(resolveMetadataYear({}), null)
  assert.equal(resolveMetadataYear({ date: 'not a date' }), null)
  assert.equal(resolveMetadataYear({ date: '13-32-2018' }), null)
  assert.equal(resolveMetadataYear({ year: 5 }), null)
})
