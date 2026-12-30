export interface MultichannelAudioChunk {
  channels: Float32Array[]
}

export interface AmbientSpectrumModule {
  pushSamples(samples: Float32Array, sampleRate: number): void
  /** Normalized heights, one per CSS column. Reading never advances smoothing. */
  getFrame(width: number): Float32Array
  reset(): void
}
