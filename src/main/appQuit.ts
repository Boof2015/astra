const PLAYBACK_SHUTDOWN_TIMEOUT_MS = 1500

export function createAppQuitHandler(finishPlayback: () => Promise<void>, quit: () => void) {
  let phase: 'running' | 'waiting' | 'ready' = 'running'

  async function finishPlaybackAndQuit(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>(resolve => {
      timeout = setTimeout(resolve, PLAYBACK_SHUTDOWN_TIMEOUT_MS)
    })
    try {
      await Promise.race([finishPlayback(), deadline])
    } catch (error) {
      console.warn('Failed to finish playback reporting on quit:', error)
    } finally {
      clearTimeout(timeout)
    }

    // Electron must finish cancelling the first native quit before we retry.
    // A resolved playback promise can run within that same native callback.
    setImmediate(() => {
      phase = 'ready'
      quit()
    })
  }

  return {
    get isQuitting(): boolean {
      return phase !== 'running'
    },
    beforeQuit(event: { preventDefault(): void }): void {
      if (phase === 'ready') return
      event.preventDefault()
      if (phase === 'waiting') return
      phase = 'waiting'
      void finishPlaybackAndQuit()
    },
  }
}
