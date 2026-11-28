import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createAppQuitHandler } from './appQuit.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function requestQuit(handler: ReturnType<typeof createAppQuitHandler>): 'cancelled' | 'allowed' {
  let cancelled = false
  handler.beforeQuit({ preventDefault() { cancelled = true } })
  return cancelled ? 'cancelled' : 'allowed'
}

test('an immediate playback flush retries quit only after the cancelled native event unwinds', async () => {
  const retried = deferred()
  let retries = 0
  const handler = createAppQuitHandler(async () => {}, () => {
    retries++
    assert.equal(requestQuit(handler), 'allowed')
    retried.resolve()
  })

  // Queue this immediate *after* the flush starts. All promise callbacks must
  // have run by then, but a retry scheduled from those callbacks is still pending.
  assert.equal(handler.isQuitting, false)
  assert.equal(requestQuit(handler), 'cancelled')
  assert.equal(handler.isQuitting, true)
  await nextTurn()
  assert.equal(retries, 0)
  assert.equal(requestQuit(handler), 'cancelled')
  await retried.promise
  assert.equal(retries, 1)
})

test('repeated quit requests share one pending playback flush', async () => {
  const playback = deferred()
  const retried = deferred()
  let flushes = 0
  const handler = createAppQuitHandler(() => {
    flushes++
    return playback.promise
  }, retried.resolve)

  assert.equal(requestQuit(handler), 'cancelled')
  assert.equal(requestQuit(handler), 'cancelled')
  await nextTurn()
  assert.equal(requestQuit(handler), 'cancelled')
  playback.resolve()
  await retried.promise
  assert.equal(requestQuit(handler), 'allowed')
  assert.equal(flushes, 1)
})

test('a playback reporting failure still allows quit on the next attempt', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const retried = deferred()
  const handler = createAppQuitHandler(async () => { throw new Error('report failed') }, retried.resolve)
  assert.equal(requestQuit(handler), 'cancelled')
  await retried.promise
  assert.equal(requestQuit(handler), 'allowed')
  assert.equal(warn.mock.callCount(), 1)
})

test('the 1.5-second deadline retries once even if playback finishes later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const playback = deferred()
  const retried = deferred()
  let retries = 0
  const handler = createAppQuitHandler(() => playback.promise, () => {
    retries++
    retried.resolve()
  })
  assert.equal(requestQuit(handler), 'cancelled')
  t.mock.timers.tick(1499)
  await nextTurn()
  assert.equal(retries, 0)
  t.mock.timers.tick(1)
  await retried.promise
  assert.equal(requestQuit(handler), 'allowed')
  playback.resolve()
  await nextTurn()
  await nextTurn()
  assert.equal(retries, 1)
})
