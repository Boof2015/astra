import { AdaptiveNormalization, adaptiveNormalizationRampSeconds, ADAPTIVE_NORMALIZATION_MIN_DELTA_DB } from './adaptiveNormalization'
import type { RemoteAudioAnalysis, RemoteAudioLoudness } from '../../types/remoteAudioAnalysis'
import { AutomaticQualityCoordinator, type AutomaticPlaybackSnapshot } from './AutomaticQualityCoordinator'
import { playbackQualityRequest, type StreamingQualityRequest } from '../../types/streamingQuality'
import { isRetainedRemoteSource, retainedRemoteSourceFromPath } from '../../shared/audio/retainedRemoteSource'
import { createMonoSampleQueue, createStereoSampleQueue, createMultichannelSampleQueue, createMiniSampleQueue } from './visualizerSampleQueue'
import type { PlaybackState, EQBand, Track } from '../types/audio'
import type { RemoteAudioLoadProgress, RemoteStreamChunk, RemoteStreamEvent, RemoteStreamInfo } from '../../types/remoteStream'
import type {
  ParallaxAudioChunk,
  ParallaxNormalizationMode,
  ParallaxOutputLatencyMetrics,
  ParallaxStreamInfo,
  ParallaxTimelineState
} from '../../types/parallax'
import {
  PARALLAX_AUDIO_CHUNK_FRAMES,
  clampParallaxPlaybackRatePpm,
  mapHostTimeToSinkTimeMs,
  resolveParallaxStreamNormalization
} from '../../types/parallax'
import type {
  AudioBufferMemoryStats,
  NativeAudioCapabilities,
  NativeAudioDspConfig,
  NativeAudioDiagnosticReport,
  NativeAudioEvent,
  NativeAudioPlaybackSnapshot,
  NativeAudioOutputStatus,
  NativeAudioTrackMetadata,
  NativeAudioTrackLoadResult,
  NativeAudioTrackGain,
  NativeRemoteNormalizationState,
  NativeAudioVisualizerTapDemand,
  PlaybackOutputMode
} from '../../types/nativeAudio'
import type { MultichannelAudioChunk } from '../../types/audioAnalysis'
import type { ScopeKind } from '../../types/scopePopout'
import {
  builtinHrtfProfile,
  type HrtfProfileError,
  type HrtfProfileSelection,
  type HrtfProfileSummary,
  type HrtfProfileValidationError,
} from '../../types/hrtfProfiles'
import { SCOPE_KINDS } from '../../types/scopePopout'
import { ProgressiveWaveformAccumulator } from './waveformExtractor'
import {
  deinterleaveProgressivePcm,
  shouldUsePlanarLocalProgressiveChunk,
} from './progressivePcm'
import {
  copyCompleteFloat32PcmToChannels,
  validateCompleteFloat32Pcm,
  type CompleteFloat32Pcm,
} from './completePcm'
import {
  clampDiagnosticDurationMs,
  summarizePcmTransportTimings,
  sumDiagnosticDurations,
  type PcmTransportTimingSummary,
} from './pcmTransportTimings'
import {
  cancelLocalPcmStreamRequest,
  isLocalPcmDecodeLimitExceededError,
  LocalPcmStreamDecodeError,
  preferLocalPcmStreamWithLegacyFallback,
  type LocalPcmStreamClient,
} from './localPcmStreamClient'
import {
  isLocalPcmDecodeLimitRefusal,
} from '../../shared/localPcmStream'
import { detectIamfContainer, type IamfContainerKind } from '../../shared/iamf/detect'
import {
  IamfDecodeCancelledError,
  IamfDecoderClient,
  type IamfDecodeHandle,
} from './iamfDecoder'
import {
  ProgressiveKWeightedLoudnessAnalyzer,
  analyzeAudioBufferLoudness,
  dbToLinear,
  resolveStaticNormalizationGain,
  type LoudnessAnalysis
} from './loudness'
import {
  applySourceSpeakerOverridesToStereoAmbientUpmixPlan,
  canUseStereoAdaptiveUpmix,
  canUseStereoAmbientUpmix,
  isIdentityChannelMixMatrix,
  normalizeStereoUpmixMode,
  resolveChannelMixMatrix,
  resolveStereoAmbientUpmixPlan,
  type ChannelMixMatrix,
  type StereoAmbientUpmixRoute,
  type StereoUpmixMode
} from '../utils/sourceChannelLayout'
import {
  buildSpatialSpeakerMessage,
  SPATIAL_MAX_SPEAKERS,
  type SpatialMode,
  type VirtualSpeaker
} from '../utils/virtualSpeakerLayout'
import {
  buildSpeakerHardwareRoutingPlan,
  createDefaultDeviceSpeakerProfile,
  getSpeakerLayoutDefinition,
  isSpeakerRoleId,
  normalizeDeviceMaxChannels,
  normalizeDeviceSpeakerProfile,
  normalizeSourceSpeakerRoutingMap,
  resolveDirectSpeakerIds,
  type DeviceSpeakerProfile,
  type SourceSpeakerRoutingMap,
  type SpeakerRoleId,
} from '../utils/speakerLayout'

type EventCallback = (...args: unknown[]) => void

export type SpatialWorkletState = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported-samplerate'

export interface SpatialStatus {
  state: SpatialWorkletState
  sampleRate: number | null
  taps: number
  message: string | null
  profileId: string
  profileName: string
  switchingProfileId: string | null
}

interface PreparedSpeakerFilter {
  index: number
  gain: number
  isLfe: boolean
  left?: Float32Array
  right?: Float32Array
}

interface PreparedHrtfConfig {
  sampleRate: number
  blockSize: number
  taps: number
  fftSize: number
  fftBins: number
  filterLen: number
}

interface PreparedHrtfProfile {
  worker: Worker
  config: PreparedHrtfConfig
  filters: PreparedSpeakerFilter[]
}

interface SpatialRendererInstance {
  node: AudioWorkletNode
  outputGain: GainNode
  prepWorker: Worker
  profile: HrtfProfileSummary
  taps: number
}

const ANALYSIS_DELAY_MAX_MS = 2500
const ANALYSIS_DELAY_MAX_SEC = ANALYSIS_DELAY_MAX_MS / 1000
const BIT_PERFECT_UNSUPPORTED_MESSAGE = 'Bit-perfect mode bypasses all app DSP and uses exclusive/direct device output.'
const REMOTE_STREAM_PLAYABLE_SECONDS = 0.75
const REMOTE_NORMALIZATION_UPDATE_SECONDS = 5
const REMOTE_NORMALIZATION_MIN_DELTA_DB = 1
const REMOTE_NORMALIZATION_SLEW_MS = 250
const REMOTE_WAVEFORM_UPDATE_INTERVAL_MS = 250
const LOCAL_PROGRESSIVE_WAVEFORM_SAMPLE_BUDGET = 4096
const PARALLAX_HOST_STREAM_LOOKAHEAD_MS = 3000
const PARALLAX_HOST_STREAM_SLEEP_SLICE_MS = 250

// Short fade applied to standard Web Audio playback so play/pause/skip transitions are not abrupt.
const PLAYBACK_FADE_MS = 150
// Extra delay before tearing down a faded-out source, so the audio-thread ramp fully reaches 0.
const FADE_STOP_EPSILON_MS = 20
// Sub-perceptual fade-node dip used when an instant manual skip promotes the prebuffered next
// track immediately: the outgoing source is stopped at the bottom of the dip so its mid-sample
// cutoff lands in silence (no click), while the incoming source's onset rides the dip back up.
const SKIP_DECLICK_MS = 12
const SPATIAL_PROFILE_CROSSFADE_MS = 50
const SPATIAL_PREP_TIMEOUT_MS = 20_000
const SPEAKER_TEST_DURATION_SECONDS = 0.75
const SPEAKER_TEST_FADE_SECONDS = 0.05
const SPEAKER_TEST_DUCK_ATTACK_SECONDS = 0.04
const SPEAKER_TEST_DUCK_RELEASE_SECONDS = 0.12
const SPEAKER_TEST_DUCK_GAIN = Math.pow(10, -18 / 20)
const SPEAKER_TEST_LEVEL_GAIN = Math.pow(10, -18 / 20)

const NORMALIZATION_MIN_GAIN_DB = -18
const NORMALIZATION_MAX_GAIN_DB = 6
const NORMALIZATION_PEAK_CEILING_LINEAR = 0.98
const BIT_PERFECT_VISUALIZER_TARGET_PEAK = 0.92
const BIT_PERFECT_VISUALIZER_GAIN_RISE_SMOOTHING = 0.08
const BIT_PERFECT_VISUALIZER_GAIN_FALL_SMOOTHING = 0.28
const BIT_PERFECT_VISUALIZER_SILENCE_RMS = 1e-4

const CALIBRATION_RTT_MAX_MS = 2500
const CALIBRATION_CAPTURE_WINDOW_SEC = 4
const CALIBRATION_PASSES = 3
const CALIBRATION_MIN_SUCCESSFUL_PASSES = 2
const CALIBRATION_MIN_CONFIDENCE = 0.22
const CALIBRATION_MIN_CORRELATION = 0.12
const CALIBRATION_MIN_PEAK_RATIO = 0.6
const CALIBRATION_CHIRP_DURATION_SEC = 0.3
const CALIBRATION_GAP_SEC = 0
const CALIBRATION_BURST_COUNT = 1
const CALIBRATION_BURST_WEIGHTS: readonly number[] = [1.0]
const CALIBRATION_LEAD_IN_SEC = 0.12
const CALIBRATION_OUTPUT_GAIN = 0.72
const CALIBRATION_START_FREQ_HZ = 2000
const CALIBRATION_END_FREQ_HZ = 8000
const CALIBRATION_DOWNSAMPLE_FACTOR = 4
const CALIBRATION_PRE_ROLL_SEC = 0.02
const CALIBRATION_SEARCH_TAIL_SEC = 0.2
const CALIBRATION_PEAK_SEPARATION_SEC = 0.03
const CALIBRATION_DIRECT_PATH_RELATIVE_THRESHOLD = 0.72
const CALIBRATION_MIN_RELATIVE_SEGMENT_ENERGY = 0.08
const CALIBRATION_MIN_CORRELATION_FOR_PEAK_SCAN = 0.08
const CALIBRATION_MAX_PEAK_CANDIDATES = 10
const CALIBRATION_PERIOD_ALIAS_CORRELATION_THRESHOLD = 0.93
const CALIBRATION_PERIOD_ALIAS_ENERGY_THRESHOLD = 0.75
const CALIBRATION_ROUNDTRIP_OVERSHOOT_TOLERANCE_MS = 225
const CALIBRATION_EDGE_LOCK_MARGIN_MS = 40
const CALIBRATION_EDGE_LOCK_MIN_CONFIDENCE = 0.72
const CALIBRATION_EDGE_LOCK_MAX_SPREAD_MS = 35
const DIFFERENTIAL_STAGGER_MS = 700
const DIFFERENTIAL_SCHEDULE_HEADROOM_MS = 220
const DIFFERENTIAL_SEARCH_PRE_ROLL_MS = 180
const DIFFERENTIAL_WIRED_SEARCH_WINDOW_MS = 550
const DIFFERENTIAL_BT_SEARCH_WINDOW_MS = 1200
const DIFFERENTIAL_MIN_BT_LATENCY_MS = 15
const DIFFERENTIAL_WIRED_FALLBACK_LATENCY_MS = 20
const DIFFERENTIAL_REFERENCE_PREVIEW_DELAY_MS = 80
const DIFFERENTIAL_REFERENCE_PREVIEW_TAIL_MS = 220
const DIFFERENTIAL_MIN_CORRELATION = 0.06
const DIFFERENTIAL_BT_GAIN_MULTIPLIER = 1.25
const DIFFERENTIAL_START_FREQ_HZ = 900
const DIFFERENTIAL_END_FREQ_HZ = 4200
const EMPTY_AUDIO_BUFFER_MEMORY_STATS: AudioBufferMemoryStats = {
  currentBytes: 0,
  nextBytes: 0,
  totalBytes: 0
}

export class SupersededAudioLoadError extends Error {
  constructor(message = 'Audio load was superseded by a newer request.') {
    super(message)
    this.name = 'SupersededAudioLoadError'
  }
}

export function isSupersededAudioLoadError(error: unknown): boolean {
  return error instanceof SupersededAudioLoadError
    || (
      error instanceof Error
      && (
        error.name === 'SupersededAudioLoadError'
        || error.name === 'SupersededNativeAudioLoadError'
      )
    )
}

type GainApplicationMode = ParallaxNormalizationMode

interface GainState {
  gainDb: number
  linearGain: number
  mode: GainApplicationMode
}

export interface VisualizerConsumerDemand {
  spectrum?: boolean
  fullscreenSpectrum?: boolean
  // Stereo side-line feed for the spectrum scope; only enqueued when a consumer
  // actually renders it (side-line enabled), so the queue stays empty otherwise.
  spectrumStereo?: boolean
  oscilloscope?: boolean
  vectorscope?: boolean
  spectrogram?: boolean
  vumeter?: boolean
  lufsmeter?: boolean
  waveform?: boolean
  // Stereo waveform feed; only enqueued while a consumer runs in stereo mode.
  waveformStereo?: boolean
  miniSpectrum?: boolean
  miniOscilloscope?: boolean
}

export interface ExternalLoudnessResult {
  loudnessLufs: number
  peakLinear: number | null
  source?: 'cache' | 'analysis'
}

export type LoadLoudnessSource = 'not_required' | 'cache' | 'analysis' | 'external' | 'renderer'

export interface AudioLoadTimings {
  /** Decoder work only. Kept as the compatibility alias for decodeWorkMs. */
  decodeMs: number
  /** Loudness work only. Kept as the compatibility alias for loudnessMs. */
  analysisMs: number
  decodeWorkMs?: number
  loudnessMs?: number
  standardLoadPipelineMs?: number
  /** Time ensuring the context is ready, including first-load worklet initialization. */
  audioContextInitMs?: number
  loudnessSource?: LoadLoudnessSource
  decodeRequestId?: number
  validPcmBytes?: number
  backingBufferBytes?: number
  allocationGrowthCount?: number
  transportRoute?: 'invoke' | 'message_port_stream'
  mainHandlerMs?: number
  binaryResolutionMs?: number
  probeMs?: number
  ffmpegMs?: number
  pcmAllocationMs?: number
  initialPcmAllocationMs?: number
  growthPcmAllocationMs?: number
  payloadFinalizationMs?: number
  preloadInvokeMs?: number
  rendererBridgeCallMs?: number
  /** Approximate IPC/scheduling residual; this does not prove a memcpy count. */
  electronIpcResidualMs?: number
  /** Approximate contextBridge/scheduling residual; this does not prove a memcpy count. */
  contextBridgeResidualMs?: number
  streamChunkCount?: number
  streamDispatchCopyMs?: number
  streamDispatchPostMs?: number
  streamTailMs?: number
  rendererPcmAssemblyAllocationMs?: number
  rendererPcmAssemblyCopyMs?: number
  rendererPortRequestMs?: number
  /** Non-overlapped stream tail estimate; transport and FFmpeg run concurrently. */
  streamTransportResidualMs?: number
  webAudioBufferAllocationMs?: number
  pcmDeinterleaveMs?: number
  /** Final synchronous AudioEngine state commit, excluding allocation, copy, and loudness. */
  pcmCommitMs?: number
  /** Aggregate renderer work after the bridge result became available. */
  postDeliveryCommitMs?: number
  nativeBinaryResolutionMs?: number
  nativeProbeMs?: number
  nativeDecodeMs?: number
  nativeLoadMs?: number
  nativeDeviceStartMs?: number
}

export type StandardPcmLoadOutcome = 'loaded' | 'failed' | 'cancelled' | 'progressive_required'

interface AudioLoadDataOptions {
  streamingQuality?: import('../../types/streamingQuality').StreamingQualityRequest
  replayGainDb?: number | null
  trackPath?: string | null
  // Pre-resolved loudness (DB lookup or main-process ffmpeg pass) so the
  // load path can skip the in-renderer full-buffer analysis.
  loudnessAnalysis?: Promise<ExternalLoudnessResult | null> | null
}

interface StandardTrackDecodeOptions extends AudioLoadDataOptions {
  priority?: 'interactive' | 'background'
}

interface PcmRendererDeliveryTiming {
  decodeRequestId: number
  rendererBridgeCallMs: number
  deliveredAt: number
  pipelineStartedAt: number
  audioContextInitMs?: number
}

interface InstalledPcmAudioBuffer {
  buffer: AudioBuffer
  validPcmBytes: number
  backingBufferBytes: number
  webAudioBufferAllocationMs: number
  pcmDeinterleaveMs: number
}

export interface AudioBufferReadyMetadata {
  trackPath: string | null
  /** Correlates a separately delivered native waveform that must not gate audio readiness. */
  waveformRequestId?: number | null
}

interface RemoteStreamLoadOptions {
  streamingQuality?: import('../../types/streamingQuality').StreamingQualityRequest
  replayGainDb?: number | null
  loudnessAnalysis?: ExternalLoudnessResult | null
  startTimeSeconds?: number | null
  preserveNext?: boolean
  automaticReplacement?: boolean
}

interface PlaybackModeSwitchResult {
  activeMode: PlaybackOutputMode
  capabilities: NativeAudioCapabilities
  message: string | null
}

interface ProgressiveNormalizationAccumulator {
  analyzer: ProgressiveKWeightedLoudnessAnalyzer
  nextUpdateFrameThreshold: number
  approximate: boolean
}

interface RemoteStreamRuntimeState {
  transport?: 'stratum-proof'
  qualityChanges?: import('../../types/remoteStream').RemoteStreamQualityChange[]
  quality?: import('../../types/streamingQuality').RemotePlaybackQuality
  sessionId: number
  path: string
  sourceType: 'local' | 'subsonic' | 'jellyfin' | 'plex'
  track: Track
  sampleRate: number
  channels: number
  durationSeconds: number
  startFrame: number
  bufferedFrames: number
  analyzedFrames: number
  currentFrame: number
  lastReportedConsumedFrame: number
  playRequested: boolean
  started: boolean
  paused: boolean
  sourceEnded: boolean
  /** Historical name: also covers a restartable segmented source without a cache file. */
  seekableCache: boolean
  /** Local input already participating in a mixed queue can keep staging next. */
  mixedHandoff?: boolean
  /** Preserve the existing local bus gain and DSP history when bridging PCM. */
  gainBase?: number
  /** Reuse already decoded local PCM when joining the streamed handoff route. */
  completeBuffer?: AudioBuffer
  startsAtContextTime?: number
  waveform: ProgressiveWaveformAccumulator
  lastWaveformUpdateAt: number
  waveformUpdateTimer: ReturnType<typeof setTimeout> | null
  normalization: ProgressiveNormalizationAccumulator | null
  adaptiveNormalization?: { estimator: AdaptiveNormalization; final: LoudnessAnalysis | null }
}

interface ParallaxSinkRuntimeState {
  streamId: string
  sampleRate: number
  channels: number
  durationSeconds: number
  normalizationGainDb: number
  normalizationMode: GainApplicationMode
  currentFrame: number
  // Wall time (performance.timeOrigin + performance.now() domain, ms) at which the worklet's
  // currentFrame was reported — derived by mapping the worklet's contextTime through our own
  // AudioContext.currentTime at receipt. Lets the renderer compute drift at the report's actual
  // instant instead of the next 1 Hz tick. 0 until the first position message arrives.
  currentFrameAtWallMs: number
  bufferedFrames: number
  bufferedEndFrame: number
  underruns: number
  playbackRatePpm: number
  starvedFrames: number
  rebuffering: boolean
}

interface ProgressiveSeekRequest {
  trackPath: string
  loadGeneration: number
  durationSeconds: number
  targetTime: number
  revision: number
  playRequested: boolean
  cancellation: Promise<void> | null
  operation: Promise<void> | null
  retainedStream: { node: AudioWorkletNode; state: RemoteStreamRuntimeState } | null
}

interface PreparedRemoteStream {
  state: RemoteStreamRuntimeState
  replayGainDb: number | null
  gain: GainState
  normalizationAnalysis?: LoudnessAnalysis | null
  waveformRequestId?: number | null
  ready: boolean
  resolve: () => void
  reject: (error: Error) => void
}

export type OutputDelayCalibrationFailureCode =
  | 'not-supported'
  | 'mic-denied'
  | 'mic-unavailable'
  | 'worklet-unavailable'
  | 'low-confidence'
  | 'timeout'
  | 'unknown'

export type OutputDelayCalibrationResult =
  | {
      ok: true
      roundTripMs: number
      confidence: number
      sampleRate: number
      inputLatencyMs: number | null
      outputLatencyMs: number | null
      baseLatencyMs: number | null
    }
  | {
      ok: false
      code: OutputDelayCalibrationFailureCode
      message: string
    }

export type DifferentialCalibrationResult =
  | {
      ok: true
      btOutputLatencyMs: number
      refOutputLatencyMs: number
      propagationBiasWarning: boolean
      confidence: number
      sampleRate: number
    }
  | {
      ok: false
      code: OutputDelayCalibrationFailureCode
      message: string
    }

type OutputDelayCalibrationPassResult =
  | {
      ok: true
      roundTripMs: number
      confidence: number
    }
  | {
      ok: false
      code: OutputDelayCalibrationFailureCode
      message: string
    }

interface CalibrationToneSignal {
  buffer: AudioBuffer
  referenceSequence: Float32Array
  leadInSamples: number
}

/**
 * AudioEngine - Core Web Audio API wrapper for audio playback and analysis
 *
 * Supports gapless playback through pre-buffering and sample-accurate scheduling.
 *
 * Audio Graph:
 * Playback: Source -> logical speaker matrix -> Normalization/EQ/Volume -> hardware output mapper -> Destination
 * Analysis tap: Source -> AnalysisNormalizationGain -> AnalysisDelay -> AudioWorklet -> Silent sink (for pull)
 * EQ visual tap: Post-EQ -> EQAnalysisDelay -> EQAnalyser -> Silent sink (for the EQ overlay)
 */
export class AudioEngine {
  private context: AudioContext | null = null
  private sourceNode: AudioBufferSourceNode | null = null
  private gainNode: GainNode | null = null
  // Final-stage gain used only for play/pause/skip fades, independent of volume/mute and normalization.
  private fadeGainNode: GainNode | null = null
  // Main-program ducking lives after fades and before the final hardware mapper.
  private programDuckGainNode: GainNode | null = null
  private hardwareMapperNodes: AudioNode[] = []
  private activeSpeakerTestSource: AudioBufferSourceNode | null = null
  private activeSpeakerTestNodes: AudioNode[] = []
  private activeSpeakerTestRole: SpeakerRoleId | null = null
  private speakerTestLevelGainNode: GainNode | null = null
  // Pending teardown of a faded-out source after pause(); cleared if play/stop/seek/load takes over.
  private pauseFadeTimer: ReturnType<typeof setTimeout> | null = null
  private normalizationGainNode: GainNode | null = null
  private analysisNormalizationGainNode: GainNode | null = null
  private analysisDelayNode: DelayNode | null = null
  private analysisTapSinkNode: GainNode | null = null
  private workletNode: AudioWorkletNode | null = null
  private remoteStreamNode: AudioWorkletNode | null = null
  private parallaxSinkNode: AudioWorkletNode | null = null
  private workletLoaded: boolean = false
  private disableStandardAnalysisGraphDev: boolean = false
  private analysisDelayMs: number = 0

  // EQ nodes
  private preampNode: GainNode | null = null
  private eqFilters: BiquadFilterNode[] = []
  private eqAnalyserNode: AnalyserNode | null = null
  private eqAnalysisDelayNode: DelayNode | null = null
  private eqDisplayAnalyserNode: AnalyserNode | null = null
  private eqAnalysisTapSinkNode: GainNode | null = null
  private requestedEQBands: EQBand[] = []
  private requestedEQPreampDb: number = 0
  private requestedEQEnabled: boolean = false

  // Latest audio data from worklet (for visualizers)
  private latestLeftChannel: Float32Array = new Float32Array(0)
  private latestRightChannel: Float32Array = new Float32Array(0)
  private latestMonoChannel: Float32Array = new Float32Array(0)

  // Queue for accumulating oscilloscope samples (prevents sample loss)
  private readonly pendingOscilloscopeSamples = createMonoSampleQueue()
  private readonly pendingSpectrumSamples = createMonoSampleQueue()
  private readonly pendingFullscreenSpectrumSamples = createMonoSampleQueue()
  // Stereo spectrum chunks for the ported mid/side spectrum mode (references the same
  // left/right buffers; no extra allocation, only queued when spectrum is demanded).
  private readonly pendingSpectrumStereoSamples = createStereoSampleQueue()
  private readonly pendingSpectrogramSamples = createMonoSampleQueue()
  private readonly pendingVectorscopeSamples = createStereoSampleQueue()
  private readonly pendingVUMeterSamples = createMultichannelSampleQueue()
  private readonly pendingLUFSMeterSamples = createStereoSampleQueue()
  private readonly pendingWaveformSamples = createMonoSampleQueue()
  // Stereo waveform chunks for the ported stereo/multiband waveform mode.
  private readonly pendingWaveformStereoSamples = createStereoSampleQueue()
  private readonly pendingMiniVisualizerChunks = createMiniSampleQueue()
  private visualizerConsumerDemand: Map<string, VisualizerConsumerDemand> = new Map()
  private static readonly EMPTY_SAMPLES = new Float32Array(0)

  private audioBuffer: AudioBuffer | null = null
  private currentWaveformRequestId: number | null = null
  private currentBufferTrackPath: string | null = null
  private nextBufferTrackPath: string | null = null
  private nextWaveformRequestId: number | null = null
  private currentNormalizationAnalysis: LoudnessAnalysis | null = null
  private nextNormalizationAnalysis: LoudnessAnalysis | null = null
  private pendingCurrentLoudnessTrackPath: string | null = null
  private lastLoadTimings: AudioLoadTimings | null = null
  private lastPrebufferLoadTimings: AudioLoadTimings | null = null
  private startTime: number = 0
  private pauseTime: number = 0
  private _playbackState: PlaybackState = 'stopped'
  private _volume: number = 0.7
  private _isMuted: boolean = false
  private _normalizationEnabled: boolean = true
  private _replayGainEnabled: boolean = false
  private _targetLufs: number = -14 // Target loudness in dB RMS
  private _normalizationGainDb: number = 0
  private _normalizationMode: GainApplicationMode = 'off'
  private currentReplayGainDb: number | null = null
  private nextReplayGainDb: number | null = null
  private nextNormalizationGainDb: number | null = null
  private nextNormalizationLinearGain: number | null = null
  private nextNormalizationMode: GainApplicationMode | null = null
  private bitPerfectVisualizerGain: number = 1
  private bitPerfectVisualizerGainInitialized: boolean = false

  // Gapless playback support
  private nextBuffer: AudioBuffer | null = null
  private nextSourceNode: AudioBufferSourceNode | null = null
  private scheduledEndTime: number = 0
  private isGaplessTransition: boolean = false

  private animationFrame: number | null = null
  private eventListeners: Map<string, Set<EventCallback>> = new Map()
  private multichannelEnabled: boolean = false
  private includeLfeInDownmix: boolean = false
  private stereoUpmixMode: StereoUpmixMode = 'off'
  private adaptiveInputNode: GainNode | null = null
  private adaptiveWorkletNode: AudioWorkletNode | null = null
  private adaptiveWorkletModuleLoaded: boolean = false
  private adaptiveWorkletState: 'idle' | 'loading' | 'ready' | 'error' = 'idle'
  private adaptiveRendererKey: string | null = null
  private adaptiveRendererGeneration: number = 0
  private adaptiveRoutingSink: AudioNode | null = null
  private adaptiveLatencyFrames: number = 0
  private sourceSpeakerRoutingMap: SourceSpeakerRoutingMap = {}
  private deviceMaxOutputChannels: number = 2
  private speakerProfile: DeviceSpeakerProfile = createDefaultDeviceSpeakerProfile(2)
  // Astra Spatial Engine (binaural render stage). The worklet node is lazy:
  // created on first enable, then kept for the AudioContext's lifetime.
  private spatialMode: SpatialMode = 'off'
  private virtualSpeakers: VirtualSpeaker[] = []
  private spatialInputNode: GainNode | null = null
  private spatialWorkletNode: AudioWorkletNode | null = null
  private spatialOutputGainNode: GainNode | null = null
  private spatialPrepWorker: Worker | null = null
  private spatialWorkletState: SpatialWorkletState = 'idle'
  private spatialWorkletModuleLoaded: boolean = false
  private spatialTailTaps: number = 0
  private spatialStatusMessage: string | null = null
  private spatialProfile: HrtfProfileSummary = builtinHrtfProfile()
  private spatialSwitchingProfileId: string | null = null
  private spatialProfileSwitchGeneration: number = 0
  private spatialSpeakerGeneration: number = 0
  private spatialActivationQueue: Promise<void> = Promise.resolve()
  private iamfDecoder: IamfDecoderClient | null = null
  private activeIamfDecodes: Set<IamfDecodeHandle> = new Set()
  private sourceRoutingNodes: WeakMap<AudioNode, {
    inputNode: AudioNode | null
    nodes: AudioNode[]
  }> = new WeakMap()
  private playbackOutputMode: PlaybackOutputMode = 'standard'
  private nativeCapabilities: NativeAudioCapabilities = {
    processedExclusiveAvailable: false,
    reasonProcessedExclusiveUnavailable: 'Native processed exclusive playback is unavailable in this build.',
    bitPerfectAvailable: false,
    reasonUnavailable: 'Native bit-perfect playback is unavailable in this build.',
    activeBackend: 'unavailable',
    selectedDeviceId: null,
    selectedDeviceMaxChannels: null,
    devices: []
  }
  private nativeSnapshot: NativeAudioPlaybackSnapshot | null = null
  private nativeRequestedSampleRate: number | null = null
  private nativeLimiterEnabled: boolean = true
  private nativeScopePollFrameId: number | null = null
  private nativeEventUnsubscribe: (() => void) | null = null
  private nextNativeLifecycleSuppressionToken: number = 1
  private nativeLifecycleSuppressionTokens: Set<number> = new Set()
  private retainedNativeLoadSuppressionToken: number | null = null
  private remoteStreamChunkUnsubscribe: (() => void) | null = null
  private remoteStreamEventUnsubscribe: (() => void) | null = null
  private nativeModeMessage: string | null = null
  private nativeNextTrackBuffered: boolean = false
  private nativeCurrentPlaybackSequence: number | null = null
  private nativeNextPlaybackSequence: number | null = null
  private lastNativeProcessingStatusRefreshAt = 0
  private lastNativeVisualizerTapDemand: NativeAudioVisualizerTapDemand | null = null
  private nativeSeekPromise: Promise<void> | null = null
  private pendingNativeSeekTime: number | null = null
  private remoteStreamState: RemoteStreamRuntimeState | null = null
  private nativeRemoteProgress: RemoteAudioLoadProgress | null = null
  private automaticQualityProgress: RemoteAudioLoadProgress | null = null
  private automaticQualityPause: { sessionId: number; resolve: (frame: number) => void } | null = null
  private automaticQuality = new AutomaticQualityCoordinator({
    snapshot: () => this.automaticQualitySnapshot(),
    recommend: state => window.electronAPI.recommendAutomaticQuality(state),
    prepare: (id, state, request) => window.electronAPI.prepareAutomaticQuality(id, state.path, request,
      state.position, playbackQualityRequest(state.quality)),
    release: id => window.electronAPI.releaseAutomaticQuality(id),
    failed: state => window.electronAPI.automaticQualityFailed(state.path, state.quality.mode!),
    committed: state => window.electronAPI.automaticQualityCommitted(state.path, state.quality.mode!, state.quality.requested),
    apply: (state, request) => this.changeAutomaticQuality(state, request)
  })
  private nativeRemoteBufferCapacitySeconds = 8
  private pendingProgressiveLoadGeneration: number | null = null
  private progressiveSeek: ProgressiveSeekRequest | null = null
  private nextRemoteStream: PreparedRemoteStream | null = null
  private nextCompleteStreamId = -1
  private pendingNextProgressiveGeneration: number | null = null
  private parallaxSinkState: ParallaxSinkRuntimeState | null = null
  // §21 Gapless sink handoff. Staged next stream, held alongside `parallaxSinkState` from
  // pre-announce until the boundary crossover. Its worklet node is created via the normal factory,
  // so its onmessage stays inert (gated on `node !== this.parallaxSinkNode`) until `promoteParallaxNextSink`
  // swaps it into the active slot.
  private parallaxNextSinkState: ParallaxSinkRuntimeState | null = null
  private parallaxNextSinkNode: AudioWorkletNode | null = null
  private remotePlayPromise: Promise<void> | null = null
  private remotePlayResolver: (() => void) | null = null
  private remotePlayRejecter: ((error: Error) => void) | null = null
  private normalizationApproximate: boolean = false
  private loadGeneration = 0
  private prebufferGeneration = 0
  private currentPcmDecodeGeneration = 0
  private nextLocalPcmDecodeRequestId = 1
  /** Optional injected transport used by deterministic renderer tests. */
  private localPcmStreamClient: LocalPcmStreamClient | undefined
  private activeCurrentPcmDecodeRequestId: number | null = null
  private activePrebufferPcmDecodeRequestId: number | null = null
  private activePrebufferPcmDecodeTrackPath: string | null = null
  private parallaxHostPublishGeneration = 0
  // §21 Gapless sink handoff (host side). The next-buffer publish loop streams the WHOLE next track
  // (captured by reference) and must survive the gapless swap that makes that buffer the current
  // one — so it can't share the integer generation a fresh pre-announce would bump. Each loop holds
  // a unique token in this set; `parallaxPendingNextPublishToken` marks the not-yet-promoted loop a
  // new pre-announce / cancel may supersede. `promoteParallaxHostNextPublish` detaches the pending
  // token so the loop keeps running as the current stream.
  private readonly parallaxNextPublishTokens = new Set<symbol>()
  private parallaxPendingNextPublishToken: symbol | null = null
  // Parallax trim test tone (a synced metronome) — fully separate from track playback so it never
  // touches _playbackState / gapless / now-playing. It rides the same host-stream sync path.
  private testToneBuffer: AudioBuffer | null = null
  private testToneSourceNode: AudioBufferSourceNode | null = null
  private testToneNormalizationBypassNode: GainNode | null = null
  private testToneStartContextTime: number | null = null
  private testToneStartSourceFrame = 0
  private testTonePublishGeneration = 0
  // Phase 0 diagnostics: rolling window of (currentTime - getOutputTimestamp().contextTime) in ms,
  // median-filtered to a stable un-quantized output-latency estimate.
  private parallaxTimestampLatencySamples: number[] = []
  private readonly parallaxTimestampLatencyWindow = 31
  // §14.1.1 — per-sink manual trim. Positive = emit earlier. Flows into
  // `getParallaxEndpointLatencyMs()` so all three scheduling sites + the drift loop + the predictor
  // snap target see it on the next tick. Pushed by the host via `sink-trim-update` events.
  private parallaxSinkAdvanceMs = 0

  // Track change callbacks (for visualizer reset)
  private trackChangeCallbacks: (() => void)[] = []

  constructor() {
    // Lazy init AudioContext on first user interaction
  }

  getPlaybackOutputMode(): PlaybackOutputMode {
    return this.playbackOutputMode
  }

  getBitPerfectUnavailableMessage(): string {
    return this.nativeModeMessage ?? this.nativeCapabilities.reasonUnavailable ?? BIT_PERFECT_UNSUPPORTED_MESSAGE
  }

  getNativeAudioCapabilities(): NativeAudioCapabilities {
    return this.nativeCapabilities
  }

  async refreshNativeAudioCapabilities(): Promise<NativeAudioCapabilities> {
    await this.initNativeAudio()
    return this.refreshNativeCapabilities()
  }

  isBitPerfectActive(): boolean {
    return this.playbackOutputMode === 'bitperfect' && Boolean(this.nativeSnapshot?.outputStatus.bitPerfectActive)
  }

  private isNativeExclusiveMode(mode: PlaybackOutputMode = this.playbackOutputMode): boolean {
    return mode === 'exclusive' || mode === 'bitperfect'
  }

  private isProcessedExclusiveMode(mode: PlaybackOutputMode = this.playbackOutputMode): boolean {
    return mode === 'exclusive'
  }

  getNativeAudioOutputStatus(): NativeAudioOutputStatus | null {
    return this.nativeSnapshot?.outputStatus ?? null
  }

  async getNativeAudioDiagnosticReport(): Promise<NativeAudioDiagnosticReport> {
    return window.nativeAudioAPI.getNativeAudioDiagnosticReport()
  }

  isBitPerfectRouteActive(): boolean {
    return this.isBitPerfectActive()
  }

  getPlaybackModeStatusMessage(): string | null {
    if (this.playbackOutputMode === 'standard') return null
    if (this.playbackOutputMode === 'exclusive') {
      if (this.nativeSnapshot?.outputStatus.processing.exclusiveActive) return null
      return this.nativeSnapshot?.outputStatus.failureSummary
        ?? (this.nativeCapabilities.processedExclusiveAvailable
          ? 'Exclusive DSP output is verified only while the native stream is running.'
          : this.nativeCapabilities.reasonProcessedExclusiveUnavailable)
    }
    if (this.nativeCapabilities.bitPerfectAvailable && this.nativeSnapshot?.outputStatus.bitPerfectActive) {
      return null
    }
    return this.nativeSnapshot?.outputStatus.failureSummary
      ?? (this.nativeCapabilities.bitPerfectAvailable
        ? 'Exclusive output requested; bit-perfect status is verified only while the native stream is running.'
        : this.getBitPerfectUnavailableMessage())
  }

  async setPlaybackOutputMode(mode: PlaybackOutputMode): Promise<PlaybackModeSwitchResult> {
    this.stopSpeakerTestTone()
    if (mode === 'standard') {
      if (this.isNativeExclusiveMode()) {
        void window.nativeAudioAPI.stop()
      }
      this.playbackOutputMode = 'standard'
      this.nativeModeMessage = null
      this.nativeSnapshot = null
      this.nativeNextTrackBuffered = false
      this.nativeCurrentPlaybackSequence = null
      this.nativeNextPlaybackSequence = null
      this.nativeLifecycleSuppressionTokens.clear()
      this.retainedNativeLoadSuppressionToken = null
      this.stopNativeScopePolling()
      this.notifyTrackChange()
      if (this.context) {
        this.rebuildStandardAnalysisGraphRouting()
        await this.ensureAdaptiveUpmixer()
      }
      if (this.spatialMode === 'binaural') {
        // Re-arm the binaural renderer (it was inert while bit-perfect
        // bypassed the Web Audio graph). Playback is stopped at this point,
        // so this only prepares the worklet + routing prefs.
        void this.setSpatialMode('binaural')
      }
      this.syncVisualizerTransportState()
      return {
        activeMode: this.playbackOutputMode,
        capabilities: this.nativeCapabilities,
        message: null
      }
    }

    const capabilities = await this.initNativeAudio()
    const available = mode === 'exclusive'
      ? capabilities.processedExclusiveAvailable
      : capabilities.bitPerfectAvailable
    const unavailableMessage = mode === 'exclusive'
      ? capabilities.reasonProcessedExclusiveUnavailable
      : capabilities.reasonUnavailable
    if (!available) {
      this.playbackOutputMode = mode
      this.nativeModeMessage = unavailableMessage
      this.nativeCurrentPlaybackSequence = null
      this.nativeNextPlaybackSequence = null
      this.nativeLifecycleSuppressionTokens.clear()
      this.retainedNativeLoadSuppressionToken = null
      this.stopNativeScopePolling()
      this.syncVisualizerTransportState()
      return {
        activeMode: this.playbackOutputMode,
        capabilities,
        message: unavailableMessage
      }
    }

    if (this._playbackState === 'playing' || this._playbackState === 'paused') {
      await Promise.resolve(this.stop())
    }
    await this.clearNextBuffer()
    this.audioBuffer = null
    this.currentWaveformRequestId = null
    this.currentNormalizationAnalysis = null
    this.playbackOutputMode = mode
    this.disposeAdaptiveUpmixer()
    this.nativeCurrentPlaybackSequence = null
    this.nativeNextPlaybackSequence = null
    this.nativeLifecycleSuppressionTokens.clear()
    this.retainedNativeLoadSuppressionToken = null
    this.nativeCapabilities = await window.nativeAudioAPI.configureNativeOutput({
      policy: mode === 'exclusive' ? 'processed' : 'direct',
      requestedSampleRate: mode === 'exclusive' ? this.nativeRequestedSampleRate : null
    })
    if (mode === 'exclusive') await this.syncNativeDspConfig()
    this.nativeModeMessage = mode === 'exclusive'
      ? 'Exclusive DSP output is verified only while the native stream is running.'
      : BIT_PERFECT_UNSUPPORTED_MESSAGE
    this.syncSpatialNodeConnection()
    this.notifyTrackChange()
    this.syncVisualizerTransportState()
    return {
      activeMode: this.playbackOutputMode,
      capabilities: this.nativeCapabilities,
      message: null
    }
  }

  private buildNativeDspConfig(): NativeAudioDspConfig {
    return {
      volume: this._volume,
      muted: this._isMuted,
      eqEnabled: this.requestedEQEnabled,
      preampDb: this.requestedEQPreampDb,
      eqBands: this.requestedEQBands.map(({ type, frequency, gain, Q }) => ({ type, frequency, gain, Q })),
      limiterEnabled: this.nativeLimiterEnabled
    }
  }

  private getNativeTrackGain(): NativeAudioTrackGain {
    const gain = this.resolveGainStateForAnalysis(this.currentNormalizationAnalysis, this.currentReplayGainDb)
    return { mode: gain.mode, gainDb: gain.gainDb,
      ...(this.currentBufferTrackPath && retainedRemoteSourceFromPath(this.currentBufferTrackPath)
        ? { normalizationTargetLufs: this._targetLufs } : {}) }
  }

  private adoptNativeNormalization(state: NativeRemoteNormalizationState | undefined): void {
    if (!state || !this.isProcessedExclusiveMode()) return
    this._normalizationGainDb = state.gain.gainDb
    this._normalizationMode = state.gain.mode
    this.normalizationApproximate = state.approximate
  }

  private async syncNativeDspConfig(): Promise<void> {
    if (!this.isProcessedExclusiveMode()) return
    this.nativeSnapshot = await window.nativeAudioAPI.setNativeDspConfig(this.buildNativeDspConfig())
    this.nativeSnapshot = await window.nativeAudioAPI.setNativeTrackGain(this.getNativeTrackGain())
    this.adoptNativeNormalization(this.nativeSnapshot.remoteNormalization)
  }

  private syncNativeTrackGain(): void {
    if (!this.isProcessedExclusiveMode()) return
    const gain = this.getNativeTrackGain()
    this.applyGainState({
      mode: gain.mode,
      gainDb: gain.gainDb,
      linearGain: this.toLinearGain(gain.gainDb)
    })
    void window.nativeAudioAPI.setNativeTrackGain(gain).then((snapshot) => {
      this.nativeSnapshot = snapshot
      this.adoptNativeNormalization(snapshot.remoteNormalization)
      this.emit('nativeOutputStatusChange', snapshot.outputStatus)
    }).catch((error) => {
      this.emit('error', error instanceof Error ? error : new Error('Failed to update native track gain'))
    })
  }

  private pushNativeDspConfig(): void {
    if (!this.isProcessedExclusiveMode()) return
    void this.syncNativeDspConfig().then(() => {
      if (this.nativeSnapshot) this.emit('nativeOutputStatusChange', this.nativeSnapshot.outputStatus)
    }).catch((error) => {
      this.emit('error', error instanceof Error ? error : new Error('Failed to update native DSP'))
    })
  }

  async setExclusiveSampleRate(sampleRate: number | null): Promise<void> {
    this.nativeRequestedSampleRate = Number.isFinite(sampleRate) && Number(sampleRate) > 0
      ? Math.round(Number(sampleRate))
      : null
    if (!this.isProcessedExclusiveMode()) return
    this.nativeCapabilities = await window.nativeAudioAPI.configureNativeOutput({
      policy: 'processed',
      requestedSampleRate: this.nativeRequestedSampleRate
    })
    await this.refreshNativeSnapshot()
  }

  getExclusiveSampleRate(): number | null {
    return this.nativeRequestedSampleRate
  }

  async setExclusiveLimiterEnabled(enabled: boolean): Promise<void> {
    this.nativeLimiterEnabled = Boolean(enabled)
    await this.syncNativeDspConfig()
  }

  isExclusiveLimiterEnabled(): boolean {
    return this.nativeLimiterEnabled
  }

  // Register callback for track changes (for visualizer reset)
  onTrackChange(callback: () => void): () => void {
    this.trackChangeCallbacks.push(callback)
    // Return unsubscribe function
    return () => {
      const index = this.trackChangeCallbacks.indexOf(callback)
      if (index !== -1) {
        this.trackChangeCallbacks.splice(index, 1)
      }
    }
  }

  // Notify all track change listeners
  private notifyTrackChange(): void {
    // Clear pending samples from previous track to prevent buffer pollution
    this.pendingOscilloscopeSamples.clear()
    this.pendingSpectrumSamples.clear()
    this.pendingFullscreenSpectrumSamples.clear()
    this.pendingSpectrumStereoSamples.clear()
    this.pendingSpectrogramSamples.clear()
    this.pendingVectorscopeSamples.clear()
    this.pendingVUMeterSamples.clear()
    this.pendingLUFSMeterSamples.clear()
    this.pendingWaveformSamples.clear()
    this.pendingWaveformStereoSamples.clear()
    this.pendingMiniVisualizerChunks.clear()
    this.clearLatestVisualizerChannels()
    this.resetBitPerfectVisualizerGain()
    this.trackChangeCallbacks.forEach(cb => cb())
  }

  setVisualizerConsumerDemand(consumerId: string, demand: VisualizerConsumerDemand): void {
    const nextDemand: VisualizerConsumerDemand = {
      spectrum: Boolean(demand.spectrum),
      fullscreenSpectrum: Boolean(demand.fullscreenSpectrum),
      spectrumStereo: Boolean(demand.spectrumStereo),
      oscilloscope: Boolean(demand.oscilloscope),
      vectorscope: Boolean(demand.vectorscope),
      spectrogram: Boolean(demand.spectrogram),
      vumeter: Boolean(demand.vumeter),
      lufsmeter: Boolean(demand.lufsmeter),
      waveform: Boolean(demand.waveform),
      waveformStereo: Boolean(demand.waveformStereo),
      miniSpectrum: Boolean(demand.miniSpectrum),
      miniOscilloscope: Boolean(demand.miniOscilloscope),
    }

    const hasAnyDemand = Object.values(nextDemand).some(Boolean)
    if (hasAnyDemand) {
      this.visualizerConsumerDemand.set(consumerId, nextDemand)
    } else {
      this.visualizerConsumerDemand.delete(consumerId)
    }
    this.pruneVisualizerQueuesForDemand()
    this.syncVisualizerTransportState()
  }

  clearVisualizerConsumerDemand(consumerId: string): void {
    if (this.visualizerConsumerDemand.delete(consumerId)) {
      this.pruneVisualizerQueuesForDemand()
      this.syncVisualizerTransportState()
    }
  }

  private hasVisualizerDemand(scope: Exclude<keyof VisualizerConsumerDemand, 'miniSpectrum' | 'miniOscilloscope'>): boolean {
    for (const demand of this.visualizerConsumerDemand.values()) {
      if (demand[scope]) {
        return true
      }
    }
    return false
  }

  private hasMiniVisualizerDemand(mode: 'spectrum' | 'oscilloscope'): boolean {
    const demandKey = mode === 'spectrum' ? 'miniSpectrum' : 'miniOscilloscope'
    for (const demand of this.visualizerConsumerDemand.values()) {
      if (demand[demandKey]) {
        return true
      }
    }
    return false
  }

  private hasAnyVisualizerDemand(): boolean {
    for (const demand of this.visualizerConsumerDemand.values()) {
      if (Object.values(demand).some(Boolean)) {
        return true
      }
    }
    return false
  }

  private clearLatestVisualizerChannels(): void {
    this.latestLeftChannel = new Float32Array(0)
    this.latestRightChannel = new Float32Array(0)
    this.latestMonoChannel = new Float32Array(0)
  }

  private shouldBypassStandardAnalysisGraph(): boolean {
    return this.playbackOutputMode === 'standard' && this.disableStandardAnalysisGraphDev
  }

  private syncStandardVisualizerStreaming(): void {
    if (!this.workletNode) return
    this.workletNode.port.postMessage({
      type: 'set-visualizer-streaming-enabled',
      enabled: (
        this.playbackOutputMode === 'standard'
        && !this.shouldBypassStandardAnalysisGraph()
        && this.hasAnyVisualizerDemand()
      )
    })
  }

  private getNativeVisualizerTapDemand(): NativeAudioVisualizerTapDemand {
    return {
      oscilloscope: (
        this.hasVisualizerDemand('oscilloscope')
        || this.hasVisualizerDemand('waveform')
        || this.hasMiniVisualizerDemand('oscilloscope')
      ),
      spectrum: (
        this.hasVisualizerDemand('spectrum')
        || this.hasVisualizerDemand('fullscreenSpectrum')
        || this.hasVisualizerDemand('spectrumStereo')
        || this.hasVisualizerDemand('spectrogram')
        || this.hasMiniVisualizerDemand('spectrum')
      ),
      vectorscope: (
        this.hasVisualizerDemand('vectorscope')
        || this.hasVisualizerDemand('lufsmeter')
        || this.hasVisualizerDemand('waveformStereo')
      ),
      vumeter: this.hasVisualizerDemand('vumeter'),
    }
  }

  private syncNativeVisualizerTapDemand(): void {
    if (!this.isNativeExclusiveMode() && this.lastNativeVisualizerTapDemand === null) {
      return
    }

    const demand = this.isNativeExclusiveMode()
      ? this.getNativeVisualizerTapDemand()
      : {
          oscilloscope: false,
          spectrum: false,
          vectorscope: false,
          vumeter: false,
        }

    if (
      this.lastNativeVisualizerTapDemand
      && this.lastNativeVisualizerTapDemand.oscilloscope === demand.oscilloscope
      && this.lastNativeVisualizerTapDemand.spectrum === demand.spectrum
      && this.lastNativeVisualizerTapDemand.vectorscope === demand.vectorscope
      && this.lastNativeVisualizerTapDemand.vumeter === demand.vumeter
    ) {
      return
    }

    this.lastNativeVisualizerTapDemand = demand
    void window.nativeAudioAPI.setVisualizerTapDemand(demand).catch(() => {
      // Ignore demand sync failures while native playback is unavailable or switching modes.
    })
  }

  private shouldPollNativeScopeData(): boolean {
    return this.isNativeExclusiveMode()
      && this._playbackState === 'playing'
      && this.hasAnyVisualizerDemand()
  }

  private syncNativeScopePolling(): void {
    if (this.shouldPollNativeScopeData()) {
      this.startNativeScopePolling()
    } else {
      this.stopNativeScopePolling()
    }
  }

  private syncVisualizerTransportState(): void {
    this.syncStandardVisualizerStreaming()
    this.syncNativeVisualizerTapDemand()
    this.syncNativeScopePolling()
  }

  private discardNativeScopeChunks(): void {
    if (!this.isNativeExclusiveMode()) return
    try {
      window.nativeAudioAPI.flushVisualizerChunks()
    } catch {
      // Ignore flush failures while tearing down visualizer demand.
    }
  }

  private pruneVisualizerQueuesForDemand(): void {
    if (!this.hasVisualizerDemand('oscilloscope')) {
      this.pendingOscilloscopeSamples.clear()
    }
    if (!this.hasVisualizerDemand('spectrum')) {
      this.pendingSpectrumSamples.clear()
    }
    if (!this.hasVisualizerDemand('fullscreenSpectrum')) {
      this.pendingFullscreenSpectrumSamples.clear()
    }
    if (!this.hasVisualizerDemand('spectrumStereo')) {
      this.pendingSpectrumStereoSamples.clear()
    }
    if (!this.hasVisualizerDemand('spectrogram')) {
      this.pendingSpectrogramSamples.clear()
    }
    if (!this.hasVisualizerDemand('vectorscope')) {
      this.pendingVectorscopeSamples.clear()
    }
    if (!this.hasVisualizerDemand('vumeter')) {
      this.pendingVUMeterSamples.clear()
    }
    if (!this.hasVisualizerDemand('lufsmeter')) {
      this.pendingLUFSMeterSamples.clear()
    }
    if (!this.hasVisualizerDemand('waveform')) {
      this.pendingWaveformSamples.clear()
    }
    if (!this.hasVisualizerDemand('waveformStereo')) {
      this.pendingWaveformStereoSamples.clear()
    }
    if (!this.hasMiniVisualizerDemand('spectrum') && !this.hasMiniVisualizerDemand('oscilloscope')) {
      this.pendingMiniVisualizerChunks.clear()
    }
    if (!this.hasAnyVisualizerDemand()) {
      this.clearLatestVisualizerChannels()
      this.discardNativeScopeChunks()
    }
  }

  private queueVisualizerSamples(channels: Float32Array[]): void {
    if (channels.length === 0 || channels[0].length === 0) return
    if (!this.hasAnyVisualizerDemand()) {
      this.clearLatestVisualizerChannels()
      return
    }
    const normalizedChannels = this.normalizeBitPerfectVisualizerSamples(channels) ?? channels
    this.queueCompatibilityVisualizerSamples(normalizedChannels)
    if (this.hasVisualizerDemand('vumeter')) {
      this.pendingVUMeterSamples.push({ channels: normalizedChannels }, this.visualizerFrameBudget())
    }
  }

  private visualizerFrameBudget(): number {
    return Math.max(1, Math.floor(this.getSampleRate() * 0.25))
  }

  // Queued chunks are shared by reference across queues and consumers:
  // every source hands the engine exclusively owned arrays (structured-clone
  // worklet messages, native flush results, normalization copies) and flush
  // consumers treat chunks as read only, so per-queue copies are unnecessary.
  private queueCompatibilityVisualizerSamples(channels: Float32Array[]): void {
    const normalizedLeft = channels[0]
    const normalizedRight = channels[1] ?? normalizedLeft
    this.latestLeftChannel = normalizedLeft
    this.latestRightChannel = normalizedRight

    const oscilloscopeDemand = this.hasVisualizerDemand('oscilloscope')
    const spectrumDemand = this.hasVisualizerDemand('spectrum')
    const fullscreenSpectrumDemand = this.hasVisualizerDemand('fullscreenSpectrum')
    const spectrumStereoDemand = this.hasVisualizerDemand('spectrumStereo')
    const spectrogramDemand = this.hasVisualizerDemand('spectrogram')
    const vectorscopeDemand = this.hasVisualizerDemand('vectorscope')
    const lufsMeterDemand = this.hasVisualizerDemand('lufsmeter')
    const waveformDemand = this.hasVisualizerDemand('waveform')
    const waveformStereoDemand = this.hasVisualizerDemand('waveformStereo')
    const miniSpectrumDemand = this.hasMiniVisualizerDemand('spectrum')
    const miniOscilloscopeDemand = this.hasMiniVisualizerDemand('oscilloscope')

    const shouldComputeMono = spectrumDemand || fullscreenSpectrumDemand || spectrogramDemand || miniSpectrumDemand
    let mono: Float32Array | null = null
    if (shouldComputeMono) {
      mono = normalizedLeft
      if (normalizedLeft !== normalizedRight) {
        mono = new Float32Array(Math.min(normalizedLeft.length, normalizedRight.length))
        for (let i = 0; i < mono.length; i++) {
          mono[i] = (normalizedLeft[i] + normalizedRight[i]) / 2
        }
      }
      this.latestMonoChannel = mono
    } else {
      this.latestMonoChannel = AudioEngine.EMPTY_SAMPLES
    }

    const maxFrames = this.visualizerFrameBudget()
    if (oscilloscopeDemand) this.pendingOscilloscopeSamples.push(normalizedLeft, maxFrames)
    if (spectrumDemand && mono) this.pendingSpectrumSamples.push(mono, maxFrames)
    if (fullscreenSpectrumDemand && mono) this.pendingFullscreenSpectrumSamples.push(mono, maxFrames)
    if (spectrumStereoDemand) this.pendingSpectrumStereoSamples.push({ left: normalizedLeft, right: normalizedRight }, maxFrames)
    if (spectrogramDemand && mono) this.pendingSpectrogramSamples.push(mono, maxFrames)
    if (miniSpectrumDemand || miniOscilloscopeDemand) {
      this.pendingMiniVisualizerChunks.push({
        left: miniOscilloscopeDemand ? normalizedLeft : AudioEngine.EMPTY_SAMPLES,
        mono: miniSpectrumDemand && mono ? mono : AudioEngine.EMPTY_SAMPLES,
      }, maxFrames)
    }
    if (vectorscopeDemand) this.pendingVectorscopeSamples.push({ left: normalizedLeft, right: normalizedRight }, maxFrames)
    if (lufsMeterDemand) this.pendingLUFSMeterSamples.push({ left: normalizedLeft, right: normalizedRight }, maxFrames)
    if (waveformDemand) this.pendingWaveformSamples.push(normalizedLeft, maxFrames)
    if (waveformStereoDemand) this.pendingWaveformStereoSamples.push({ left: normalizedLeft, right: normalizedRight }, maxFrames)
  }

  private resetBitPerfectVisualizerGain(): void {
    this.bitPerfectVisualizerGain = 1
    this.bitPerfectVisualizerGainInitialized = false
  }

  private normalizeBitPerfectVisualizerSamples(channels: Float32Array[]): Float32Array[] | null {
    if (this.playbackOutputMode !== 'bitperfect' || (!this._normalizationEnabled && !this._replayGainEnabled)) {
      return null
    }

    const desiredGain = this.resolveBitPerfectVisualizerGain(channels)
    if (!Number.isFinite(desiredGain) || Math.abs(desiredGain - 1) < 1e-4) {
      this.bitPerfectVisualizerGain = 1
      this.bitPerfectVisualizerGainInitialized = true
      return null
    }

    const appliedGain = this.bitPerfectVisualizerGainInitialized
      ? this.smoothBitPerfectVisualizerGain(desiredGain)
      : desiredGain

    this.bitPerfectVisualizerGain = appliedGain
    this.bitPerfectVisualizerGainInitialized = true

    return channels.map((channel) => {
      const normalizedChannel = new Float32Array(channel.length)
      for (let i = 0; i < channel.length; i++) {
        normalizedChannel[i] = Math.max(-1, Math.min(1, channel[i] * appliedGain))
      }
      return normalizedChannel
    })
  }

  private smoothBitPerfectVisualizerGain(desiredGain: number): number {
    const smoothing = desiredGain > this.bitPerfectVisualizerGain
      ? BIT_PERFECT_VISUALIZER_GAIN_RISE_SMOOTHING
      : BIT_PERFECT_VISUALIZER_GAIN_FALL_SMOOTHING

    return this.bitPerfectVisualizerGain + ((desiredGain - this.bitPerfectVisualizerGain) * smoothing)
  }

  private resolveBitPerfectVisualizerGain(channels: Float32Array[]): number {
    if (!this._normalizationEnabled) {
      return 1
    }

    let desiredGainDb: number
    if (this._replayGainEnabled && this.currentReplayGainDb != null) {
      desiredGainDb = this.currentReplayGainDb
    } else {
      const chunkLoudnessDb = this.calculateChunkLoudness(channels)
      if (chunkLoudnessDb == null) {
        return this.bitPerfectVisualizerGainInitialized ? this.bitPerfectVisualizerGain : 1
      }
      desiredGainDb = this._targetLufs - chunkLoudnessDb
    }

    const clampedGain = this.toLinearGain(this.clampGainDb(desiredGainDb))
    const peak = this.getChunkPeak(channels)
    if (!Number.isFinite(peak) || peak <= 0) {
      return clampedGain
    }

    return Math.min(clampedGain, BIT_PERFECT_VISUALIZER_TARGET_PEAK / peak)
  }

  private calculateChunkLoudness(channels: Float32Array[]): number | null {
    const sampleCount = channels.reduce((minimum, channel) => (
      minimum === null ? channel.length : Math.min(minimum, channel.length)
    ), null as number | null)
    if (sampleCount == null || sampleCount === 0 || channels.length === 0) return null

    let sumSquares = 0
    for (const channel of channels) {
      for (let i = 0; i < sampleCount; i++) {
        const sample = channel[i]
        sumSquares += sample * sample
      }
    }

    const rms = Math.sqrt(sumSquares / (sampleCount * channels.length))
    if (!Number.isFinite(rms) || rms < BIT_PERFECT_VISUALIZER_SILENCE_RMS) {
      return null
    }

    return 20 * Math.log10(rms + 1e-10)
  }

  private getChunkPeak(channels: Float32Array[]): number {
    let peak = 0

    for (const channel of channels) {
      for (let i = 0; i < channel.length; i++) {
        peak = Math.max(peak, Math.abs(channel[i]))
      }
    }

    return peak
  }

  private async initNativeAudio(): Promise<NativeAudioCapabilities> {
    this.nativeCapabilities = await window.nativeAudioAPI.initialize()
    if (this.nativeEventUnsubscribe === null) {
      this.nativeEventUnsubscribe = window.nativeAudioAPI.onEvent((event) => {
        this.handleNativeAudioEvent(event)
      })
    }
    await this.refreshNativeSnapshot()
    return this.nativeCapabilities
  }

  private async refreshNativeCapabilities(): Promise<NativeAudioCapabilities> {
    this.nativeCapabilities = await window.nativeAudioAPI.getCapabilities()
    this.emit('nativeCapabilitiesChange', this.nativeCapabilities)
    return this.nativeCapabilities
  }

  private beginNativeLifecycleSuppression(): number {
    const token = this.nextNativeLifecycleSuppressionToken++
    this.nativeLifecycleSuppressionTokens.add(token)
    return token
  }

  private finishNativeLifecycleSuppression(token: number): void {
    this.nativeLifecycleSuppressionTokens.delete(token)
  }

  private replaceRetainedNativeLoadSuppression(): void {
    if (this.retainedNativeLoadSuppressionToken !== null) {
      this.finishNativeLifecycleSuppression(this.retainedNativeLoadSuppressionToken)
    }
    this.retainedNativeLoadSuppressionToken = this.beginNativeLifecycleSuppression()
  }

  private consumeRetainedNativeLoadSuppression(): void {
    if (this.retainedNativeLoadSuppressionToken === null) return
    this.finishNativeLifecycleSuppression(this.retainedNativeLoadSuppressionToken)
    this.retainedNativeLoadSuppressionToken = null
  }

  private shouldSuppressNativeLifecycleEvents(): boolean {
    return this.isNativeExclusiveMode()
      && (this.nativeLifecycleSuppressionTokens.size > 0
        || (this._playbackState === 'loading' && !this.nativeSnapshot?.buffering))
  }

  private adoptNativePlaybackSequence(snapshot: NativeAudioPlaybackSnapshot | null): void {
    const sequence = snapshot?.playbackSequence
    if (Number.isSafeInteger(sequence) && Number(sequence) > 0) {
      this.nativeCurrentPlaybackSequence = Number(sequence)
    }
  }

  private async refreshNativeSnapshot(): Promise<NativeAudioPlaybackSnapshot | null> {
    if (!this.isNativeExclusiveMode() && this.nativeSnapshot === null) {
      return null
    }
    try {
      this.nativeSnapshot = await window.nativeAudioAPI.getPlaybackSnapshot()
      this.adoptNativePlaybackSequence(this.nativeSnapshot)
      this.adoptNativeNormalization(this.nativeSnapshot.remoteNormalization)
      this.emit('nativeOutputStatusChange', this.nativeSnapshot.outputStatus)
      return this.nativeSnapshot
    } catch {
      return this.nativeSnapshot
    }
  }

  private handleNativeAudioEvent(event: NativeAudioEvent): void {
    const lifecycleEvent = event.type === 'stateChange'
      || event.type === 'timeUpdate'
      || event.type === 'durationChange'
      || event.type === 'gaplessTransition'
      || event.type === 'ended'
    if (
      lifecycleEvent
      && (
        !this.isNativeExclusiveMode()
        || this.shouldSuppressNativeLifecycleEvents()
      )
    ) {
      return
    }
    if (lifecycleEvent) {
      const expectedSequence = event.type === 'gaplessTransition'
        ? this.nativeNextPlaybackSequence
        : this.nativeCurrentPlaybackSequence
      if (expectedSequence === null || event.playbackSequence !== expectedSequence) return
    }
    switch (event.type) {
      case 'prebufferInvalidated':
        if (!this.isNativeExclusiveMode() || this.nextBufferTrackPath !== event.path) return
        this.nativeNextTrackBuffered = false
        this.nativeNextPlaybackSequence = null
        this.nextBufferTrackPath = null
        this.emit('remotePrebufferInvalidated')
        break
      case 'remoteProgress': {
        if (!this.isNativeExclusiveMode() || this.nativeLifecycleSuppressionTokens.size > 0
          || event.playbackSequence !== this.nativeCurrentPlaybackSequence
          || event.progress.path !== this.currentBufferTrackPath) return
        this.nativeRemoteProgress = event.progress
        this.adoptNativeNormalization(event.remoteNormalization)
        this.nativeRemoteBufferCapacitySeconds = event.bufferCapacitySeconds
        if (this.nativeSnapshot) this.nativeSnapshot = { ...this.nativeSnapshot,
          progressiveSessionId: event.progressiveSessionId, buffering: event.buffering, currentTime: event.currentTime }
        const state = event.playbackState === 'starting' || (event.buffering && event.playbackState === 'playing')
          ? 'loading' : event.playbackState
        if (this._playbackState !== state) {
          this._playbackState = state
          this.emit('stateChange', state)
        }
        this.emit('nativeRemoteProgress', event.progress)
        break
      }
      case 'stateChange':
        if (this.nativeSnapshot) {
          this.nativeSnapshot = {
            ...this.nativeSnapshot,
            playbackState: event.playbackState
          }
        }
        this._playbackState = event.playbackState as PlaybackState
        this.emit('stateChange', this._playbackState)
        if (this._playbackState !== 'playing' || this.isNativeExclusiveMode()) {
          this.stopTimeUpdate()
        }
        this.syncNativeScopePolling()
        break
      case 'timeUpdate':
        if (this.nativeSnapshot) {
          this.nativeSnapshot = {
            ...this.nativeSnapshot,
            currentTime: event.currentTime
          }
        }
        this.emit('timeUpdate', event.currentTime)
        if (this.isProcessedExclusiveMode()) {
          const now = performance.now()
          if (now - this.lastNativeProcessingStatusRefreshAt >= 250) {
            this.lastNativeProcessingStatusRefreshAt = now
            void this.refreshNativeSnapshot()
          }
        }
        break
      case 'durationChange':
        if (this.nativeSnapshot) {
          this.nativeSnapshot = {
            ...this.nativeSnapshot,
            duration: event.duration
          }
        }
        this.emit('durationChange', event.duration)
        break
      case 'gaplessTransition':
        this.nativeCurrentPlaybackSequence = event.playbackSequence
        this.nativeNextPlaybackSequence = null
        this.nativeNextTrackBuffered = false
        this.currentBufferTrackPath = this.nextBufferTrackPath
        this.nextBufferTrackPath = null
        this.nativeRemoteProgress = null
        this.currentNormalizationAnalysis = this.nextNormalizationAnalysis
        this.currentReplayGainDb = this.nextReplayGainDb
        if (this.isProcessedExclusiveMode()) this.applyGainState(this.resolveGainStateForAnalysis(
          this.currentNormalizationAnalysis, this.currentReplayGainDb))
        if (this.nativeSnapshot) {
          this.nativeSnapshot = { ...this.nativeSnapshot, progressiveSessionId: event.progressiveSessionId,
            buffering: false, currentTime: 0 }
        }
        void this.refreshNativeSnapshot()
        this.notifyTrackChange()
        this.emit('gaplessTransition', event.progressiveSessionId ? { trackPath: this.currentBufferTrackPath } : undefined)
        break
      case 'ended':
        this.nativeNextTrackBuffered = false
        this.currentBufferTrackPath = null
        this.nextBufferTrackPath = null
        if (this.nativeSnapshot) {
          this.nativeSnapshot = {
            ...this.nativeSnapshot,
            playbackState: 'stopped',
            currentTime: 0
          }
        }
        this.notifyTrackChange()
        this.syncNativeScopePolling()
        this.emit('ended')
        break
      case 'deviceReopened':
        if (this.nativeSnapshot) {
          this.nativeSnapshot = {
            ...this.nativeSnapshot,
            sampleRate: event.sampleRate,
            sampleFormat: event.sampleFormat,
            deviceId: event.deviceId
          }
        }
        void this.refreshNativeCapabilities()
        void this.refreshNativeSnapshot()
        this.notifyTrackChange()
        break
      case 'sampleRateChanged':
        void this.refreshNativeCapabilities()
        void this.refreshNativeSnapshot()
        this.notifyTrackChange()
        break
      case 'error':
        this.emit('error', new Error(event.message))
        break
      case 'outputStatusChanged':
        void this.refreshNativeSnapshot().then(() => {
          if (event.message) this.nativeModeMessage = event.message
        })
        break
    }
  }

  private pollNativeScopeData = (): void => {
    if (!this.shouldPollNativeScopeData()) {
      this.nativeScopePollFrameId = null
      return
    }

    for (const chunk of window.nativeAudioAPI.flushVisualizerChunks()) {
      this.queueVisualizerSamples(chunk.channels)
    }

    this.nativeScopePollFrameId = window.requestAnimationFrame(this.pollNativeScopeData)
  }

  private startNativeScopePolling(): void {
    if (this.nativeScopePollFrameId !== null) return
    this.nativeScopePollFrameId = window.requestAnimationFrame(this.pollNativeScopeData)
  }

  private stopNativeScopePolling(): void {
    if (this.nativeScopePollFrameId !== null) {
      window.cancelAnimationFrame(this.nativeScopePollFrameId)
      this.nativeScopePollFrameId = null
    }
    this.discardNativeScopeChunks()
  }

  private buildNativeTrackMetadata(track: Track): NativeAudioTrackMetadata {
    return {
      ...(isRetainedRemoteSource(track.sourceType) && this.isProcessedExclusiveMode() && this._normalizationEnabled
        ? { remoteNormalizationTargetLufs: this._targetLufs } : {}),
      path: track.path,
      title: track.title,
      artist: track.artist,
      album: track.album,
      format: track.format,
      sampleRate: track.sampleRate,
      bitDepth: track.bitDepth,
      channels: track.channels,
      codec: track.codec,
      codecProfile: track.codecProfile
    }
  }

  private allocateLocalPcmDecodeRequestId(): number {
    const requestId = this.nextLocalPcmDecodeRequestId
    this.nextLocalPcmDecodeRequestId = requestId >= Number.MAX_SAFE_INTEGER
      ? 1
      : requestId + 1
    return requestId
  }

  private cancelCurrentPcmDecode(): void {
    // This generation is independent from playback/loadGeneration: a native
    // decode can be superseded without touching the live source or Parallax.
    this.currentPcmDecodeGeneration += 1
    const requestId = this.activeCurrentPcmDecodeRequestId
    if (requestId == null) return
    this.activeCurrentPcmDecodeRequestId = null
    this.localPcmStreamClient?.cancel(requestId)
    cancelLocalPcmStreamRequest(requestId)
    const cancel = window.electronAPI?.cancelLocalAudioDecode
    if (!cancel) return
    void cancel(requestId).catch(() => {
      // The generation guard still prevents a late decode from committing.
    })
  }

  private beginCurrentPcmDecodeOperation(): number {
    this.cancelCurrentPcmDecode()
    return this.currentPcmDecodeGeneration
  }

  private assertCurrentPcmDecodeOperation(generation: number): void {
    if (generation !== this.currentPcmDecodeGeneration) {
      throw new SupersededAudioLoadError('Native PCM decode was superseded by a newer request.')
    }
  }

  /** Best-effort priority promotion when Next adopts an active background decode. */
  promoteMatchingPrebufferDecode(trackPath: string): boolean {
    const requestId = this.activePrebufferPcmDecodeRequestId
    if (requestId == null || this.activePrebufferPcmDecodeTrackPath !== trackPath) return false

    const promote = window.electronAPI?.promoteLocalAudioDecode
    if (!promote) return false
    try {
      void promote(requestId).catch(() => {
        // Priority is advisory; the existing decode remains valid if promotion fails.
      })
      return true
    } catch {
      return false
    }
  }

  private cancelPrebufferPcmDecode(): void {
    const requestId = this.activePrebufferPcmDecodeRequestId
    this.activePrebufferPcmDecodeRequestId = null
    this.activePrebufferPcmDecodeTrackPath = null
    if (requestId == null) return
    this.localPcmStreamClient?.cancel(requestId)
    cancelLocalPcmStreamRequest(requestId)
    const cancel = window.electronAPI?.cancelLocalAudioDecode
    if (!cancel) return
    void cancel(requestId).catch(() => {
      // The generation guard still prevents a late prebuffer from committing.
    })
  }

  private beginLoadOperation(preservePrebuffer = false, automaticReplacement = false): number {
    if (!automaticReplacement) this.automaticQuality.cancel()
    // A new load supersedes any pending pause-fade teardown (its stopSource runs in the load flow).
    this.clearPauseFadeTimer()
    this.cancelCurrentPcmDecode()
    this.loadGeneration += 1
    if (!preservePrebuffer) {
      this.cancelPrebufferPcmDecode()
      this.prebufferGeneration += 1
    }
    this.cancelParallaxHostPublishing()
    return this.loadGeneration
  }

  private invalidateLoadOperations(): void {
    this.automaticQuality.cancel()
    this.cancelCurrentPcmDecode()
    this.cancelPrebufferPcmDecode()
    this.loadGeneration += 1
    this.prebufferGeneration += 1
    this.cancelParallaxHostPublishing()
  }

  /**
   * Prevent an obsolete current-track load from installing or starting its
   * result while leaving an independently decoded next-track buffer reusable.
   */
  supersedeCurrentLoadPreservingPrebuffer(): void {
    this.cancelCurrentPcmDecode()
    this.loadGeneration += 1
    if (this._playbackState === 'loading' && this.remoteStreamState) {
      this.remoteStreamState.playRequested = false
      this.resetRemotePlayPromise(new SupersededAudioLoadError())
    }
  }

  cancelParallaxHostPublishing(): void {
    this.parallaxHostPublishGeneration += 1
  }

  // If the final playback zone is disabled during Parallax's pre-roll, collapse only the still-
  // pending scheduled start to an ordinary immediate local start. Once audio has begun we leave it
  // untouched so changing zones never restarts or skips audible host playback.
  releasePendingParallaxHostStartDelay(): boolean {
    const ctx = this.context
    const buffer = this.audioBuffer
    if (
      this.isNativeExclusiveMode()
      || !ctx
      || !buffer
      || !this.sourceNode
      || this._playbackState !== 'playing'
    ) return false

    const offset = Math.max(0, Math.min(buffer.duration, this.pauseTime))
    const scheduledStartTime = this.startTime + offset
    if (!Number.isFinite(scheduledStartTime) || scheduledStartTime <= ctx.currentTime) return false

    this.stopSource()
    this.cancelScheduledNext()
    this.sourceNode = ctx.createBufferSource()
    this.sourceNode.buffer = buffer
    this.connectSourceWithRouting(this.sourceNode, buffer.numberOfChannels)
    this.connectSourceToAnalysisTap(this.sourceNode, buffer.numberOfChannels)
    const releasedSource = this.sourceNode
    releasedSource.onended = () => this.handleStandardSourceEnded(releasedSource)
    const startAt = ctx.currentTime
    this.startTime = startAt - offset
    this.pauseTime = offset
    if (this.fadeGainNode) {
      const fade = this.fadeGainNode.gain
      fade.cancelScheduledValues(startAt)
      fade.setValueAtTime(0, startAt)
      fade.linearRampToValueAtTime(1, startAt + PLAYBACK_FADE_MS / 1000)
    }
    this.sourceNode.start(startAt, offset)
    if (this.nextBuffer) this.scheduleGaplessTransition()
    return true
  }

  // Phase 2A — produce one host-emit-anchor's worth of state, derived from the live
  // `getOutputTimestamp()`. Returns null when there's no active host playback (no audioBuffer,
  // suspended/stopped context, source not started) — the store ignores nulls and waits for the
  // next tick. The anchor lives entirely in the output clock domain: `sourceFrameAtHostOutput` is
  // the frame the host's speaker is emitting at `hostWallTimeMs`, computed as
  // `(ts.contextTime − this.startTime) * buffer.sampleRate`. `this.startTime` is already set in
  // `playCurrentBufferOnParallaxTimeline` to `actualStartAtContextTime − offset` so seeks/non-zero
  // startFrame are handled without reaching back through the timeline.
  getHostEmitAnchor(): {
    sourceFrameAtHostOutput: number
    hostWallTimeMs: number
    hostOutputLatencyMs: number
    hostBaseLatencyMs: number
    observedRatePpm: number | null
  } | null {
    const ctx = this.context
    const buffer = this.audioBuffer
    if (!ctx || !buffer || this.isNativeExclusiveMode()) return null
    if (this._playbackState !== 'playing') return null
    if (!Number.isFinite(this.startTime) || this.startTime <= 0) return null

    const snapshot = this.getContextClockSnapshot(ctx)
    if (!Number.isFinite(snapshot.contextTime) || !Number.isFinite(snapshot.performanceTime)) return null
    // Before the source has started (startTime in the future relative to current OUTPUT time),
    // there is nothing at the speaker yet — drop the anchor and let the next tick try.
    if (snapshot.contextTime <= this.startTime) return null

    const sourceFrameAtHostOutput = (snapshot.contextTime - this.startTime) * buffer.sampleRate
    const hostWallTimeMs = performance.timeOrigin + snapshot.performanceTime
    const outMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { outputLatency?: number }).outputLatency)
    const baseMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { baseLatency?: number }).baseLatency)
    return {
      sourceFrameAtHostOutput,
      hostWallTimeMs,
      hostOutputLatencyMs: outMs ?? 0,
      hostBaseLatencyMs: baseMs ?? 0,
      // Per share doc §3 this is diagnostic only; the sink's fit is authoritative. Leaving null
      // until/unless we have a reason to spend cycles on a host-side estimate.
      observedRatePpm: null
    }
  }

  // The trim tone deliberately does not mutate normal playback state or `audioBuffer`, so it
  // needs its own output-clock anchor. The source buffer loops, but the wire stream uses an
  // ever-increasing virtual frame axis; elapsed output-context time maps directly onto that axis.
  getTestToneEmitAnchor(): {
    sourceFrameAtHostOutput: number
    hostWallTimeMs: number
    hostOutputLatencyMs: number
    hostBaseLatencyMs: number
    observedRatePpm: number | null
  } | null {
    const ctx = this.context
    const buffer = this.testToneBuffer
    const startContextTime = this.testToneStartContextTime
    if (!ctx || !buffer || !this.testToneSourceNode || startContextTime === null || this.isNativeExclusiveMode()) return null

    const snapshot = this.getContextClockSnapshot(ctx)
    if (!Number.isFinite(snapshot.contextTime) || !Number.isFinite(snapshot.performanceTime)) return null
    if (snapshot.contextTime <= startContextTime) return null

    const sourceFrameAtHostOutput = this.testToneStartSourceFrame
      + (snapshot.contextTime - startContextTime) * buffer.sampleRate
    const hostWallTimeMs = performance.timeOrigin + snapshot.performanceTime
    const outMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { outputLatency?: number }).outputLatency)
    const baseMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { baseLatency?: number }).baseLatency)
    return {
      sourceFrameAtHostOutput,
      hostWallTimeMs,
      hostOutputLatencyMs: outMs ?? 0,
      hostBaseLatencyMs: baseMs ?? 0,
      observedRatePpm: null
    }
  }

  private beginPrebufferOperation(): number {
    this.cancelPrebufferPcmDecode()
    this.prebufferGeneration += 1
    return this.prebufferGeneration
  }

  private invalidatePrebufferOperations(): void {
    this.cancelPrebufferPcmDecode()
    this.prebufferGeneration += 1
  }

  private assertCurrentLoadOperation(generation: number): void {
    if (generation !== this.loadGeneration) {
      throw new SupersededAudioLoadError()
    }
  }

  private assertCurrentPrebufferOperation(generation: number): void {
    if (generation !== this.prebufferGeneration) {
      throw new SupersededAudioLoadError('Audio prebuffer was superseded by a newer request.')
    }
  }

  private recordNativeLoadTimings(result: NativeAudioTrackLoadResult): void {
    const timings = result.timings
    this.lastLoadTimings = {
      decodeMs: timings?.decodeMs ?? 0,
      analysisMs: 0,
      nativeBinaryResolutionMs: timings?.binaryResolutionMs ?? 0,
      nativeProbeMs: timings?.probeMs ?? 0,
      nativeDecodeMs: timings?.decodeMs ?? 0,
      nativeLoadMs: timings?.nativeLoadMs ?? 0,
      nativeDeviceStartMs: 0
    }
  }

  /** Abort only obsolete ffprobe/FFmpeg work; native addon/device-start calls keep running. */
  cancelPendingNativeDecode(): void {
    // Invalidate renderer-side work even when cancellation lands before preload has
    // created its ffprobe/FFmpeg controller. An active device-start call is allowed
    // to return; its following generation check suppresses the obsolete result.
    this.cancelCurrentPcmDecode()
    this.loadGeneration += 1
    this.invalidatePrebufferOperations()
    const cancelPendingDecode = window.nativeAudioAPI?.cancelPendingDecode
    if (!cancelPendingDecode) return
    void cancelPendingDecode().catch(() => {
      // A newer load will still be protected by generation checks if preload teardown races.
    })
  }

  private async resolveNativeTrackGainForLoad(
    track: Track,
    options: AudioLoadDataOptions
  ): Promise<{ analysis: LoudnessAnalysis | null; gain: NativeAudioTrackGain }> {
    const replayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
    let analysis: LoudnessAnalysis | null = null
    if (this.shouldAnalyzeLoudnessForLoad(replayGainDb) && options.loudnessAnalysis) {
      try {
        const result = await options.loudnessAnalysis
        if (result && Number.isFinite(result.loudnessLufs)) {
          const sampleRate = Math.max(1, track.sampleRate ?? 48_000)
          analysis = {
            loudnessLufs: result.loudnessLufs,
            peakLinear: result.peakLinear ?? 0,
            sampleRate,
            frameCount: Math.max(0, Math.round((track.duration ?? 0) * sampleRate))
          }
        }
      } catch {
        // A missing loudness result is safe: native processing uses unity track gain.
      }
    }
    const gainState = this.resolveGainStateForAnalysis(analysis, replayGainDb)
    return {
      analysis,
      gain: { mode: gainState.mode, gainDb: gainState.gainDb }
    }
  }

  async loadTrackFromPath(track: Track, options: AudioLoadDataOptions = {}): Promise<NativeAudioTrackLoadResult> {
    const loadOperation = this.beginLoadOperation()
    this.nativeCurrentPlaybackSequence = null
    this.replaceRetainedNativeLoadSuppression()
    this.lastLoadTimings = null
    const nativeInit = this.initNativeAudio()
    const replayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
    const initialGainState = this.resolveGainStateForAnalysis(null, replayGainDb)
    const initialGain: NativeAudioTrackGain = {
      mode: initialGainState.mode,
      gainDb: initialGainState.gainDb
    }
    const resolvedGainPromise = this.resolveNativeTrackGainForLoad(track, options)
    await nativeInit
    this.assertCurrentLoadOperation(loadOperation)
    this.currentReplayGainDb = replayGainDb
    this.currentNormalizationAnalysis = null
    this.applyGainState({
      mode: initialGain.mode,
      gainDb: initialGain.gainDb,
      linearGain: this.toLinearGain(initialGain.gainDb)
    })
    const commitResolvedGain = async (quality?: import('../../types/streamingQuality').RemotePlaybackQuality): Promise<void> => {
      const resolvedGain = quality?.loudness
        ? await this.resolveNativeTrackGainForLoad(track, { ...options, loudnessAnalysis: Promise.resolve(quality.loudness) })
        : await resolvedGainPromise
      this.assertCurrentLoadOperation(loadOperation)
      this.currentNormalizationAnalysis = resolvedGain.analysis
      this.applyGainState({
        mode: resolvedGain.gain.mode,
        gainDb: resolvedGain.gain.gainDb,
        linearGain: this.toLinearGain(resolvedGain.gain.gainDb)
      })
      if (this.isProcessedExclusiveMode()) {
        this.nativeSnapshot = await window.nativeAudioAPI.setNativeTrackGain({ ...resolvedGain.gain,
          ...(isRetainedRemoteSource(track.sourceType) ? { normalizationTargetLufs: this._targetLufs } : {}) })
        this.assertCurrentLoadOperation(loadOperation)
        this.adoptNativeNormalization(this.nativeSnapshot.remoteNormalization)
        this.emit('nativeOutputStatusChange', this.nativeSnapshot.outputStatus)
      }
    }
    this._playbackState = 'loading'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()
    const promotingRemoteNext = isRetainedRemoteSource(track.sourceType)
      && this.nativeNextTrackBuffered && this.nextBufferTrackPath === track.path
    if (!promotingRemoteNext && (this.nativeSnapshot?.playbackState === 'playing' || this.nativeSnapshot?.playbackState === 'paused')) {
      try {
        await window.nativeAudioAPI.stop()
      } catch {
        // Ignore stop failures here; the next load attempt will surface a hard error if the backend is unhealthy.
      }
      this.assertCurrentLoadOperation(loadOperation)
    }
    await this.clearRemoteStreamState(true)
    this.assertCurrentLoadOperation(loadOperation)
    this.audioBuffer = null
    this.currentWaveformRequestId = null
    this.currentBufferTrackPath = null

    const canPromoteNativeNext = this.nativeNextTrackBuffered && this.nextBufferTrackPath === track.path
    if (canPromoteNativeNext) {
      let result: NativeAudioTrackLoadResult | null = null
      try {
        result = await window.nativeAudioAPI.promoteNextTrack(track.path, this.buildNativeTrackMetadata(track))
      } catch (error) {
        if (isSupersededAudioLoadError(error) || loadOperation !== this.loadGeneration) {
          throw new SupersededAudioLoadError()
        }
        this.nativeNextTrackBuffered = false
        this.nativeNextPlaybackSequence = null
        this.nextBufferTrackPath = null
      }
      if (result) {
        this.assertCurrentLoadOperation(loadOperation)
        await commitResolvedGain(result.quality)
        this.recordNativeLoadTimings(result)
        this.nativeCurrentPlaybackSequence = result.playbackSequence
        this.nativeNextPlaybackSequence = null
        this.nativeNextTrackBuffered = false
        this.nextBufferTrackPath = null
        this.currentBufferTrackPath = track.path
        await this.refreshNativeCapabilities()
        this.assertCurrentLoadOperation(loadOperation)
        await this.refreshNativeSnapshot()
        this.assertCurrentLoadOperation(loadOperation)
        this.notifyTrackChange()
        this._playbackState = 'stopped'
        this.emit('stateChange', this._playbackState)
        this.emit('durationChange', result.duration)
        return result
      }
    }

    await this.clearNextBuffer()
    this.assertCurrentLoadOperation(loadOperation)
    this.nativeNextTrackBuffered = false
    let result: NativeAudioTrackLoadResult
    try {
      result = await window.nativeAudioAPI.loadTrack(
        track.path,
        { ...this.buildNativeTrackMetadata(track), streamingQuality: options.streamingQuality },
        initialGain
      )
    } catch (error) {
      if (isSupersededAudioLoadError(error) || loadOperation !== this.loadGeneration) {
        throw new SupersededAudioLoadError()
      }
      throw error
    }
    this.assertCurrentLoadOperation(loadOperation)
    await commitResolvedGain(result.quality)
    this.recordNativeLoadTimings(result)
    this.nativeCurrentPlaybackSequence = result.playbackSequence
    this.nativeNextPlaybackSequence = null
    this.currentBufferTrackPath = track.path
    await this.refreshNativeCapabilities()
    this.assertCurrentLoadOperation(loadOperation)
    await this.refreshNativeSnapshot()
    this.assertCurrentLoadOperation(loadOperation)
    this.notifyTrackChange()
    this._playbackState = 'stopped'
    this.emit('stateChange', this._playbackState)
    this.emit('durationChange', result.duration)
    return result
  }

  async preBufferNextTrackFromPath(track: Track, options: AudioLoadDataOptions = {}): Promise<NativeAudioTrackLoadResult> {
    const prebufferOperation = this.beginPrebufferOperation()
    await this.initNativeAudio()
    this.assertCurrentPrebufferOperation(prebufferOperation)
    const resolvedGain = await this.resolveNativeTrackGainForLoad(track, options)
    this.assertCurrentPrebufferOperation(prebufferOperation)
    let result: NativeAudioTrackLoadResult
    try {
      result = await window.nativeAudioAPI.preloadNextTrack(
        track.path,
        this.buildNativeTrackMetadata(track),
        resolvedGain.gain
      )
    } catch (error) {
      if (isSupersededAudioLoadError(error) || prebufferOperation !== this.prebufferGeneration) {
        throw new SupersededAudioLoadError('Audio prebuffer was superseded by a newer request.')
      }
      throw error
    }
    this.assertCurrentPrebufferOperation(prebufferOperation)
    this.nativeNextTrackBuffered = true
    this.nextNormalizationAnalysis = result.quality?.loudness
      ? { ...result.quality.loudness, peakLinear: result.quality.loudness.peakLinear ?? 0,
          sampleRate: result.sampleRate, frameCount: Math.round(result.duration * result.sampleRate) }
      : resolvedGain.analysis
    this.nextReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
    this.nativeNextPlaybackSequence = result.playbackSequence
    this.nextBufferTrackPath = track.path
    this.lastPrebufferLoadTimings = null
    return result
  }

  private getMaxDestinationChannelCount(): number {
    return Math.max(1, Math.min(32, this.context?.destination.maxChannelCount ?? 2))
  }

  private getDirectSpeakerChannelIds(): SpeakerRoleId[] {
    return resolveDirectSpeakerIds(this.speakerProfile, this.multichannelEnabled)
  }

  private getDecodedAudioBufferBytes(buffer: AudioBuffer | null): number {
    if (!buffer) return 0
    return buffer.length * buffer.numberOfChannels * 4
  }

  /**
   * True when the binaural spatial stage is live in the graph. Requires the
   * worklet to be fully ready — a failed/unsupported renderer leaves the
   * routing exactly as it was (Direct mode).
   */
  private isBinauralActive(): boolean {
    return (
      this.spatialMode === 'binaural' &&
      this.playbackOutputMode === 'standard' &&
      this.spatialWorkletState === 'ready' &&
      this.spatialWorkletNode !== null &&
      this.spatialInputNode !== null &&
      this.virtualSpeakers.length > 0
    )
  }

  /** Output layout of the binaural render bus: one id per virtual speaker. */
  private getVirtualSpeakerChannelIds(): string[] {
    return this.virtualSpeakers.map((sp) => sp.sourceChannel)
  }

  /**
   * The node per-source routing connects into: the spatial render stage when
   * binaural is active, otherwise the normalization gain (legacy behavior).
   */
  private getRoutingSinkNode(): AudioNode | null {
    if (this.isBinauralActive()) return this.spatialInputNode
    return this.normalizationGainNode
  }

  private getRoutingOutputChannelCount(sourceChannels?: number): number {
    void sourceChannels
    if (this.isBinauralActive()) {
      return Math.max(1, Math.min(SPATIAL_MAX_SPEAKERS, this.virtualSpeakers.length || 2))
    }
    return Math.max(1, this.getDirectSpeakerChannelIds().length)
  }

  private applyNodeRoutingMode(
    node: AudioNode | AudioDestinationNode | null,
    channelCount: number,
    mode: ChannelCountMode,
    interpretation: ChannelInterpretation
  ): void {
    if (!node) return

    const channelNode = node as AudioNode & {
      channelCount: number
      channelCountMode: ChannelCountMode
      channelInterpretation: ChannelInterpretation
    }

    try {
      channelNode.channelCountMode = mode
    } catch {
      // Some nodes may not allow this property to be set.
    }

    try {
      channelNode.channelInterpretation = interpretation
    } catch {
      // Some nodes may not allow this property to be set.
    }

    try {
      channelNode.channelCount = channelCount
    } catch {
      // Some nodes may not allow this property to be set.
    }
  }

  private disconnectHardwareOutputRouting(): void {
    try { this.programDuckGainNode?.disconnect() } catch { /* ignore */ }
    for (const node of this.hardwareMapperNodes) {
      try {
        if ('stop' in node && typeof node.stop === 'function') {
          node.stop()
        }
      } catch {
        // A source may already have stopped.
      }
      try { node.disconnect() } catch { /* ignore */ }
    }
    this.hardwareMapperNodes = []
  }

  private rebuildHardwareOutputRouting(): void {
    if (!this.context || !this.programDuckGainNode) return

    this.disconnectHardwareOutputRouting()

    if (this.isBinauralActive()) {
      this.applyNodeRoutingMode(this.context.destination, 2, 'max', 'speakers')
      this.programDuckGainNode.connect(this.context.destination)
      return
    }

    const profile = normalizeDeviceSpeakerProfile(
      this.speakerProfile,
      Math.min(this.deviceMaxOutputChannels, this.getMaxDestinationChannelCount())
    )
    const layout = getSpeakerLayoutDefinition(profile.layoutId)
    const plan = buildSpeakerHardwareRoutingPlan(profile)
    const splitter = this.context.createChannelSplitter(Math.max(1, layout.speakers.length))
    const merger = this.context.createChannelMerger(plan.hardwareBusWidth)
    this.applyNodeRoutingMode(splitter, layout.speakers.length, 'explicit', 'discrete')
    this.applyNodeRoutingMode(merger, plan.hardwareBusWidth, 'explicit', 'discrete')
    this.applyNodeRoutingMode(
      this.context.destination,
      plan.hardwareBusWidth,
      plan.hardwareBusWidth > 2 ? 'explicit' : 'max',
      plan.hardwareBusWidth > 2 ? 'discrete' : 'speakers'
    )

    this.programDuckGainNode.connect(splitter)
    const connectedOutputs = new Set<number>()
    plan.hardwareToLogical.forEach((logicalIndex, hardwareOutput) => {
      if (logicalIndex == null) return
      splitter.connect(merger, logicalIndex, hardwareOutput)
      connectedOutputs.add(hardwareOutput)
    })
    const silenceNodes = this.connectSilentMergerInputs(
      merger,
      plan.hardwareBusWidth,
      connectedOutputs
    )
    merger.connect(this.context.destination)
    this.hardwareMapperNodes = [splitter, ...silenceNodes, merger]
  }

  private applyChannelRoutingPreferences(preferredChannels?: number): void {
    if (!this.context) return

    const routingChannels = this.getRoutingOutputChannelCount(preferredChannels)
    const binauralActive = this.isBinauralActive()
    // When binaural is active the multichannel render bus ends at the spatial
    // node; everything downstream of it (EQ, volume, destination) is plain
    // stereo headphone audio.
    const downstreamChannels = binauralActive ? 2 : routingChannels
    const useDiscreteRouting = downstreamChannels > 2
    const mode: ChannelCountMode = useDiscreteRouting ? 'explicit' : 'max'
    const interpretation: ChannelInterpretation = useDiscreteRouting ? 'discrete' : 'speakers'

    const nodes: Array<AudioNode | null> = [
      this.normalizationGainNode,
      this.preampNode,
      this.eqAnalyserNode,
      this.eqAnalysisDelayNode,
      this.eqDisplayAnalyserNode,
      this.eqAnalysisTapSinkNode,
      this.gainNode,
      this.fadeGainNode,
      this.programDuckGainNode,
    ]

    for (const node of nodes) {
      this.applyNodeRoutingMode(node, downstreamChannels, mode, interpretation)
    }

    if (this.spatialWorkletNode) {
      // Pin the spatial node's input to the render bus width so the worklet
      // never sees a surprise channel-count change mid-process.
      const spatialInputChannels = Math.max(
        1,
        Math.min(SPATIAL_MAX_SPEAKERS, binauralActive ? routingChannels : this.virtualSpeakers.length || 2)
      )
      this.applyNodeRoutingMode(this.spatialWorkletNode, spatialInputChannels, 'explicit', 'discrete')
      this.applyNodeRoutingMode(this.spatialInputNode, spatialInputChannels, 'explicit', 'discrete')
    }

    this.rebuildHardwareOutputRouting()
  }

  private applyAnalysisRoutingPreferences(sourceChannels?: number): void {
    const analysisChannels = Math.max(1, sourceChannels ?? this.audioBuffer?.numberOfChannels ?? 2)
    const useDiscreteRouting = analysisChannels > 2
    const mode: ChannelCountMode = useDiscreteRouting ? 'explicit' : 'max'
    const interpretation: ChannelInterpretation = useDiscreteRouting ? 'discrete' : 'speakers'

    const nodes: Array<AudioNode | null> = [
      this.analysisNormalizationGainNode,
      this.analysisDelayNode,
      this.workletNode,
      this.analysisTapSinkNode,
    ]

    for (const node of nodes) {
      this.applyNodeRoutingMode(node, analysisChannels, mode, interpretation)
    }
  }

  private connectSourceWithRouting(sourceNode: AudioNode, sourceChannels: number): void {
    if (!this.context || !this.normalizationGainNode) return

    this.applyChannelRoutingPreferences(sourceChannels)

    // Binaural rendering consumes its own virtual-speaker bus and keeps its
    // source routing independent of the Direct physical speaker profile.
    const binauralActive = this.isBinauralActive()
    const effectiveMultichannel = this.multichannelEnabled || binauralActive
    const sourceSpeakerRoutingMap = binauralActive || !this.multichannelEnabled
      ? null
      : this.sourceSpeakerRoutingMap
    // The binaural render bus is ordered by the virtual speaker list, which
    // for height layouts (5.1.2) is not the standard layout for its channel
    // count — routing must see the explicit ids.
    const outputChannelIds = binauralActive
      ? this.getVirtualSpeakerChannelIds()
      : this.getDirectSpeakerChannelIds()

    const outputChannels = this.getRoutingOutputChannelCount(sourceChannels)
    const shouldUseStereoAmbientUpmix = canUseStereoAmbientUpmix({
      sourceChannels,
      outputChannels,
      multichannelEnabled: effectiveMultichannel,
      standardMode: this.playbackOutputMode === 'standard',
      stereoUpmixMode: this.stereoUpmixMode,
      outputChannelIds,
    })

    const shouldUseStereoAdaptiveUpmix = canUseStereoAdaptiveUpmix({
      sourceChannels,
      outputChannels,
      multichannelEnabled: effectiveMultichannel,
      standardMode: this.playbackOutputMode === 'standard',
      stereoUpmixMode: this.stereoUpmixMode,
      outputChannelIds,
    })

    if (
      shouldUseStereoAdaptiveUpmix &&
      this.adaptiveWorkletState === 'ready' &&
      this.adaptiveInputNode
    ) {
      sourceNode.connect(this.adaptiveInputNode)
      this.sourceRoutingNodes.set(sourceNode, {
        inputNode: this.adaptiveInputNode,
        nodes: [],
      })
      return
    }

    if (shouldUseStereoAmbientUpmix) {
      this.connectStereoAmbientUpmix(
        sourceNode,
        outputChannels,
        outputChannelIds,
        sourceSpeakerRoutingMap
      )
      return
    }

    const channelMixMatrix = resolveChannelMixMatrix({
      sourceChannels,
      outputChannels,
      multichannelEnabled: effectiveMultichannel,
      sourceSpeakerRoutingMap,
      includeLfeInDownmix: this.includeLfeInDownmix,
      outputChannelIds,
    })
    const hasManualRouting = Boolean(
      effectiveMultichannel && sourceSpeakerRoutingMap && Object.keys(sourceSpeakerRoutingMap).length > 0
    )
    const shouldUseRoutingMatrix = (
      hasManualRouting ||
      sourceChannels !== outputChannels ||
      outputChannels > 2 ||
      !isIdentityChannelMixMatrix(channelMixMatrix, sourceChannels, outputChannels)
    )

    const routingSink = this.getRoutingSinkNode()
    if (!routingSink) return

    const shouldDelayAdaptiveBypass = (
      this.stereoUpmixMode === 'adaptive' &&
      this.playbackOutputMode === 'standard' &&
      sourceChannels !== 2 &&
      this.adaptiveLatencyFrames > 0
    )
    const bypassDelay = shouldDelayAdaptiveBypass
      ? this.context.createDelay(Math.max(0.1, this.adaptiveLatencyFrames / this.context.sampleRate + 0.01))
      : null
    if (bypassDelay) {
      bypassDelay.delayTime.value = this.adaptiveLatencyFrames / this.context.sampleRate
      this.applyNodeRoutingMode(bypassDelay, sourceChannels, sourceChannels > 2 ? 'explicit' : 'max',
        sourceChannels > 2 ? 'discrete' : 'speakers')
      sourceNode.connect(bypassDelay)
    }
    const routedSource: AudioNode = bypassDelay ?? sourceNode

    if (!shouldUseRoutingMatrix) {
      routedSource.connect(routingSink)
      this.sourceRoutingNodes.set(sourceNode, {
        inputNode: bypassDelay,
        nodes: bypassDelay ? [bypassDelay] : [],
      })
      return
    }

    const splitter = this.context.createChannelSplitter(Math.max(1, sourceChannels))
    const merger = this.context.createChannelMerger(Math.max(1, outputChannels))
    this.applyNodeRoutingMode(splitter, sourceChannels, 'explicit', 'discrete')
    this.applyNodeRoutingMode(
      merger,
      outputChannels,
      'explicit',
      'discrete'
    )

    routedSource.connect(splitter)

    const gainNodes = this.connectChannelMixMatrix(splitter, merger, channelMixMatrix)
    const connectedOutputs = new Set<number>()
    for (let outputIndex = 0; outputIndex < channelMixMatrix.length; outputIndex++) {
      if ((channelMixMatrix[outputIndex]?.length ?? 0) > 0) {
        connectedOutputs.add(outputIndex)
      }
    }
    const silenceNodes = this.connectSilentMergerInputs(merger, outputChannels, connectedOutputs)

    merger.connect(routingSink)
    this.sourceRoutingNodes.set(sourceNode, {
      inputNode: bypassDelay ?? splitter,
      nodes: [
        ...(bypassDelay ? [bypassDelay] : []),
        splitter,
        ...gainNodes,
        ...silenceNodes,
        merger,
      ],
    })
  }

  private adaptiveOverrideCodes(outputChannelIds: readonly string[]): number[] {
    return outputChannelIds.map((outputId) => {
      if (!this.multichannelEnabled || this.isBinauralActive()) return -1
      const override = isSpeakerRoleId(outputId) ? this.sourceSpeakerRoutingMap[outputId] : null
      if (!override) return -1
      if (override.kind === 'mute') return -2
      if (override.sourceChannelId === 'FL') return 0
      if (override.sourceChannelId === 'FR') return 1
      return -2
    })
  }

  private disposeAdaptiveUpmixer(): void {
    this.adaptiveRendererGeneration += 1
    try { this.adaptiveInputNode?.disconnect() } catch { /* ignore */ }
    try { this.adaptiveWorkletNode?.disconnect() } catch { /* ignore */ }
    if (this.adaptiveWorkletNode) this.adaptiveWorkletNode.port.onmessage = null
    this.adaptiveInputNode = null
    this.adaptiveWorkletNode = null
    this.adaptiveWorkletState = 'idle'
    this.adaptiveRendererKey = null
    this.adaptiveRoutingSink = null
    this.adaptiveLatencyFrames = 0
    this.syncAnalysisDelayNodes()
  }

  private async ensureAdaptiveUpmixer(): Promise<boolean> {
    if (!this.context || this.stereoUpmixMode !== 'adaptive' || this.playbackOutputMode !== 'standard') {
      this.disposeAdaptiveUpmixer()
      return false
    }

    const outputChannelIds = this.isBinauralActive()
      ? this.getVirtualSpeakerChannelIds()
      : this.getDirectSpeakerChannelIds()
    const outputChannels = outputChannelIds.length
    const eligible = canUseStereoAdaptiveUpmix({
      sourceChannels: 2,
      outputChannels,
      multichannelEnabled: this.multichannelEnabled || this.isBinauralActive(),
      standardMode: true,
      stereoUpmixMode: 'adaptive',
      outputChannelIds,
    })
    const routingSink = this.getRoutingSinkNode()
    if (!eligible || !routingSink) {
      this.disposeAdaptiveUpmixer()
      return false
    }

    const overrides = this.adaptiveOverrideCodes(outputChannelIds)
    const key = `${this.isBinauralActive() ? 'ase' : 'direct'}:${outputChannelIds.join(',')}:${overrides.join(',')}`
    if (
      this.adaptiveWorkletState === 'ready' &&
      this.adaptiveRendererKey === key &&
      this.adaptiveRoutingSink === routingSink &&
      this.adaptiveInputNode &&
      this.adaptiveWorkletNode
    ) return true

    this.disposeAdaptiveUpmixer()
    const generation = this.adaptiveRendererGeneration
    this.adaptiveWorkletState = 'loading'
    try {
      if (!this.adaptiveWorkletModuleLoaded) {
        await this.context.audioWorklet.addModule('./adaptive-upmix-worklet.js')
        this.adaptiveWorkletModuleLoaded = true
      }
    } catch (error) {
      if (generation !== this.adaptiveRendererGeneration) return false
      console.error('Failed to load Adaptive upmix worklet:', error)
      this.disposeAdaptiveUpmixer()
      this.adaptiveWorkletState = 'error'
      return false
    }
    if (generation !== this.adaptiveRendererGeneration) return false

    const inputNode = this.context.createGain()
    inputNode.gain.value = 1
    const workletNode = new AudioWorkletNode(this.context, 'adaptive-upmix-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [outputChannels],
      processorOptions: { roles: outputChannelIds, overrides },
    })
    this.applyNodeRoutingMode(inputNode, 2, 'explicit', 'discrete')
    this.applyNodeRoutingMode(workletNode, 2, 'explicit', 'discrete')
    inputNode.connect(workletNode)
    workletNode.connect(routingSink)
    this.adaptiveInputNode = inputNode
    this.adaptiveWorkletNode = workletNode
    this.adaptiveRendererKey = key
    this.adaptiveRoutingSink = routingSink

    try {
      const wasmBytes = await window.electronAPI.getAdaptiveUpmixerWasmBytes()
      let initializedLatencyFrames = 0
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('Timed out initializing Adaptive upmix.')), 10_000)
        workletNode.port.onmessage = (event: MessageEvent) => {
          const data = event.data ?? {}
          if (data.type === 'ready') {
            window.clearTimeout(timeout)
            initializedLatencyFrames = Math.max(0, Math.trunc(Number(data.latencyFrames) || 0))
            resolve()
          } else if (data.type === 'error') {
            window.clearTimeout(timeout)
            reject(new Error(typeof data.message === 'string' ? data.message : 'Adaptive upmix failed to initialize.'))
          }
        }
        workletNode.port.postMessage({ type: 'init', wasmBytes }, [wasmBytes])
      })
      if (generation !== this.adaptiveRendererGeneration || this.adaptiveWorkletNode !== workletNode) {
        try { inputNode.disconnect() } catch { /* ignore */ }
        try { workletNode.disconnect() } catch { /* ignore */ }
        return false
      }
      this.adaptiveLatencyFrames = initializedLatencyFrames
      this.adaptiveWorkletState = 'ready'
      this.syncAnalysisDelayNodes()
      return true
    } catch (error) {
      if (generation !== this.adaptiveRendererGeneration) return false
      console.error('Failed to initialize Adaptive upmix:', error)
      this.disposeAdaptiveUpmixer()
      this.adaptiveWorkletState = 'error'
      return false
    }
  }

  getAdaptiveUpmixLatencySeconds(): number {
    return this.context && this.adaptiveWorkletState === 'ready' && this.adaptiveLatencyFrames > 0
      ? this.adaptiveLatencyFrames / this.context.sampleRate
      : 0
  }

  private syncAnalysisDelayNodes(): void {
    if (!this.context) return
    const effectiveDelaySeconds = Math.min(
      ANALYSIS_DELAY_MAX_SEC,
      this.analysisDelayMs / 1000 + this.getAdaptiveUpmixLatencySeconds()
    )
    this.analysisDelayNode?.delayTime.setValueAtTime(effectiveDelaySeconds, this.context.currentTime)
    this.eqAnalysisDelayNode?.delayTime.setValueAtTime(effectiveDelaySeconds, this.context.currentTime)
  }

  private handleStandardSourceEnded(source: AudioBufferSourceNode): void {
    const finish = () => {
      if (this._playbackState === 'playing' && this.sourceNode === source) {
        this.performGaplessTransition()
      }
    }
    const latencyMs = this.getAdaptiveUpmixLatencySeconds() * 1000
    if (latencyMs > 0) window.setTimeout(finish, Math.ceil(latencyMs))
    else finish()
  }

  private connectStereoAmbientUpmix(
    sourceNode: AudioNode,
    outputChannels: number,
    outputChannelIds: readonly string[] | null = null,
    sourceSpeakerRoutingMap: SourceSpeakerRoutingMap | null = null
  ): void {
    if (!this.context || !this.normalizationGainNode) return
    const routingSink = this.getRoutingSinkNode()
    if (!routingSink) return

    const plan = applySourceSpeakerOverridesToStereoAmbientUpmixPlan(
      resolveStereoAmbientUpmixPlan(outputChannels, outputChannelIds),
      sourceSpeakerRoutingMap,
      outputChannelIds
    )
    const splitter = this.context.createChannelSplitter(2)
    const merger = this.context.createChannelMerger(Math.max(1, plan.outputChannels))
    const nodes: AudioNode[] = [splitter, merger]

    this.applyNodeRoutingMode(splitter, 2, 'explicit', 'discrete')
    this.applyNodeRoutingMode(merger, plan.outputChannels, 'explicit', 'discrete')

    sourceNode.connect(splitter)

    const connectedOutputs = new Set<number>()
    for (const route of plan.routes) {
      if (route.kind === 'direct') {
        this.connectStereoUpmixDirectRoute(splitter, merger, route, nodes)
      } else {
        this.connectStereoUpmixAmbienceRoute(splitter, merger, route, nodes)
      }
      connectedOutputs.add(route.outputIndex)
    }
    nodes.push(...this.connectSilentMergerInputs(merger, plan.outputChannels, connectedOutputs))

    merger.connect(routingSink)
    this.sourceRoutingNodes.set(sourceNode, {
      inputNode: splitter,
      nodes,
    })
  }

  private connectStereoUpmixDirectRoute(
    splitter: ChannelSplitterNode,
    merger: ChannelMergerNode,
    route: StereoAmbientUpmixRoute,
    nodes: AudioNode[]
  ): void {
    if (!this.context) return

    for (const input of route.inputs) {
      if (Math.abs(input.gain - 1) <= 1e-6) {
        splitter.connect(merger, input.sourceIndex, route.outputIndex)
        continue
      }

      const gainNode = this.context.createGain()
      gainNode.gain.value = input.gain
      this.applyNodeRoutingMode(gainNode, 1, 'explicit', 'discrete')
      splitter.connect(gainNode, input.sourceIndex)
      gainNode.connect(merger, 0, route.outputIndex)
      nodes.push(gainNode)
    }
  }

  private connectStereoUpmixAmbienceRoute(
    splitter: ChannelSplitterNode,
    merger: ChannelMergerNode,
    route: StereoAmbientUpmixRoute,
    nodes: AudioNode[]
  ): void {
    if (!this.context) return

    const sumNode = this.context.createGain()
    const highpass1 = this.context.createBiquadFilter()
    const highpass2 = this.context.createBiquadFilter()
    const lowpass = this.context.createBiquadFilter()
    const delayNode = this.context.createDelay(0.08)
    const routeNodes: AudioNode[] = [sumNode, highpass1, highpass2, lowpass]

    sumNode.gain.value = 1
    const highpassHz = route.highpassHz ?? 120
    highpass1.type = 'highpass'
    highpass1.frequency.value = highpassHz
    highpass1.Q.value = 0.707
    highpass2.type = 'highpass'
    highpass2.frequency.value = highpassHz
    highpass2.Q.value = 0.707
    lowpass.type = 'lowpass'
    lowpass.frequency.value = route.lowpassHz ?? 7000
    lowpass.Q.value = 0.707
    delayNode.delayTime.value = route.delaySeconds

    const allpassNodes: BiquadFilterNode[] = []
    for (const frequency of route.allpassFrequenciesHz) {
      const allpass = this.context.createBiquadFilter()
      allpass.type = 'allpass'
      allpass.frequency.value = frequency
      allpass.Q.value = 0.707
      allpassNodes.push(allpass)
      routeNodes.push(allpass)
    }
    routeNodes.push(delayNode)

    for (const node of routeNodes) {
      this.applyNodeRoutingMode(node, 1, 'explicit', 'discrete')
    }

    for (const input of route.inputs) {
      const gainNode = this.context.createGain()
      gainNode.gain.value = input.gain
      this.applyNodeRoutingMode(gainNode, 1, 'explicit', 'discrete')
      splitter.connect(gainNode, input.sourceIndex)
      gainNode.connect(sumNode)
      nodes.push(gainNode)
    }

    sumNode.connect(highpass1)
    highpass1.connect(highpass2)
    highpass2.connect(lowpass)
    let tail: AudioNode = lowpass
    for (const allpass of allpassNodes) {
      tail.connect(allpass)
      tail = allpass
    }
    tail.connect(delayNode)
    delayNode.connect(merger, 0, route.outputIndex)
    nodes.push(...routeNodes)
  }

  private connectChannelMixMatrix(
    splitter: ChannelSplitterNode,
    merger: ChannelMergerNode,
    matrix: ChannelMixMatrix
  ): GainNode[] {
    const gainNodes: GainNode[] = []

    for (let outputIndex = 0; outputIndex < matrix.length; outputIndex++) {
      for (const input of matrix[outputIndex]) {
        if (!Number.isFinite(input.gain) || input.gain <= 0) continue

        if (Math.abs(input.gain - 1) <= 1e-6) {
          splitter.connect(merger, input.sourceIndex, outputIndex)
          continue
        }

        const gainNode = this.context?.createGain()
        if (!gainNode) continue
        gainNode.gain.value = input.gain
        this.applyNodeRoutingMode(gainNode, 1, 'explicit', 'discrete')
        splitter.connect(gainNode, input.sourceIndex)
        gainNode.connect(merger, 0, outputIndex)
        gainNodes.push(gainNode)
      }
    }

    return gainNodes
  }

  private connectSilentMergerInputs(
    merger: ChannelMergerNode,
    outputChannels: number,
    connectedOutputs: ReadonlySet<number>
  ): AudioNode[] {
    if (!this.context) return []

    const emptyOutputIndexes = Array.from({ length: outputChannels }, (_, index) => index)
      .filter((index) => !connectedOutputs.has(index))
    if (emptyOutputIndexes.length === 0) return []

    const silenceSource = this.context.createConstantSource()
    silenceSource.offset.value = 0
    this.applyNodeRoutingMode(silenceSource, 1, 'explicit', 'discrete')

    for (const outputIndex of emptyOutputIndexes) {
      silenceSource.connect(merger, 0, outputIndex)
    }

    silenceSource.start()
    return [silenceSource]
  }

  private connectSourceToAnalysisTap(sourceNode: AudioNode, sourceChannels: number): void {
    if (!this.analysisNormalizationGainNode || this.shouldBypassStandardAnalysisGraph()) return

    this.applyAnalysisRoutingPreferences(sourceChannels)

    try {
      sourceNode.disconnect(this.analysisNormalizationGainNode)
    } catch {
      // Ignore missing connections while reconfiguring the analysis graph.
    }
    sourceNode.connect(this.analysisNormalizationGainNode)
  }

  private disconnectSourceFromAnalysisTap(sourceNode: AudioNode | null): void {
    if (!sourceNode || !this.analysisNormalizationGainNode) return

    try {
      sourceNode.disconnect(this.analysisNormalizationGainNode)
    } catch {
      // Ignore missing connections while reconfiguring the analysis graph.
    }
  }

  private syncSourceAnalysisTapConnection(sourceNode: AudioNode | null, sourceChannels?: number): void {
    if (!sourceNode) return

    this.disconnectSourceFromAnalysisTap(sourceNode)
    if (this.shouldBypassStandardAnalysisGraph()) return
    if (!sourceChannels || sourceChannels <= 0) return

    this.connectSourceToAnalysisTap(sourceNode, sourceChannels)
  }

  private syncLiveSourceAnalysisTapConnections(): void {
    this.syncSourceAnalysisTapConnection(this.sourceNode, this.audioBuffer?.numberOfChannels)
    this.syncSourceAnalysisTapConnection(this.nextSourceNode, this.nextBuffer?.numberOfChannels)
    this.syncSourceAnalysisTapConnection(this.remoteStreamNode, this.remoteStreamState?.channels)
    this.syncSourceAnalysisTapConnection(this.parallaxSinkNode, this.parallaxSinkState?.channels)
  }

  private getPostEQOutputNode(): AudioNode | null {
    if (this.isNativeExclusiveMode()) {
      return null
    }
    return this.shouldBypassStandardAnalysisGraph()
      ? this.gainNode
      : this.eqAnalyserNode
  }

  private rebuildStandardAnalysisGraphRouting(): void {
    if (this.isNativeExclusiveMode()) return
    if (!this.context || !this.normalizationGainNode || !this.preampNode || !this.gainNode) return

    try { this.normalizationGainNode.disconnect() } catch { /* ignore */ }
    this.normalizationGainNode.connect(this.preampNode)

    this._disconnectEQChain()
    try { this.eqAnalyserNode?.disconnect() } catch { /* ignore */ }
    try { this.eqAnalysisDelayNode?.disconnect() } catch { /* ignore */ }
    try { this.eqDisplayAnalyserNode?.disconnect() } catch { /* ignore */ }
    try { this.eqAnalysisTapSinkNode?.disconnect() } catch { /* ignore */ }
    try { this.analysisNormalizationGainNode?.disconnect() } catch { /* ignore */ }
    try { this.analysisDelayNode?.disconnect() } catch { /* ignore */ }
    try { this.workletNode?.disconnect() } catch { /* ignore */ }
    try { this.analysisTapSinkNode?.disconnect() } catch { /* ignore */ }
    try { this.gainNode.disconnect() } catch { /* ignore */ }
    try { this.fadeGainNode?.disconnect() } catch { /* ignore */ }

    if (this.fadeGainNode && this.programDuckGainNode) {
      this.gainNode.connect(this.fadeGainNode)
      this.fadeGainNode.connect(this.programDuckGainNode)
    } else if (this.programDuckGainNode) {
      this.gainNode.connect(this.programDuckGainNode)
    } else {
      this.gainNode.connect(this.context.destination)
    }
    this.rebuildHardwareOutputRouting()

    if (!this.shouldBypassStandardAnalysisGraph()) {
      if (this.eqAnalyserNode) {
        this.eqAnalyserNode.connect(this.gainNode)
        if (this.eqAnalysisDelayNode && this.eqDisplayAnalyserNode && this.eqAnalysisTapSinkNode) {
          this.eqAnalyserNode.connect(this.eqAnalysisDelayNode)
          this.eqAnalysisDelayNode.connect(this.eqDisplayAnalyserNode)
          this.eqDisplayAnalyserNode.connect(this.eqAnalysisTapSinkNode)
          this.eqAnalysisTapSinkNode.connect(this.context.destination)
        }
      }

      if (this.workletNode && this.analysisNormalizationGainNode && this.analysisDelayNode && this.analysisTapSinkNode) {
        this.analysisNormalizationGainNode.connect(this.analysisDelayNode)
        this.analysisDelayNode.connect(this.workletNode)
        this.workletNode.connect(this.analysisTapSinkNode)
        this.analysisTapSinkNode.connect(this.context.destination)
      }
    } else {
      this.pendingOscilloscopeSamples.clear()
      this.pendingSpectrumSamples.clear()
      this.pendingFullscreenSpectrumSamples.clear()
      this.pendingSpectrumStereoSamples.clear()
      this.pendingSpectrogramSamples.clear()
      this.pendingVectorscopeSamples.clear()
      this.pendingVUMeterSamples.clear()
      this.pendingLUFSMeterSamples.clear()
      this.pendingWaveformSamples.clear()
      this.pendingWaveformStereoSamples.clear()
      this.pendingMiniVisualizerChunks.clear()
      this.clearLatestVisualizerChannels()
    }

    this.updateEQ(this.requestedEQBands, this.requestedEQPreampDb, this.requestedEQEnabled)
    this.syncLiveSourceAnalysisTapConnections()
    this.syncStandardVisualizerStreaming()
  }

  setDisableStandardAnalysisGraphDev(disabled: boolean): void {
    const normalized = Boolean(disabled)
    if (this.disableStandardAnalysisGraphDev === normalized) {
      return
    }

    this.disableStandardAnalysisGraphDev = normalized

    if (this.playbackOutputMode === 'standard' && this.context) {
      this.rebuildStandardAnalysisGraphRouting()
      return
    }

    this.syncStandardVisualizerStreaming()
  }

  private disconnectSourceRouting(sourceNode: AudioNode | null, preserveAdaptiveTail = false): void {
    if (!sourceNode) return

    const routingNodes = this.sourceRoutingNodes.get(sourceNode)
    if (!routingNodes) return

    if (this.normalizationGainNode) {
      try { sourceNode.disconnect(this.normalizationGainNode) } catch { /* ignore */ }
    }

    if (this.spatialInputNode) {
      try { sourceNode.disconnect(this.spatialInputNode) } catch { /* ignore */ }
    }

    if (routingNodes.inputNode) {
      try { sourceNode.disconnect(routingNodes.inputNode) } catch { /* ignore */ }
    }

    const disposeNodes = () => {
      for (const node of routingNodes.nodes) {
        try { node.disconnect() } catch { /* ignore */ }
        if ('stop' in node && typeof node.stop === 'function') {
          try { node.stop() } catch { /* ignore */ }
        }
      }
    }
    this.sourceRoutingNodes.delete(sourceNode)
    if (preserveAdaptiveTail && this.adaptiveLatencyFrames > 0 && routingNodes.nodes.length > 0) {
      window.setTimeout(
        disposeNodes,
        Math.ceil((this.adaptiveLatencyFrames / (this.context?.sampleRate ?? 48000)) * 1000) + 25
      )
    } else {
      disposeNodes()
    }
  }

  private resetRemotePlayPromise(error?: Error): void {
    if (error) {
      this.remotePlayRejecter?.(error)
    } else {
      this.remotePlayResolver?.()
    }
    this.remotePlayPromise = null
    this.remotePlayResolver = null
    this.remotePlayRejecter = null
  }

  private disconnectRemoteStreamNode(): void {
    if (!this.remoteStreamNode) return
    this.remoteStreamNode.port.onmessage = null
    this.disconnectSourceRouting(this.remoteStreamNode)
    try {
      this.remoteStreamNode.disconnect()
    } catch {
      // Ignore disconnect races while replacing the remote stream node.
    }
    this.remoteStreamNode = null
  }

  private disconnectParallaxSinkNode(): void {
    if (!this.parallaxSinkNode) return
    this.parallaxSinkNode.port.onmessage = null
    this.disconnectSourceRouting(this.parallaxSinkNode)
    try {
      this.parallaxSinkNode.disconnect()
    } catch {
      // Ignore disconnect races while replacing the Parallax sink node.
    }
    this.parallaxSinkNode = null
  }

  private rebuildRemoteStreamRoutingIfActive(): boolean {
    if (!this.remoteStreamNode || !this.remoteStreamState || this.isNativeExclusiveMode()) {
      return false
    }

    this.disconnectSourceRouting(this.remoteStreamNode)
    this.connectSourceWithRouting(this.remoteStreamNode, this.remoteStreamState.channels)
    return true
  }

  private rebuildParallaxSinkRoutingIfActive(): boolean {
    if (!this.parallaxSinkNode || !this.parallaxSinkState || this.isNativeExclusiveMode()) {
      return false
    }

    this.disconnectSourceRouting(this.parallaxSinkNode)
    this.connectSourceWithRouting(this.parallaxSinkNode, this.parallaxSinkState.channels)
    return true
  }

  private async clearRemoteStreamState(cancelSession: boolean, preserveNext = false): Promise<void> {
    if (!preserveNext) this.clearNextRemoteStream()
    const pendingCancellation = cancelSession && this.pendingProgressiveLoadGeneration !== null
      ? window.electronAPI?.cancelPendingProgressiveStream?.()
      : undefined
    const remoteState = this.remoteStreamState
    if (remoteState?.waveformUpdateTimer) {
      clearTimeout(remoteState.waveformUpdateTimer)
      remoteState.waveformUpdateTimer = null
    }
    this.remoteStreamState = null
    if (remoteState?.completeBuffer) {
      this.stopSource()
      for (const param of [this.normalizationGainNode?.gain, this.analysisNormalizationGainNode?.gain]) {
        param?.cancelScheduledValues(this.context?.currentTime ?? 0)
      }
    }
    this.currentBufferTrackPath = null
    if (preserveNext) {
      this.remoteStreamNode?.port.postMessage({ type: 'reset-current', nextSessionId: this.nextRemoteStream?.state.sessionId })
    } else {
      this.disconnectRemoteStreamNode()
    }
    this.stopTimeUpdate()
    this.normalizationApproximate = false
    this.resetRemotePlayPromise(cancelSession ? new Error('Remote stream was cancelled.') : undefined)

    // Detach synchronously: a replacement load may install its state while
    // cancellation IPC is in flight, and this cleanup must not clear that state.
    await pendingCancellation
    if (remoteState && !remoteState.completeBuffer && (cancelSession || remoteState.seekableCache)) {
      try {
        await window.electronAPI.cancelProgressiveStream(remoteState.sessionId)
      } catch {
        // Ignore cancellation failures while switching tracks or stopping playback.
      }
    }
  }

  private clearParallaxSinkState(): void {
    // §21. A hard reset of the current sink stream (stop / fresh stream-start) also drops any staged
    // next stream. NOT called by promoteParallaxNextSink (which uses disconnectParallaxSinkNode).
    this.clearParallaxNextSink()
    this.parallaxSinkState = null
    this.disconnectParallaxSinkNode()
    this.stopTimeUpdate()
    this.normalizationApproximate = false
    if (!this.remoteStreamState && !this.audioBuffer) {
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    }
  }

  private createRemoteStreamNode(channelCount: number, discardConsumedChunks: boolean = false, connectRouting = true): AudioWorkletNode {
    if (!this.context) {
      throw new Error('AudioContext not initialized')
    }

    const node = new AudioWorkletNode(this.context, 'remote-stream-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [Math.max(1, channelCount)],
      processorOptions: {
        discardConsumedChunks
      }
    })

    node.port.onmessage = (event: MessageEvent) => {
      if (node !== this.remoteStreamNode) {
        return
      }

      const payload = event.data ?? {}
      if (!payload || typeof payload !== 'object') return

      if (payload.type === 'quality-paused' && this.automaticQualityPause?.sessionId === payload.requestedSessionId) {
        this.automaticQualityPause?.resolve(payload.sessionId === payload.requestedSessionId ? payload.frame : -1)
        return
      }

      if (payload.type === 'next-invalidated') {
        const next = this.nextRemoteStream
        if (next?.state.sessionId === payload.sessionId) {
          this.clearNextBuffer()
          this.emit('remotePrebufferInvalidated')
        }
        return
      }
      if (payload.type === 'gapless-transition') {
        this.promoteRemoteStream(payload.previousSessionId, payload.sessionId)
        return
      }
      if (payload.sessionId != null && payload.sessionId !== this.remoteStreamState?.sessionId) return

      if (payload.type === 'buffering' && (this.remoteStreamState?.seekableCache || this.remoteStreamState?.mixedHandoff)) {
        if (!this.remoteStreamState.playRequested || this.remoteStreamState.paused) return
        this._playbackState = payload.buffering ? 'loading' : 'playing'
        this.emit('stateChange', this._playbackState)
        if (!payload.buffering) this.resetRemotePlayPromise()
      }

      if (payload.type === 'position' && this.remoteStreamState) {
        this.remoteStreamState.currentFrame = Number.isFinite(payload.frame)
          ? Math.max(0, Math.floor(payload.frame))
          : this.remoteStreamState.currentFrame
        this.updateRemoteQuality(this.remoteStreamState)
        this.reportLocalProgressiveStreamPosition(this.remoteStreamState)
        this.feedCompleteStream(this.remoteStreamState)
        this.emit('timeUpdate', this.currentTime)
      }

      if (payload.type === 'ended' && this.remoteStreamState) {
        this.remoteStreamState.currentFrame = Number.isFinite(payload.frame)
          ? Math.max(0, Math.floor(payload.frame))
          : this.remoteStreamState.currentFrame
        this.reportLocalProgressiveStreamPosition(this.remoteStreamState, true)
        this.remoteStreamState.started = false
        this.remoteStreamState.paused = false
        this.remoteStreamState.playRequested = false
        this._playbackState = 'stopped'
        this.emit('stateChange', this._playbackState)
        this.emit('timeUpdate', 0)
        this.notifyTrackChange()
        this.stopTimeUpdate()
        void this.clearRemoteStreamState(false)
        this.emit('ended')
      }
    }

    if (connectRouting) {
      this.connectSourceWithRouting(node, channelCount)
      this.connectSourceToAnalysisTap(node, channelCount)
    }
    return node
  }

  private reportLocalProgressiveStreamPosition(
    remoteState: RemoteStreamRuntimeState,
    force: boolean = false
  ): void {
    if (remoteState.completeBuffer) return
    if (remoteState.sourceType !== 'local' && !remoteState.seekableCache) return

    const reportIntervalFrames = Math.max(1, Math.floor(remoteState.sampleRate * 0.5))
    if (
      !force
      && remoteState.currentFrame - remoteState.lastReportedConsumedFrame < reportIntervalFrames
    ) return

    remoteState.lastReportedConsumedFrame = remoteState.currentFrame
    window.electronAPI.updateProgressiveStreamPosition?.(
      remoteState.sessionId,
      remoteState.currentFrame
    )
  }

  private createParallaxSinkNode(channelCount: number, sourceSampleRate?: number): AudioWorkletNode {
    if (!this.context) {
      throw new Error('AudioContext not initialized')
    }

    const node = new AudioWorkletNode(this.context, 'parallax-sink-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [Math.max(1, channelCount)],
      processorOptions: {
        sourceSampleRate: Number.isFinite(sourceSampleRate) && Number(sourceSampleRate) > 0
          ? Math.round(Number(sourceSampleRate))
          : this.context.sampleRate
      }
    })

    node.port.onmessage = (event: MessageEvent) => {
      if (node !== this.parallaxSinkNode) return
      const payload = event.data ?? {}
      if (!payload || typeof payload !== 'object') return

      if (payload.type === 'position' && this.parallaxSinkState) {
        this.parallaxSinkState.currentFrame = Number.isFinite(payload.frame)
          ? Math.max(0, Math.floor(payload.frame))
          : this.parallaxSinkState.currentFrame
        // Map the worklet's processing-context time at the report instant back to wall time.
        // ctxNow and payload.contextTime are the same audio clock viewed from two threads, so
        // (ctxNow − payload.contextTime) is approximately the IPC delay since the message was
        // posted. Subtracting that from perf.now()-at-receipt yields the wall time at the send
        // instant — i.e. the wall time the worklet's currentFrame was actually at `frame`.
        const ctxNow = this.context?.currentTime ?? 0
        const ctxSent = Number(payload.contextTime)
        const elapsedSec = Number.isFinite(ctxSent) ? Math.max(0, ctxNow - ctxSent) : 0
        this.parallaxSinkState.currentFrameAtWallMs =
          performance.timeOrigin + performance.now() - elapsedSec * 1000
        this.parallaxSinkState.bufferedFrames = Number.isFinite(payload.bufferedFrames)
          ? Math.max(0, Math.floor(payload.bufferedFrames))
          : this.parallaxSinkState.bufferedFrames
        this.parallaxSinkState.bufferedEndFrame = Number.isFinite(payload.bufferedEndFrame)
          ? Math.max(0, Math.floor(payload.bufferedEndFrame))
          : this.parallaxSinkState.bufferedEndFrame
        this.parallaxSinkState.underruns = Number.isFinite(payload.underruns)
          ? Math.max(0, Math.floor(payload.underruns))
          : this.parallaxSinkState.underruns
        this.parallaxSinkState.starvedFrames = Number.isFinite(payload.starvedFrames)
          ? Math.max(0, Math.floor(payload.starvedFrames))
          : this.parallaxSinkState.starvedFrames
        this.parallaxSinkState.rebuffering = Boolean(payload.rebuffering)
        this.parallaxSinkState.playbackRatePpm = clampParallaxPlaybackRatePpm(Number(payload.playbackRatePpm))
        this.sampleParallaxTimestampLatency()
        this.emit('timeUpdate', this.currentTime)
      }

      if (payload.type === 'underrun' && this.parallaxSinkState) {
        this.parallaxSinkState.underruns = Number.isFinite(payload.underruns)
          ? Math.max(0, Math.floor(payload.underruns))
          : this.parallaxSinkState.underruns + 1
        this.emit('parallaxUnderrun', this.parallaxSinkState.underruns)
      }
    }

    this.connectSourceWithRouting(node, channelCount)
    this.connectSourceToAnalysisTap(node, channelCount)
    return node
  }

  private createProgressiveNormalizationAccumulator(sampleRate: number): ProgressiveNormalizationAccumulator {
    return {
      analyzer: new ProgressiveKWeightedLoudnessAnalyzer(sampleRate),
      nextUpdateFrameThreshold: 0,
      approximate: true
    }
  }

  private resolveProgressiveNormalizationGain(accumulator: ProgressiveNormalizationAccumulator): GainState | null {
    const analysis = accumulator.analyzer.getAnalysis()
    if (!analysis) return null
    return this.computeNormalizationForAnalysis(analysis, { log: false })
  }

  private applyRemoteNormalizationIfNeeded(
    remoteState: RemoteStreamRuntimeState,
    options: { force?: boolean; markComplete?: boolean } = {}
  ): void {
    if (this.isNativeExclusiveMode()) return
    if (!this._normalizationEnabled) {
      this.normalizationApproximate = false
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
      return
    }

    if (remoteState.adaptiveNormalization) {
      this.applyAdaptiveRemoteGain(remoteState, options.force === true)
      return
    }

    if (remoteState.sourceType === 'local' || isRetainedRemoteSource(remoteState.sourceType)) {
      // Known remote loudness and the existing local path keep their fixed gain.
      this.normalizationApproximate = false
      this.applyNormalization()
      if (remoteState.completeBuffer) this.ensureCurrentLoudnessAnalysis()
      return
    }

    if (this._replayGainEnabled && this.currentReplayGainDb != null) {
      this.normalizationApproximate = false
      const clampedGainDb = this.clampGainDb(this.currentReplayGainDb)
      this.applyGainState({
        gainDb: clampedGainDb,
        linearGain: this.toLinearGain(clampedGainDb),
        mode: 'replaygain'
      })
      return
    }

    if (!remoteState.normalization) return
    const gainState = this.resolveProgressiveNormalizationGain(remoteState.normalization)
    if (!gainState) return

    const currentGainDb = this._normalizationMode === 'normalization'
      ? this._normalizationGainDb
      : Number.NaN
    const shouldApplyImmediately = !Number.isFinite(currentGainDb)
    const shouldApply = shouldApplyImmediately
      || options.force === true
      || Math.abs(gainState.gainDb - currentGainDb) >= REMOTE_NORMALIZATION_MIN_DELTA_DB

    if (!shouldApply) return

    this.normalizationApproximate = options.markComplete !== true
    if (remoteState.seekableCache && options.force !== true) {
      this._normalizationGainDb = gainState.gainDb
      this._normalizationMode = gainState.mode
      this.remoteStreamNode?.port.postMessage({ type: 'set-gain', sessionId: remoteState.sessionId,
        gain: gainState.linearGain / (remoteState.gainBase ?? 1),
        rampFrames: Math.round(remoteState.sampleRate * REMOTE_NORMALIZATION_SLEW_MS / 1000) })
      return
    }
    if (options.force === true || !this.context) {
      this.applyGainState(gainState)
      return
    }

    const now = this.context.currentTime
    const params = [this.normalizationGainNode?.gain, this.analysisNormalizationGainNode?.gain].filter(Boolean) as AudioParam[]
    this._normalizationGainDb = gainState.gainDb
    this._normalizationMode = gainState.mode
    for (const param of params) {
      param.cancelScheduledValues(now)
      param.setValueAtTime(param.value, now)
      param.linearRampToValueAtTime(gainState.linearGain, now + (REMOTE_NORMALIZATION_SLEW_MS / 1000))
    }
  }

  private adaptiveRemoteGain(state: RemoteStreamRuntimeState, replayGainDb: number | null): GainState {
    const adaptive = state.adaptiveNormalization!
    if (!this._normalizationEnabled || (this._replayGainEnabled && replayGainDb != null) || adaptive.final) {
      return this.resolveGainStateForAnalysis(adaptive.final, replayGainDb)
    }
    return adaptive.estimator.gain(this._targetLufs)
  }

  private applyAdaptiveRemoteGain(state: RemoteStreamRuntimeState, force = false, continuingPlayback = false): void {
    const gain = this.adaptiveRemoteGain(state, this.currentReplayGainDb)
    this.normalizationApproximate = gain.mode === 'normalization' && !state.adaptiveNormalization!.final
    if (force || (!state.started && !continuingPlayback)) {
      this.applyGainState(gain)
      return
    }
    if (gain.mode === this._normalizationMode && Math.abs(gain.gainDb - this._normalizationGainDb) < ADAPTIVE_NORMALIZATION_MIN_DELTA_DB
      && !state.adaptiveNormalization!.final) return
    if (gain.mode === this._normalizationMode && gain.gainDb === this._normalizationGainDb) return
    const seconds = adaptiveNormalizationRampSeconds(this._normalizationGainDb, gain.gainDb)
    this._normalizationGainDb = gain.gainDb
    this._normalizationMode = gain.mode
    this.remoteStreamNode?.port.postMessage({ type: 'set-gain', sessionId: state.sessionId,
      gain: gain.linearGain / (state.gainBase ?? 1), rampFrames: Math.round(state.sampleRate * seconds) })
  }

  /** Only first-play estimates adopt a late result; known loudness stays fixed. */
  acceptRemoteLoudness(key: string, analysis: RemoteAudioLoudness | null): void {
    if (!key || !analysis || !Number.isFinite(analysis.loudnessLufs) || this.isNativeExclusiveMode()) return
    for (const state of [this.remoteStreamState, this.nextRemoteStream?.state]) {
      if (!state?.adaptiveNormalization || state.adaptiveNormalization.final || state.quality?.analysisKey !== key) continue
      const final = { loudnessLufs: analysis.loudnessLufs, peakLinear: analysis.peakLinear ?? 0,
        sampleRate: state.sampleRate, frameCount: Math.max(1, Math.round(state.durationSeconds * state.sampleRate)) }
      state.adaptiveNormalization.final = final
      if (state === this.remoteStreamState) {
        this.currentNormalizationAnalysis = final
        this.applyAdaptiveRemoteGain(state)
      } else if (this.nextRemoteStream?.state === state) {
        this.nextRemoteStream.normalizationAnalysis = final
        this.updatePreparedRemoteGain()
      }
    }
  }

  private refreshAdaptiveRemoteLoudness(state: RemoteStreamRuntimeState): void {
    const key = state.quality?.analysisKey
    if (!key || !state.adaptiveNormalization || state.adaptiveNormalization.final) return
    // Cover an analysis-ready event that arrived before this decoder's startup.
    void window.electronAPI.getRemoteAudioAnalysis?.(key).then((analysis: RemoteAudioAnalysis | null) => {
      if (state === this.remoteStreamState || state === this.nextRemoteStream?.state) this.acceptRemoteLoudness(key, analysis)
    }).catch(() => undefined)
  }

  private emitRemoteWaveformUpdate(remoteState: RemoteStreamRuntimeState): void {
    const durationFrames = Math.max(1, Math.round(remoteState.durationSeconds * remoteState.sampleRate))
    const bufferedAbsoluteFrames = remoteState.startFrame + remoteState.bufferedFrames
    const analyzedAbsoluteFrames = remoteState.startFrame + remoteState.analyzedFrames
    const bufferedRatio = Math.max(0, Math.min(1, bufferedAbsoluteFrames / durationFrames))
    const analyzedRatio = Math.max(0, Math.min(1, analyzedAbsoluteFrames / durationFrames))
    this.emit('remoteWaveformUpdate', {
      waveformData: remoteState.waveform.getPeaks(),
      bufferedRatio,
      analyzedRatio,
      bufferedSeconds: bufferedAbsoluteFrames / remoteState.sampleRate
    })
  }

  private requestRemoteWaveformUpdate(
    remoteState: RemoteStreamRuntimeState,
    options: { force?: boolean } = {}
  ): void {
    if (this.remoteStreamState !== remoteState || remoteState.completeBuffer || isRetainedRemoteSource(remoteState.sourceType)) return

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const force = options.force === true
    const elapsedMs = now - remoteState.lastWaveformUpdateAt

    if (force || remoteState.lastWaveformUpdateAt === 0 || elapsedMs >= REMOTE_WAVEFORM_UPDATE_INTERVAL_MS) {
      if (remoteState.waveformUpdateTimer) {
        clearTimeout(remoteState.waveformUpdateTimer)
        remoteState.waveformUpdateTimer = null
      }
      remoteState.lastWaveformUpdateAt = now
      this.emitRemoteWaveformUpdate(remoteState)
      return
    }

    if (remoteState.waveformUpdateTimer) return
    remoteState.waveformUpdateTimer = setTimeout(() => {
      remoteState.waveformUpdateTimer = null
      if (this.remoteStreamState !== remoteState) return
      remoteState.lastWaveformUpdateAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      this.emitRemoteWaveformUpdate(remoteState)
    }, Math.max(0, REMOTE_WAVEFORM_UPDATE_INTERVAL_MS - elapsedMs))
  }

  private maybeStartRemotePlayback(): void {
    const remoteState = this.remoteStreamState
    if (!remoteState || !this.remoteStreamNode) return
    if (!remoteState.playRequested || remoteState.started) return

    const playableFrames = Math.floor(remoteState.sampleRate * REMOTE_STREAM_PLAYABLE_SECONDS)
    const hasEnoughBuffered = remoteState.bufferedFrames >= playableFrames
      || (remoteState.sourceEnded && remoteState.bufferedFrames > 0)
    if (!hasEnoughBuffered) return

    remoteState.started = true
    remoteState.paused = false
    this.remoteStreamNode.port.postMessage({
      type: 'set-playing',
      playing: true
    })
    this._playbackState = 'playing'
    this.emit('stateChange', this._playbackState)
    this.startTimeUpdate()
    this.resetRemotePlayPromise()
  }

  private deinterleaveRemoteChunk(chunk: RemoteStreamChunk): Float32Array[] {
    return deinterleaveProgressivePcm(
      new Float32Array(chunk.pcmData),
      chunk.channels,
      chunk.frameCount,
    )
  }

  private handleLocalStreamChunk(chunk: RemoteStreamChunk, remoteState: RemoteStreamRuntimeState, prepared = false): void {
    if (!this.remoteStreamNode) return

    const interleaved = new Float32Array(chunk.pcmData)
    const startFrame = remoteState.bufferedFrames
    remoteState.bufferedFrames = Math.max(remoteState.bufferedFrames, chunk.decodedFrames)
    remoteState.analyzedFrames = remoteState.bufferedFrames
    remoteState.waveform.ingestInterleavedChunk(
      interleaved,
      chunk.channels,
      chunk.frameCount,
      remoteState.startFrame + startFrame,
      { maxSamples: LOCAL_PROGRESSIVE_WAVEFORM_SAMPLE_BUDGET }
    )

    this.requestRemoteWaveformUpdate(remoteState)
    if (shouldUsePlanarLocalProgressiveChunk(chunk.frameCount)) {
      const channelData = chunk.channels === 1
        ? [interleaved]
        : deinterleaveProgressivePcm(interleaved, chunk.channels, chunk.frameCount)
      this.remoteStreamNode.port.postMessage(
        {
          type: 'append-chunk',
          sessionId: remoteState.sessionId,
          frameCount: chunk.frameCount,
          channelData
        },
        channelData.map((channel) => channel.buffer)
      )
    } else {
      // Preserve the interleaved worklet path for small startup chunks and
      // compatibility with older producers.
      this.remoteStreamNode.port.postMessage(
        {
          type: 'append-chunk',
          sessionId: remoteState.sessionId,
          frameCount: chunk.frameCount,
          channelCount: chunk.channels,
          interleavedData: interleaved
        },
        [interleaved.buffer]
      )
    }
    if (prepared) this.markPreparedRemoteReady()
    else this.maybeStartRemotePlayback()
  }

  private handleRemoteStreamChunk(chunk: RemoteStreamChunk): void {
    const prepared = this.nextRemoteStream?.state.sessionId === chunk.sessionId ? this.nextRemoteStream : null
    const remoteState = prepared?.state ?? this.remoteStreamState
    if (!remoteState || chunk.sessionId !== remoteState.sessionId || !this.remoteStreamNode) {
      return
    }

    if (remoteState.transport === 'stratum-proof' && chunk.qualityChanges?.length) {
      (remoteState.qualityChanges ??= []).push(...chunk.qualityChanges)
      this.updateRemoteQuality(remoteState)
    }

    if (remoteState.sourceType === 'local') {
      this.handleLocalStreamChunk(chunk, remoteState, !!prepared)
      return
    }

    const previouslyReady = this.hasRemotePrebufferHeadroom()
    const channelData = this.deinterleaveRemoteChunk(chunk)
    const startFrame = remoteState.bufferedFrames
    remoteState.bufferedFrames = Math.max(remoteState.bufferedFrames, chunk.decodedFrames)
    remoteState.analyzedFrames = remoteState.bufferedFrames
    if (!isRetainedRemoteSource(remoteState.sourceType)) remoteState.waveform.ingestChunk(channelData, remoteState.startFrame + startFrame)

    if (remoteState.adaptiveNormalization && !remoteState.adaptiveNormalization.final
      && this._normalizationEnabled && !(this._replayGainEnabled && (prepared ? prepared.replayGainDb : this.currentReplayGainDb) != null)) {
      remoteState.adaptiveNormalization.estimator.ingest(channelData, remoteState.startFrame + startFrame)
      if (prepared) this.updatePreparedRemoteGain()
      else this.applyAdaptiveRemoteGain(remoteState)
    }

    if (remoteState.normalization) {
      remoteState.normalization.analyzer.ingest(channelData)
      const playableThresholdFrames = Math.floor(remoteState.sampleRate * REMOTE_STREAM_PLAYABLE_SECONDS)
      if (prepared) {
        this.updatePreparedRemoteGain()
      } else if (remoteState.normalization.nextUpdateFrameThreshold === 0 && remoteState.analyzedFrames >= playableThresholdFrames) {
        remoteState.normalization.nextUpdateFrameThreshold = Math.floor(remoteState.sampleRate * REMOTE_NORMALIZATION_UPDATE_SECONDS)
        this.applyRemoteNormalizationIfNeeded(remoteState, { force: true })
      } else if (
        remoteState.normalization.nextUpdateFrameThreshold > 0
        && remoteState.analyzedFrames >= remoteState.normalization.nextUpdateFrameThreshold
      ) {
        remoteState.normalization.nextUpdateFrameThreshold += Math.floor(remoteState.sampleRate * REMOTE_NORMALIZATION_UPDATE_SECONDS)
        this.applyRemoteNormalizationIfNeeded(remoteState)
      }
    }

    this.requestRemoteWaveformUpdate(remoteState)
    this.remoteStreamNode.port.postMessage(
      {
        type: 'append-chunk',
        sessionId: remoteState.sessionId,
        frameCount: chunk.frameCount,
        channelData
      },
      channelData.map((channel) => channel.buffer)
    )
    if (prepared) this.markPreparedRemoteReady()
    else this.maybeStartRemotePlayback()
    this.notifyRemotePrebufferHeadroom(remoteState, previouslyReady)
  }

  private handleRemoteStreamEvent(payload: RemoteStreamEvent): void {
    const prepared = this.nextRemoteStream
    if (prepared?.state.sessionId === payload.sessionId) {
      if (payload.type === 'complete') {
        prepared.state.sourceEnded = true
        this.updatePreparedRemoteGain()
        this.markPreparedRemoteReady()
        this.remoteStreamNode?.port.postMessage({ type: 'set-source-ended', sessionId: payload.sessionId, ended: true })
      } else if (payload.type === 'failed' || payload.type === 'cancelled') {
        this.clearNextRemoteStream(new Error(payload.type === 'failed' ? payload.message : 'Prepared stream cancelled.'))
      }
      return
    }
    const remoteState = this.remoteStreamState
    if (!remoteState || payload.sessionId !== remoteState.sessionId) return

    if (payload.type === 'complete') {
      const previouslyReady = this.hasRemotePrebufferHeadroom()
      remoteState.sourceEnded = true
      if (remoteState.normalization) {
        this.applyRemoteNormalizationIfNeeded(remoteState, { force: true, markComplete: true })
      } else if (!remoteState.adaptiveNormalization) {
        this.normalizationApproximate = false
      }
      // Decoder EOF after a seek is not a complete-track loudness result.
      this.refreshAdaptiveRemoteLoudness(remoteState)
      this.requestRemoteWaveformUpdate(remoteState, { force: true })
      this.remoteStreamNode?.port.postMessage({
        type: 'set-source-ended',
        sessionId: remoteState.sessionId,
        ended: true
      })
      this.maybeStartRemotePlayback()
      this.notifyRemotePrebufferHeadroom(remoteState, previouslyReady)
      return
    }

    if (payload.type === 'failed') {
      if (remoteState.seekableCache) {
        // A failed download is not an audio boundary. Keep the track/position
        // instead of letting the drained worklet emit ended and skip the queue.
        const error = new Error(payload.message)
        this.emit('error', error)
        this.resetRemotePlayPromise(error)
        return
      }
      remoteState.sourceEnded = true
      this.remoteStreamNode?.port.postMessage({
        type: 'set-source-ended',
        ended: true
      })
      const error = new Error(payload.message)
      this.emit('error', error)
      this.resetRemotePlayPromise(error)
      return
    }

    if (payload.type === 'cancelled') {
      this.resetRemotePlayPromise(new Error('Remote stream was cancelled.'))
    }
  }

  async loadProgressiveStream(track: Track, options: RemoteStreamLoadOptions = {}): Promise<RemoteStreamInfo> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Native exclusive modes require local, path-based loading.')
    }

    const retained = options.preserveNext ? this.getActiveProgressiveSeek()?.retainedStream : null
    const retainedNode = retained?.state.path === track.path && retained.node === this.remoteStreamNode
      ? retained.node : null
    const loadOperation = this.beginLoadOperation(!!retainedNode, options.automaticReplacement === true)
    // Stop and detach only current PCM before yielding. The existing worklet
    // keeps its successor, including preparation still waiting on decoder IPC.
    if (retainedNode) await this.clearRemoteStreamState(true, true)
    await this.initContext()
    this.assertCurrentLoadOperation(loadOperation)
    if (!this.context || !this.workletLoaded) {
      throw new Error('Audio worklet could not be initialized for remote streaming.')
    }

    this._playbackState = 'loading'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()

    this.stopSource()
    if (!retainedNode) {
      this.clearNextBuffer()
      await this.clearRemoteStreamState(true)
    }
    this.clearParallaxSinkState()
    this.assertCurrentLoadOperation(loadOperation)
    const progressiveSeek = this.getActiveProgressiveSeek()
    if (progressiveSeek && progressiveSeek.targetTime !== options.startTimeSeconds) {
      // Pointer movement during context setup/teardown can supersede this
      // target before startup IPC exists to cancel. Do not open that decoder.
      throw new SupersededAudioLoadError()
    }
    this.audioBuffer = null
    this.currentWaveformRequestId = null
    this.currentNormalizationAnalysis = null
    this.currentBufferTrackPath = null
    this.pauseTime = 0
    this.currentReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
    this.notifyTrackChange()

    const sourceType = track.sourceType ?? 'local'

    let info: RemoteStreamInfo
    try {
      this.pendingProgressiveLoadGeneration = loadOperation
      info = await window.electronAPI.startProgressiveStream(
        track.path,
        this.context.sampleRate,
        track.channels ?? null,
        { startTimeSeconds: options.startTimeSeconds ?? 0, preserveNext: !!retainedNode, streamingQuality: options.streamingQuality }
      )
    } catch (error) {
      if (loadOperation !== this.loadGeneration) {
        throw new SupersededAudioLoadError()
      }
      throw error
    } finally {
      if (this.pendingProgressiveLoadGeneration === loadOperation) this.pendingProgressiveLoadGeneration = null
    }

    if (loadOperation !== this.loadGeneration) {
      try {
        await window.electronAPI.cancelProgressiveStream(info.sessionId)
      } catch {
        // Ignore cleanup failures for superseded stream sessions.
      }
      throw new SupersededAudioLoadError()
    }

    if (retainedNode && retained?.state.channels !== info.channels) {
      this.clearNextBuffer()
      this.disconnectRemoteStreamNode()
      this.emit('remotePrebufferInvalidated')
    }
    this.remoteStreamNode = (retained?.state.channels === info.channels ? retainedNode : null)
      ?? this.createRemoteStreamNode(info.channels, info.sourceType === 'local' || !!(info.seekableCache || info.restartable))
    const resolvedStartTimeSeconds = Number.isFinite(info.startTimeSeconds)
      ? Math.max(0, Number(info.startTimeSeconds))
      : Math.max(0, Number(options.startTimeSeconds ?? 0))
    const durationSeconds = info.durationSeconds && info.durationSeconds > 0
      ? info.durationSeconds
      : Math.max(track.duration, 0)
    const retainedAdaptive = retained?.state.adaptiveNormalization
    const savedLoudness = sourceType === 'local'
      ? options.loudnessAnalysis
      : options.loudnessAnalysis ?? retainedAdaptive?.final ?? info.quality?.loudness
    const fixedLoudnessAnalysis = savedLoudness && Number.isFinite(savedLoudness.loudnessLufs)
      ? {
          loudnessLufs: savedLoudness.loudnessLufs,
          peakLinear: savedLoudness.peakLinear ?? 0,
          sampleRate: info.sampleRate,
          frameCount: Math.max(1, Math.round(Math.max(durationSeconds, 1) * info.sampleRate))
        }
      : null
    this.currentBufferTrackPath = track.path
    this.currentNormalizationAnalysis = fixedLoudnessAnalysis
    this.remoteStreamState = {
      transport: info.transport,
      quality: info.quality,
      sessionId: info.sessionId,
      path: track.path,
      sourceType: info.sourceType,
      track,
      sampleRate: info.sampleRate,
      channels: info.channels,
      durationSeconds,
      startFrame: Math.max(0, Math.floor(resolvedStartTimeSeconds * info.sampleRate)),
      bufferedFrames: 0,
      analyzedFrames: 0,
      currentFrame: 0,
      lastReportedConsumedFrame: 0,
      playRequested: false,
      started: false,
      paused: false,
      sourceEnded: false,
      seekableCache: !!(info.seekableCache || info.restartable),
      mixedHandoff: retained?.state.mixedHandoff,
      gainBase: retained?.state.gainBase,
      waveform: new ProgressiveWaveformAccumulator(
        durationSeconds > 0 ? durationSeconds : Math.max(track.duration, 1),
        info.sampleRate
      ),
      lastWaveformUpdateAt: 0,
      waveformUpdateTimer: null,
      adaptiveNormalization: isRetainedRemoteSource(sourceType)
        ? (retainedAdaptive?.estimator.sampleRate === info.sampleRate ? retainedAdaptive : undefined)
          ?? (!fixedLoudnessAnalysis ? { estimator: new AdaptiveNormalization(info.sampleRate), final: null } : undefined)
        : undefined,
      normalization: sourceType === 'local' || isRetainedRemoteSource(sourceType)
        ? null
        : this._replayGainEnabled && this.currentReplayGainDb != null
        ? null
        : this.createProgressiveNormalizationAccumulator(info.sampleRate)
    }
    this.remoteStreamNode.port.postMessage({ type: 'set-session', sessionId: info.sessionId })

    this.applyChannelRoutingPreferences(info.channels)
    this.applyAnalysisRoutingPreferences(info.channels)
    this.emit('durationChange', this.remoteStreamState.durationSeconds)

    if (this.remoteStreamState.adaptiveNormalization) {
      this.applyAdaptiveRemoteGain(this.remoteStreamState, true)
    } else if (sourceType === 'local' || isRetainedRemoteSource(sourceType)) {
      this.normalizationApproximate = false
      this.applyNormalization()
    } else if (this._normalizationEnabled && this._replayGainEnabled && this.currentReplayGainDb != null) {
      const clampedGainDb = this.clampGainDb(this.currentReplayGainDb)
      this.normalizationApproximate = false
      this.applyGainState({
        gainDb: clampedGainDb,
        linearGain: this.toLinearGain(clampedGainDb),
        mode: 'replaygain'
      })
    } else if (!this._normalizationEnabled) {
      this.normalizationApproximate = false
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    } else {
      this.normalizationApproximate = true
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'normalization'
      })
    }

    if (info.initialChunk) {
      this.handleRemoteStreamChunk(info.initialChunk)
    }
    if (fixedLoudnessAnalysis && this.remoteStreamState.adaptiveNormalization && !this.remoteStreamState.adaptiveNormalization.final) {
      // A seek/quality replacement can acquire a newly completed scan. Seed the
      // new worklet session with the old estimate, then ramp as playback resumes.
      this.remoteStreamState.adaptiveNormalization.final = fixedLoudnessAnalysis
      this.applyAdaptiveRemoteGain(this.remoteStreamState, false, retained?.state.started === true)
    }
    this.reportLocalProgressiveStreamPosition(this.remoteStreamState, true)
    this.refreshAdaptiveRemoteLoudness(this.remoteStreamState)

    this.assertCurrentLoadOperation(loadOperation)
    return info
  }

  observeAutomaticQuality(progress: RemoteAudioLoadProgress): void {
    if (progress.path !== this.currentBufferTrackPath || progress.slot === 'next') return
    this.automaticQualityProgress = progress
    void this.automaticQuality.tick()
  }

  private automaticQualitySnapshot(): AutomaticPlaybackSnapshot | null {
    // Segmented delivery chooses the next interval in main, without preparing
    // or seeking to another conventional stream in the renderer.
    if (this.remoteStreamState?.transport === 'stratum-proof'
      || (this.isNativeExclusiveMode() && this.nativeRemoteProgress?.transport === 'stratum-proof')) return null
    const progress = this.automaticQualityProgress
    const quality = this.getRemotePlaybackQuality()
    const session = this.getRemoteStreamSessionId()
    if (!progress || !quality?.mode || progress.path !== this.currentBufferTrackPath
      || progress.sessionId !== session || this.getActiveProgressiveSeek() || this.nativeSeekPromise
      || (this._playbackState !== 'playing' && !this.remoteStreamState?.playRequested
        && !(this.isNativeExclusiveMode() && this.nativeSnapshot?.playbackState === 'playing' && this.nativeSnapshot.buffering))) return null
    return { path: progress.path, quality, identity: `${progress.path}:${session}:${this.loadGeneration}`,
      position: this.currentTime, bufferedSeconds: progress.bufferedSeconds, loadedBytes: progress.loadedBytes,
      totalBytes: progress.totalBytes, complete: progress.downloadComplete === true || (progress.done && !progress.failed) }
  }

  private async changeAutomaticQuality(state: AutomaticPlaybackSnapshot, request: StreamingQualityRequest): Promise<void> {
    if (this.automaticQualitySnapshot()?.identity !== state.identity) return
    if (this.isNativeExclusiveMode()) {
      const generation = this.loadGeneration
      const snapshot = await window.nativeAudioAPI.changeRemoteQuality(state.path, request)
      this.assertCurrentLoadOperation(generation)
      this.nativeSnapshot = snapshot
      this.adoptNativePlaybackSequence(snapshot)
      this._playbackState = snapshot.playbackState as PlaybackState
      this.emit('stateChange', this._playbackState)
      this.emit('timeUpdate', snapshot.currentTime)
      this.notifyTrackChange()
      return
    }
    const previous = this.remoteStreamState
    if (!previous) return
    const node = this.remoteStreamNode
    if (!node) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let position: number
    try {
      const frame = await new Promise<number>((resolve, reject) => {
        this.automaticQualityPause = { sessionId: previous.sessionId, resolve }
        timer = setTimeout(() => reject(new Error('Audio position acknowledgement timed out.')), 1000)
        node.port.postMessage({ type: 'pause-for-quality', sessionId: previous.sessionId })
      })
      if (!Number.isFinite(frame) || frame < 0 || this.automaticQualitySnapshot()?.identity !== state.identity) {
        throw new SupersededAudioLoadError()
      }
      previous.currentFrame = frame
      position = (previous.startFrame + frame) / previous.sampleRate
    } catch (error) {
      if (this.remoteStreamState === previous && previous.playRequested && !previous.paused) {
        node.port.postMessage({ type: 'set-playing', playing: true })
      }
      throw error
    } finally { clearTimeout(timer); this.automaticQualityPause = null }
    await this.seekProgressiveStream(previous, position, request)
  }

  getRemotePlaybackQuality(): import('../../types/streamingQuality').RemotePlaybackQuality | undefined {
    if (this.isNativeExclusiveMode()) return this.nativeRemoteProgress?.path === this.currentBufferTrackPath
      ? this.nativeRemoteProgress.quality : undefined
    return this.remoteStreamState?.quality
  }

  private updateRemoteQuality(state: RemoteStreamRuntimeState): void {
    const changes = state.qualityChanges
    if (!changes?.length) return
    let changed = false
    while (changes.length && changes[0].frame <= state.currentFrame) {
      state.quality = changes.shift()!.quality
      changed = true
    }
    if (changed && state === this.remoteStreamState) {
      this.emit('remoteQualityChange', { sessionId: state.sessionId, path: state.path, quality: state.quality })
    }
  }

  async loadRemoteStream(track: Track, options: RemoteStreamLoadOptions = {}): Promise<RemoteStreamInfo> {
    return this.loadProgressiveStream(track, options)
  }

  private feedCompleteStream(state: RemoteStreamRuntimeState): void {
    const buffer = state.completeBuffer
    if (!buffer || !this.remoteStreamNode) return
    // Keep the existing immutable local buffer; copy only bounded lookahead to
    // the worklet. This neither re-decodes nor refetches the playing local file.
    const capacity = Math.max(1, Math.min(state.sampleRate * 8, Math.floor(32 * 1024 ** 2 / (state.channels * 4))))
    const end = Math.min(buffer.length - state.startFrame, state.currentFrame + capacity)
    while (state.bufferedFrames < end) {
      const frames = Math.min(32768, end - state.bufferedFrames)
      const offset = state.startFrame + state.bufferedFrames
      const channelData = Array.from({ length: state.channels }, (_, channel) =>
        buffer.getChannelData(channel).slice(offset, offset + frames))
      this.remoteStreamNode.port.postMessage({ type: 'append-chunk', sessionId: state.sessionId,
        frameCount: frames, channelData }, channelData.map(channel => channel.buffer))
      state.bufferedFrames += frames
    }
    if (!state.sourceEnded && state.startFrame + state.bufferedFrames === buffer.length) {
      state.sourceEnded = true
      this.remoteStreamNode.port.postMessage({ type: 'set-source-ended', sessionId: state.sessionId, ended: true })
    }
  }

  private bridgeCompleteLocalStream(track: Track): RemoteStreamRuntimeState {
    const buffer = this.audioBuffer
    const context = this.context
    if (!buffer || !context || !this.workletLoaded || buffer.sampleRate !== context.sampleRate) {
      throw new Error('Local audio cannot join this streamed output route.')
    }
    const playing = this._playbackState === 'playing'
    const source = this.sourceNode
    // Both sources use the same audio clock and decoded samples. A short lead
    // lets the worklet receive its first PCM before the BufferSource stops.
    const switchTime = Math.ceil((context.currentTime + 0.1) * context.sampleRate) / context.sampleRate
    const frame = Math.min(buffer.length, Math.max(0, Math.round(
      (playing ? switchTime - this.startTime : this.pauseTime) * buffer.sampleRate)))
    if (playing && (!source || frame >= buffer.length)) {
      throw new Error('Local playback is too close to its end to prepare this handoff.')
    }
    const node = this.createRemoteStreamNode(buffer.numberOfChannels, true, false)
    const state: RemoteStreamRuntimeState = {
      sessionId: this.nextCompleteStreamId--, path: track.path, sourceType: 'local', track,
      sampleRate: buffer.sampleRate, channels: buffer.numberOfChannels, durationSeconds: buffer.duration,
      startFrame: frame, currentFrame: 0, bufferedFrames: 0, analyzedFrames: buffer.length,
      lastReportedConsumedFrame: 0, playRequested: playing, started: true, paused: !playing,
      sourceEnded: false, seekableCache: false, mixedHandoff: true, completeBuffer: buffer,
      gainBase: this.getCurrentNormalizationLinearGain(),
      startsAtContextTime: playing ? switchTime : undefined,
      waveform: new ProgressiveWaveformAccumulator(buffer.duration, buffer.sampleRate),
      lastWaveformUpdateAt: 0, waveformUpdateTimer: null, normalization: null
    }
    this.remoteStreamNode = node
    this.remoteStreamState = state
    node.port.postMessage({ type: 'set-session', sessionId: state.sessionId })
    this.feedCompleteStream(state)
    if (playing && context.currentTime >= switchTime - 128 / context.sampleRate) {
      // If copying lost the scheduling window, leave the original source alone.
      this.remoteStreamState = null
      this.disconnectRemoteStreamNode()
      throw new Error('The local handoff preparation missed its scheduling window.')
    }
    // Keep stateful routing (ambient/adaptive upmix and delay) continuous. The
    // old source remains connected until its scheduled stop; only ownership of
    // the shared routing nodes changes now, while the new source is silent.
    const routing = source && this.sourceRoutingNodes.get(source)
    const input = routing?.inputNode ?? this.getRoutingSinkNode()
    if (source && routing && input) {
      node.connect(input)
      this.sourceRoutingNodes.set(node, routing)
      this.sourceRoutingNodes.delete(source)
    } else {
      this.connectSourceWithRouting(node, buffer.numberOfChannels)
    }
    this.connectSourceToAnalysisTap(node, buffer.numberOfChannels)
    this.clearPauseFadeTimer()
    this.applyGainState({ gainDb: this._normalizationGainDb, mode: this._normalizationMode,
      linearGain: this.getCurrentNormalizationLinearGain() })
    this.audioBuffer = null
    if (playing && source) {
      source.onended = () => {
        if (this.sourceNode !== source) return
        this.sourceNode = null
        this.disconnectSourceRouting(source, true)
        try { source.disconnect(); source.buffer = null } catch { /* Already detached. */ }
      }
      source.stop(switchTime)
      node.port.postMessage({ type: 'set-playing', playing: true,
        contextFrame: Math.round(switchTime * context.sampleRate) })
    } else {
      this.stopSource()
    }
    return state
  }

  private seekCompleteStream(state: RemoteStreamRuntimeState, seconds: number, playing: boolean): void {
    this.stopSource()
    state.sessionId = this.nextCompleteStreamId--
    state.startFrame = Math.min(state.completeBuffer!.length, Math.max(0, Math.round(seconds * state.sampleRate)))
    state.currentFrame = state.bufferedFrames = 0
    state.sourceEnded = false
    state.startsAtContextTime = undefined
    state.playRequested = playing
    state.paused = !playing
    this.remoteStreamNode?.port.postMessage({ type: 'reset-current', nextSessionId: this.nextRemoteStream?.state.sessionId })
    this.remoteStreamNode?.port.postMessage({ type: 'set-session', sessionId: state.sessionId })
    this.feedCompleteStream(state)
    this.applyNormalization()
    this.remoteStreamNode?.port.postMessage({ type: 'set-playing', playing })
    this.emit('timeUpdate', seconds)
  }

  canPreBufferRemoteTrack(track: Track): boolean {
    if (this.isNativeExclusiveMode()) {
      return !!this.currentBufferTrackPath && !!this.nativeSnapshot
        && (retainedRemoteSourceFromPath(this.currentBufferTrackPath) !== null || isRetainedRemoteSource(track.sourceType))
        && ((track.sourceType ?? 'local') === 'local' || isRetainedRemoteSource(track.sourceType))
        && (track.channels ?? 2) === this.nativeSnapshot.channels
    }
    const current = this.remoteStreamState ?? this.getActiveProgressiveSeek()?.retainedStream?.state
    const channels = Math.max(1, Math.min(8, Math.round(track.channels ?? 2)))
    if (this.playbackOutputMode !== 'standard') return false
    if (current) {
      return (current.sourceType === 'local' || current.seekableCache)
        && (isRetainedRemoteSource(track.sourceType)
          || ((track.sourceType ?? 'local') === 'local' && (current.sourceType !== 'local' || !!current.mixedHandoff)))
        && current.channels === channels
    }
    return isRetainedRemoteSource(track.sourceType) && !!this.audioBuffer
      && this.audioBuffer.numberOfChannels === channels && this.audioBuffer.sampleRate === this.context?.sampleRate
  }

  hasRemotePrebufferHeadroom(): boolean {
    if (this.isNativeExclusiveMode()) {
      if (this.currentBufferTrackPath && retainedRemoteSourceFromPath(this.currentBufferTrackPath) === null) return true
      const progress = this.nativeRemoteProgress
      return !!progress && progress.path === this.currentBufferTrackPath && !progress.failed
        && (progress.bufferedSeconds - this.currentTime >= Math.min(5, this.nativeRemoteBufferCapacitySeconds * 0.75)
          || (this.duration > 0 && progress.bufferedSeconds >= this.duration - 0.01))
    }
    const current = this.remoteStreamState
    if (!current) return !!this.audioBuffer
    return !!current && (!!current.completeBuffer || current.sourceEnded
      || (current.bufferedFrames - current.currentFrame) / current.sampleRate >= 5)
  }

  private notifyRemotePrebufferHeadroom(state: RemoteStreamRuntimeState, previouslyReady: boolean): void {
    if (state !== this.remoteStreamState || !state.seekableCache || previouslyReady) return
    // Retained audio does not emit partial waveforms. Wake preparation when PCM
    // becomes ready, without continually postponing the scheduler's settle timer.
    if (this.hasRemotePrebufferHeadroom()) this.emit('remotePrebufferHeadroom')
  }

  async preBufferNextRemoteTrack(track: Track, replayGainDb: number | null,
    options: { currentTrack?: Track; loudnessAnalysis?: ExternalLoudnessResult | null } = {}): Promise<void> {
    if (!this.canPreBufferRemoteTrack(track) || !this.context) return
    this.clearNextBuffer()
    const generation = this.beginPrebufferOperation()
    let current = this.remoteStreamState
    const completeBuffer = this.audioBuffer
    let node = this.remoteStreamNode
    let info: RemoteStreamInfo
    try {
      this.pendingNextProgressiveGeneration = generation
      info = await window.electronAPI.startProgressiveStream(track.path, this.context.sampleRate, track.channels ?? null,
        { startTimeSeconds: 0, slot: 'next' })
    } catch (error) {
      this.assertCurrentPrebufferOperation(generation)
      throw error
    } finally {
      if (this.pendingNextProgressiveGeneration === generation) this.pendingNextProgressiveGeneration = null
    }
    if (generation !== this.prebufferGeneration || this.remoteStreamNode !== node
      || (!current && this.audioBuffer !== completeBuffer)) {
      await window.electronAPI.cancelProgressiveStream(info.sessionId)
      throw new SupersededAudioLoadError()
    }
    if ((!info.seekableCache && !info.restartable && info.sourceType !== 'local')
      || info.channels !== (current?.channels ?? completeBuffer?.numberOfChannels)
      || info.sampleRate !== (current?.sampleRate ?? completeBuffer?.sampleRate)) {
      await window.electronAPI.cancelProgressiveStream(info.sessionId)
      throw new Error('Prepared stream format does not match the active audio route.')
    }
    if (!current) {
      try {
        if (!options.currentTrack) throw new Error('The current local track is no longer available.')
        current = this.bridgeCompleteLocalStream(options.currentTrack)
        node = this.remoteStreamNode
      } catch (error) {
        await window.electronAPI.cancelProgressiveStream(info.sessionId)
        throw error
      }
    }
    const durationSeconds = info.durationSeconds && info.durationSeconds > 0 ? info.durationSeconds : track.duration
    const state: RemoteStreamRuntimeState = {
      transport: info.transport,
      quality: info.quality,
      sessionId: info.sessionId, path: track.path, sourceType: info.sourceType, track,
      sampleRate: info.sampleRate, channels: info.channels, durationSeconds,
      startFrame: 0, bufferedFrames: 0, analyzedFrames: 0, currentFrame: 0, lastReportedConsumedFrame: 0,
      playRequested: false, started: false, paused: false, sourceEnded: false,
      seekableCache: !!(info.seekableCache || info.restartable), mixedHandoff: true, gainBase: current.gainBase,
      waveform: new ProgressiveWaveformAccumulator(Math.max(durationSeconds, 1), info.sampleRate),
      lastWaveformUpdateAt: 0, waveformUpdateTimer: null,
      normalization: info.sourceType === 'local' || isRetainedRemoteSource(info.sourceType)
        ? null : this.createProgressiveNormalizationAccumulator(info.sampleRate)
    }
    const savedLoudness = info.sourceType === 'local' ? options.loudnessAnalysis : info.quality?.loudness
    const normalizationAnalysis = savedLoudness && Number.isFinite(savedLoudness.loudnessLufs)
      ? { loudnessLufs: savedLoudness.loudnessLufs, peakLinear: savedLoudness.peakLinear ?? 0,
          sampleRate: info.sampleRate, frameCount: Math.max(1, Math.round(durationSeconds * info.sampleRate)) }
      : null
    if (isRetainedRemoteSource(info.sourceType) && !normalizationAnalysis) {
      state.adaptiveNormalization = { estimator: new AdaptiveNormalization(info.sampleRate), final: null }
    }
    const ready = new Promise<void>((resolve, reject) => {
      this.nextRemoteStream = { state, replayGainDb, gain: { gainDb: 0, linearGain: 1, mode: 'off' },
        normalizationAnalysis, ready: false, resolve, reject }
    })
    node!.port.postMessage({ type: 'stage-next', sessionId: info.sessionId })
    this.updatePreparedRemoteGain()
    if (info.initialChunk) this.handleRemoteStreamChunk(info.initialChunk)
    this.reportLocalProgressiveStreamPosition(state, true)
    this.refreshAdaptiveRemoteLoudness(state)
    await ready
    this.assertCurrentPrebufferOperation(generation)
  }

  /** Use normal local decoding/seek/waveform behavior within a mixed handoff. */
  stageNextLocalBuffer(track: Track): boolean {
    const current = this.remoteStreamState
    const buffer = this.nextBuffer
    const node = this.remoteStreamNode
    if (!current || !node || !buffer || this.nextBufferTrackPath !== track.path
      || (track.sourceType ?? 'local') !== 'local' || !this.canPreBufferRemoteTrack(track)
      || buffer.numberOfChannels !== current.channels || buffer.sampleRate !== current.sampleRate) return false
    this.clearNextRemoteStream()
    const state: RemoteStreamRuntimeState = {
      sessionId: this.nextCompleteStreamId--, path: track.path, sourceType: 'local', track,
      sampleRate: buffer.sampleRate, channels: buffer.numberOfChannels, durationSeconds: buffer.duration,
      startFrame: 0, currentFrame: 0, bufferedFrames: 0, analyzedFrames: buffer.length,
      lastReportedConsumedFrame: 0, playRequested: false, started: false, paused: false,
      sourceEnded: false, seekableCache: false, mixedHandoff: true, completeBuffer: buffer,
      gainBase: current.gainBase, waveform: new ProgressiveWaveformAccumulator(buffer.duration, buffer.sampleRate),
      lastWaveformUpdateAt: 0, waveformUpdateTimer: null, normalization: null
    }
    this.nextRemoteStream = { state, replayGainDb: this.nextReplayGainDb,
      gain: this.getPendingNextNormalization(), normalizationAnalysis: this.nextNormalizationAnalysis,
      waveformRequestId: this.nextWaveformRequestId, ready: false, resolve: () => undefined, reject: () => undefined }
    this.nextBuffer = null
    this.nextBufferTrackPath = null
    this.nextWaveformRequestId = null
    this.nextNormalizationAnalysis = null
    this.nextReplayGainDb = null
    this.clearNextNormalizationCache()
    node.port.postMessage({ type: 'stage-next', sessionId: state.sessionId })
    this.updatePreparedRemoteGain()
    this.feedCompleteStream(state)
    this.markPreparedRemoteReady()
    return true
  }

  private markPreparedRemoteReady(): void {
    const next = this.nextRemoteStream
    if (!next || next.ready) return
    const state = next.state
    if (state.bufferedFrames < state.sampleRate * REMOTE_STREAM_PLAYABLE_SECONDS
      && !(state.sourceEnded && state.bufferedFrames > 0)) return
    next.ready = true
    this.remoteStreamNode?.port.postMessage({ type: 'set-next-ready', sessionId: state.sessionId, ready: true })
    next.resolve()
  }

  private updatePreparedRemoteGain(): void {
    const next = this.nextRemoteStream
    if (!next) return
    const progressiveGain = this._normalizationEnabled
      && !(this._replayGainEnabled && next.replayGainDb != null)
      && next.state.normalization
      ? this.resolveProgressiveNormalizationGain(next.state.normalization)
      : null
    next.gain = next.state.adaptiveNormalization ? this.adaptiveRemoteGain(next.state, next.replayGainDb)
      : progressiveGain ?? this.resolveGainStateForAnalysis(next.normalizationAnalysis ?? null, next.replayGainDb)
    this.remoteStreamNode?.port.postMessage({ type: 'set-gain', sessionId: next.state.sessionId,
      gain: next.gain.linearGain / (next.state.gainBase ?? 1) })
  }

  private clearNextRemoteStream(error: Error = new SupersededAudioLoadError()): void {
    if (this.pendingNextProgressiveGeneration !== null) {
      void window.electronAPI.cancelPendingProgressiveStream?.('next').catch(() => undefined)
    }
    const next = this.nextRemoteStream
    this.nextRemoteStream = null
    if (!next) return
    this.remoteStreamNode?.port.postMessage({ type: 'clear-next', sessionId: next.state.sessionId })
    next.reject(error)
    if (!next.state.completeBuffer) void window.electronAPI.cancelProgressiveStream(next.state.sessionId).catch(() => undefined)
  }

  private promoteRemoteStream(previousSessionId: number, sessionId: number): void {
    const previous = this.remoteStreamState
    if (!previous || previous.sessionId !== previousSessionId) return
    const next = this.nextRemoteStream
    if (!next || next.state.sessionId !== sessionId) {
      // A queue edit can arrive just after the audio-thread boundary. Stop that
      // obsolete successor and let the store load its new actual next item.
      this.remoteStreamNode?.port.postMessage({ type: 'set-playing', playing: false })
      const wasPaused = this._playbackState === 'paused'
      this._playbackState = 'stopped'
      void this.clearRemoteStreamState(true)
      this.emit('stateChange', this._playbackState)
      if (!wasPaused) this.emit('ended')
      return
    }
    if (previous.waveformUpdateTimer) clearTimeout(previous.waveformUpdateTimer)
    this.nextRemoteStream = null
    this.remoteStreamState = next.state
    const paused = this._playbackState === 'paused' || !previous.playRequested
    next.state.playRequested = !paused
    next.state.started = true
    next.state.paused = paused
    this.currentBufferTrackPath = next.state.path
    this.currentReplayGainDb = next.replayGainDb
    this.currentNormalizationAnalysis = next.normalizationAnalysis ?? null
    this.currentWaveformRequestId = next.waveformRequestId ?? null
    this.normalizationApproximate = next.gain.mode === 'normalization' && (next.state.adaptiveNormalization
      ? !next.state.adaptiveNormalization.final
      : next.state.sourceType !== 'local' && !isRetainedRemoteSource(next.state.sourceType) && !next.state.sourceEnded)
    if (next.state.normalization) {
      next.state.normalization.nextUpdateFrameThreshold = next.state.analyzedFrames
        + Math.floor(next.state.sampleRate * REMOTE_NORMALIZATION_UPDATE_SECONDS)
    }
    this.applyGainState(next.gain)
    this._playbackState = paused ? 'paused' : 'playing'
    if (!previous.completeBuffer) void window.electronAPI.cancelProgressiveStream(previous.sessionId).catch(() => undefined)
    this.reportLocalProgressiveStreamPosition(next.state, true)
    this.notifyTrackChange()
    this.emit('gaplessTransition', { trackPath: next.state.path })
    if (!next.state.completeBuffer) window.electronAPI.activateProgressiveStream(next.state.sessionId)
    this.emit('durationChange', next.state.durationSeconds)
    if (next.state.completeBuffer) {
      this.emit('bufferReady', next.state.completeBuffer, {
        trackPath: next.state.path, waveformRequestId: this.currentWaveformRequestId
      } satisfies AudioBufferReadyMetadata)
    } else {
      this.requestRemoteWaveformUpdate(next.state, { force: true })
    }
  }

  async loadParallaxSinkStream(stream: ParallaxStreamInfo): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Parallax sink playback is only available in standard mode.')
    }

    const loadOperation = this.beginLoadOperation()
    await this.initContext({ sampleRate: stream.sampleRate, allowSampleRateMismatch: true })
    this.assertCurrentLoadOperation(loadOperation)
    if (!this.context || !this.workletLoaded) {
      throw new Error('Audio worklet could not be initialized for Parallax sink playback.')
    }
    if (this.context.state === 'suspended') {
      await this.context.resume()
      this.assertCurrentLoadOperation(loadOperation)
    }

    this._playbackState = 'loading'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()
    this.stopSource()
    this.clearNextBuffer()
    await this.clearRemoteStreamState(true)
    this.clearParallaxSinkState()
    this.assertCurrentLoadOperation(loadOperation)

    this.audioBuffer = null
    this.currentWaveformRequestId = null
    this.currentNormalizationAnalysis = null
    this.currentBufferTrackPath = `parallax:${stream.streamId}`
    this.pauseTime = 0
    this.currentReplayGainDb = null
    const streamNormalization = resolveParallaxStreamNormalization(stream)
    const streamNormalizationGainDb = streamNormalization.normalizationMode === 'off'
      ? 0
      : this.clampGainDb(streamNormalization.normalizationGainDb)
    this.parallaxSinkNode = this.createParallaxSinkNode(stream.channels, stream.sampleRate)
    this.parallaxSinkState = {
      streamId: stream.streamId,
      sampleRate: stream.sampleRate,
      channels: stream.channels,
      durationSeconds: stream.durationSeconds,
      normalizationGainDb: streamNormalizationGainDb,
      normalizationMode: streamNormalization.normalizationMode,
      currentFrame: 0,
      currentFrameAtWallMs: 0,
      bufferedFrames: 0,
      bufferedEndFrame: 0,
      underruns: 0,
      playbackRatePpm: 0,
      starvedFrames: 0,
      rebuffering: false
    }

    this.applyChannelRoutingPreferences(stream.channels)
    this.applyAnalysisRoutingPreferences(stream.channels)
    this.applyParallaxSinkNormalization()
    this._playbackState = 'paused'
    this.emit('durationChange', stream.durationSeconds)
    this.emit('stateChange', this._playbackState)
    this.notifyTrackChange()
  }

  appendParallaxSinkAudioChunk(chunk: ParallaxAudioChunk): void {
    if (!this.parallaxSinkState || !this.parallaxSinkNode) return
    if (chunk.streamId !== this.parallaxSinkState.streamId) return
    const channelData = this.deinterleaveParallaxChunk(chunk)
    this.parallaxSinkNode.port.postMessage(
      {
        type: 'append-chunk',
        startFrame: chunk.startFrame,
        frameCount: chunk.frameCount,
        channelData
      },
      channelData.map((channel) => channel.buffer)
    )
  }

  clearParallaxSinkAudioChunks(): void {
    if (!this.parallaxSinkState || !this.parallaxSinkNode) return
    this.parallaxSinkState.bufferedFrames = 0
    this.parallaxSinkState.bufferedEndFrame = this.parallaxSinkState.currentFrame
    this.parallaxSinkState.starvedFrames = 0
    this.parallaxSinkState.rebuffering = false
    this.parallaxSinkNode.port.postMessage({ type: 'clear-buffer' })
  }

  applyParallaxTimeline(
    timeline: ParallaxTimelineState,
    options: { startAtContextTime: number; playbackRatePpm?: number }
  ): void {
    if (!this.parallaxSinkState || !this.parallaxSinkNode || !this.context) return
    if (timeline.streamId !== this.parallaxSinkState.streamId) return
    if (timeline.playbackState === 'playing' && this.context.state === 'suspended') {
      void this.context.resume().catch((error) => {
        this.emit('error', error instanceof Error ? error : new Error('Failed to resume Parallax sink AudioContext'))
      })
    }

    const playbackRatePpm = clampParallaxPlaybackRatePpm(options.playbackRatePpm ?? 0)
    const startAtContextTime = Math.max(this.context.currentTime, options.startAtContextTime)
    // pause() fades the shared audible output path to zero. Entering sink mode calls stop(),
    // which clears the old source but intentionally preserves persistent graph state, including
    // that zero gain. The Parallax worklet's separate analysis tap still drives scopes in this
    // state, making the stream look healthy while speakers remain silent. Restore the audible
    // path at the scheduled Parallax onset, matching host-side Parallax playback.
    if (timeline.playbackState === 'playing' && this.fadeGainNode && this.fadeGainNode.gain.value < 0.999) {
      const fade = this.fadeGainNode.gain
      const now = this.context.currentTime
      fade.cancelScheduledValues(now)
      fade.setValueAtTime(fade.value, now)
      fade.setValueAtTime(fade.value, startAtContextTime)
      fade.linearRampToValueAtTime(1, startAtContextTime + PLAYBACK_FADE_MS / 1000)
    }
    this.parallaxSinkState.currentFrame = Math.max(0, Math.floor(timeline.startFrame))
    this.parallaxSinkState.playbackRatePpm = playbackRatePpm
    this.parallaxSinkNode.port.postMessage({
      type: 'set-timeline',
      startFrame: this.parallaxSinkState.currentFrame,
      startAtContextTime,
      playing: timeline.playbackState === 'playing',
      playbackRatePpm
    })

    this._playbackState = timeline.playbackState === 'playing' ? 'playing' : 'paused'
    this.emit('stateChange', this._playbackState)
    if (this._playbackState === 'playing') {
      this.startTimeUpdate()
    } else {
      this.stopTimeUpdate()
    }
  }

  applyParallaxTimelineFromHostClock(
    timeline: ParallaxTimelineState,
    hostMinusSinkOffsetMs: number | null | undefined,
    playbackRatePpm: number = 0
  ): void {
    if (!this.context) return
    // Paused timelines don't carry an emit deadline — `startHostTimeMs` is just "the wall instant
    // the host stopped." There's nothing to align acoustically, so skip auto-comp and the
    // fail-loud guard (which would otherwise warn on every pause) and let the worklet just park
    // the cursor at startFrame and stay paused. Same for any non-playing state.
    if (timeline.playbackState !== 'playing') {
      this.applyParallaxTimeline(timeline, {
        startAtContextTime: this.context.currentTime,
        playbackRatePpm
      })
      return
    }
    // Acoustic-timeline scheduling (see ParallaxTimelineState.startHostTimeMs invariant). We want
    // the sink's *speaker* to emit startFrame at `timeline.startHostTimeMs` (host clock). Mapping:
    //   target sink-wall  = startHostTimeMs − offset
    //   delayMs           = targetSinkWall − sinkNow
    //   mappedStartCtx    = ctx.currentTime + delayMs/1000 − sinkLatency
    // The −sinkLatency makes the worklet *write* startFrame `sinkLatency` seconds earlier in
    // context time, so the DAC emits it at the target wall instant. applyParallaxTimeline clamps
    // `Math.max(ctx.currentTime, …)` for safety; assertParallaxScheduledLead surfaces a loud warn
    // before that clamp if the math went negative (stale anchor, bad offset).
    const offsetMs = Number.isFinite(hostMinusSinkOffsetMs) ? Number(hostMinusSinkOffsetMs) : 0
    const sinkStartWallTimeMs = mapHostTimeToSinkTimeMs(timeline.startHostTimeMs, offsetMs)
    const delaySeconds = (sinkStartWallTimeMs - (performance.timeOrigin + performance.now())) / 1000
    const sinkLatencySec = this.getParallaxEndpointLatencySeconds()
    const mappedStartContextTime = this.context.currentTime + delaySeconds - sinkLatencySec
    const scheduledLeadMs = (mappedStartContextTime - this.context.currentTime) * 1000
    this.assertParallaxScheduledLead('applyParallaxTimelineFromHostClock', scheduledLeadMs, {
      targetAcousticHostTimeMs: timeline.startHostTimeMs,
      localLatencyMs: sinkLatencySec * 1000,
      mappedStartContextTime,
      ctxNow: this.context.currentTime
    })
    this.applyParallaxTimeline(timeline, {
      startAtContextTime: mappedStartContextTime,
      playbackRatePpm
    })
  }

  setParallaxSinkPlaybackRate(playbackRatePpm: number): void {
    if (!this.parallaxSinkNode || !this.parallaxSinkState) return
    const clamped = clampParallaxPlaybackRatePpm(playbackRatePpm)
    this.parallaxSinkState.playbackRatePpm = clamped
    this.parallaxSinkNode.port.postMessage({
      type: 'set-rate',
      playbackRatePpm: clamped
    })
  }

  // Hard re-sync: jump the worklet cursor to a live host frame (the snap in snap-then-slew). Uses
  // the same set-timeline primitive that pause/play relies on, so it re-anchors cleanly. The caller
  // supplies the target frame already mapped to "now + leadSeconds" of host time, where `now +
  // leadSeconds` IS the target acoustic emit instant. Auto-comp subtracts sinkLatency from the
  // scheduled context time so the DAC actually emits the frame at that wall instant; the worklet's
  // set-timeline clamps `startAtSample ≥ currentFrame` if we ended up scheduling into the past.
  resyncParallaxSinkToHostFrame(targetFrame: number, leadSeconds: number): void {
    if (!this.parallaxSinkNode || !this.parallaxSinkState || !this.context) return
    if (this.context.state === 'suspended') {
      void this.context.resume().catch((error) => {
        this.emit('error', error instanceof Error ? error : new Error('Failed to resume Parallax sink AudioContext'))
      })
    }
    const startFrame = Math.max(0, Math.floor(targetFrame))
    const sinkLatencySec = this.getParallaxEndpointLatencySeconds()
    const lead = Math.max(0, leadSeconds)
    const startAtContextTime = this.context.currentTime + lead - sinkLatencySec
    const scheduledLeadMs = (startAtContextTime - this.context.currentTime) * 1000
    this.assertParallaxScheduledLead('resyncParallaxSinkToHostFrame', scheduledLeadMs, {
      localLatencyMs: sinkLatencySec * 1000,
      mappedStartContextTime: startAtContextTime,
      ctxNow: this.context.currentTime
    })
    this.parallaxSinkState.currentFrame = startFrame
    this.parallaxSinkState.playbackRatePpm = 0
    this.parallaxSinkNode.port.postMessage({
      type: 'set-timeline',
      startFrame,
      startAtContextTime,
      playing: true,
      playbackRatePpm: 0
    })
  }

  stopParallaxSinkPlayback(): void {
    if (!this.parallaxSinkState && !this.parallaxSinkNode) return
    this.parallaxSinkNode?.port.postMessage({ type: 'clear' })
    this.clearParallaxSinkState()
    this.currentBufferTrackPath = null
    this.pauseTime = 0
    this._playbackState = 'stopped'
    this.emit('stateChange', this._playbackState)
    this.emit('timeUpdate', 0)
    this.notifyTrackChange()
  }

  // ── §21 Gapless sink handoff (sink side) ────────────────────────────────────
  // A staged second worklet node pre-buffers the upcoming track and is scheduled (via the worklet's
  // set-timeline `startAtContextTime`) to begin emitting exactly at the boundary, while the current
  // node runs out of buffered audio. `promoteParallaxNextSink` then swaps it into the active slot.

  getStagedParallaxSinkStreamId(): string | null {
    return this.parallaxNextSinkState?.streamId ?? null
  }

  // Pre-load the next stream WITHOUT disturbing the currently-playing sink node. Created via the
  // normal factory (auto-connects to routing + analysis tap; its onmessage stays inert until promote).
  loadParallaxNextSinkStream(stream: ParallaxStreamInfo): void {
    if (this.isNativeExclusiveMode()) return
    if (!this.context || !this.workletLoaded) return
    if (!this.parallaxSinkState) return // nothing playing to hand off from
    if (this.parallaxNextSinkState?.streamId === stream.streamId) return // already staged
    this.clearParallaxNextSink()

    const streamNormalization = resolveParallaxStreamNormalization(stream)
    const streamNormalizationGainDb = streamNormalization.normalizationMode === 'off'
      ? 0
      : this.clampGainDb(streamNormalization.normalizationGainDb)
    this.parallaxNextSinkNode = this.createParallaxSinkNode(stream.channels, stream.sampleRate)
    this.parallaxNextSinkState = {
      streamId: stream.streamId,
      sampleRate: stream.sampleRate,
      channels: stream.channels,
      durationSeconds: stream.durationSeconds,
      normalizationGainDb: streamNormalizationGainDb,
      normalizationMode: streamNormalization.normalizationMode,
      currentFrame: Math.max(0, Math.floor(0)),
      currentFrameAtWallMs: 0,
      bufferedFrames: 0,
      bufferedEndFrame: 0,
      underruns: 0,
      playbackRatePpm: 0,
      starvedFrames: 0,
      rebuffering: false
    }
  }

  appendParallaxNextSinkAudioChunk(chunk: ParallaxAudioChunk): void {
    if (!this.parallaxNextSinkState || !this.parallaxNextSinkNode) return
    if (chunk.streamId !== this.parallaxNextSinkState.streamId) return
    const channelData = this.deinterleaveParallaxChunk(chunk)
    this.parallaxNextSinkNode.port.postMessage(
      {
        type: 'append-chunk',
        startFrame: chunk.startFrame,
        frameCount: chunk.frameCount,
        channelData
      },
      channelData.map((channel) => channel.buffer)
    )
  }

  // Schedule the staged node to begin emitting `timeline.startFrame` at the boundary
  // (`timeline.startHostTimeMs`, host clock). Same acoustic mapping as applyParallaxTimelineFromHostClock
  // but targets the staged node and never touches _playbackState (the current stream is still live).
  scheduleParallaxNextSinkStart(
    timeline: ParallaxTimelineState,
    hostMinusSinkOffsetMs: number | null | undefined,
    playbackRatePpm: number = 0
  ): void {
    if (!this.parallaxNextSinkState || !this.parallaxNextSinkNode || !this.context) return
    if (timeline.streamId !== this.parallaxNextSinkState.streamId) return
    if (timeline.playbackState !== 'playing') return
    const offsetMs = Number.isFinite(hostMinusSinkOffsetMs) ? Number(hostMinusSinkOffsetMs) : 0
    const sinkStartWallTimeMs = mapHostTimeToSinkTimeMs(timeline.startHostTimeMs, offsetMs)
    const delaySeconds = (sinkStartWallTimeMs - (performance.timeOrigin + performance.now())) / 1000
    const sinkLatencySec = this.getParallaxEndpointLatencySeconds()
    const mappedStartContextTime = this.context.currentTime + delaySeconds - sinkLatencySec
    const startFrame = Math.max(0, Math.floor(timeline.startFrame))
    const rate = clampParallaxPlaybackRatePpm(playbackRatePpm)
    this.parallaxNextSinkState.currentFrame = startFrame
    this.parallaxNextSinkState.playbackRatePpm = rate
    this.parallaxNextSinkNode.port.postMessage({
      type: 'set-timeline',
      startFrame,
      startAtContextTime: Math.max(this.context.currentTime, mappedStartContextTime),
      playing: true,
      playbackRatePpm: rate
    })
  }

  // Boundary crossed — swap the staged node into the active slot. The acoustic crossover already
  // happened via the scheduled start; this is the bookkeeping swap + master-normalization switch.
  promoteParallaxNextSink(): boolean {
    if (!this.parallaxNextSinkNode || !this.parallaxNextSinkState) return false
    // Tear down the outgoing (now-silent) current node, then promote the staged one.
    this.disconnectParallaxSinkNode()
    this.parallaxSinkNode = this.parallaxNextSinkNode
    this.parallaxSinkState = this.parallaxNextSinkState
    this.parallaxNextSinkNode = null
    this.parallaxNextSinkState = null
    this.currentBufferTrackPath = `parallax:${this.parallaxSinkState.streamId}`
    // Shared master normalization gain now follows the promoted track (per-track gain can't apply to
    // two concurrent streams — see applyParallaxSinkNormalization).
    this.applyParallaxSinkNormalization()
    this._playbackState = 'playing'
    this.emit('durationChange', this.parallaxSinkState.durationSeconds)
    this.emit('stateChange', this._playbackState)
    this.notifyTrackChange()
    this.startTimeUpdate()
    return true
  }

  clearParallaxNextSink(): void {
    if (this.parallaxNextSinkNode) {
      this.parallaxNextSinkNode.port.onmessage = null
      try { this.parallaxNextSinkNode.port.postMessage({ type: 'clear' }) } catch { /* ignore */ }
      this.disconnectSourceRouting(this.parallaxNextSinkNode)
      try { this.parallaxNextSinkNode.disconnect() } catch { /* ignore */ }
      this.parallaxNextSinkNode = null
    }
    this.parallaxNextSinkState = null
  }

  getParallaxSinkSnapshot(): {
    streamId: string | null
    currentFrame: number
    currentFrameAtWallMs: number
    bufferedFrames: number
    bufferedEndFrame: number
    underruns: number
    playbackRatePpm: number
    starvedFrames: number
    rebuffering: boolean
  } {
    return {
      streamId: this.parallaxSinkState?.streamId ?? null,
      currentFrame: this.parallaxSinkState?.currentFrame ?? 0,
      currentFrameAtWallMs: this.parallaxSinkState?.currentFrameAtWallMs ?? 0,
      bufferedFrames: this.parallaxSinkState?.bufferedFrames ?? 0,
      bufferedEndFrame: this.parallaxSinkState?.bufferedEndFrame ?? 0,
      underruns: this.parallaxSinkState?.underruns ?? 0,
      playbackRatePpm: this.parallaxSinkState?.playbackRatePpm ?? 0,
      starvedFrames: this.parallaxSinkState?.starvedFrames ?? 0,
      rebuffering: this.parallaxSinkState?.rebuffering ?? false
    }
  }

  // Phase 0 diagnostics: push one (currentTime - getOutputTimestamp().contextTime) sample. Cheap;
  // safe to call from the high-rate sink position handler and the 1 Hz telemetry/host tick.
  private sampleParallaxTimestampLatency(): void {
    const ctx = this.context
    if (!ctx || ctx.state !== 'running') return
    const snapshot = this.getContextClockSnapshot(ctx)
    const latencyMs = (ctx.currentTime - snapshot.contextTime) * 1000
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return
    const samples = this.parallaxTimestampLatencySamples
    samples.push(latencyMs)
    if (samples.length > this.parallaxTimestampLatencyWindow) {
      samples.splice(0, samples.length - this.parallaxTimestampLatencyWindow)
    }
  }

  private medianParallaxTimestampLatencyMs(): number | null {
    const samples = this.parallaxTimestampLatencySamples
    if (samples.length === 0) return null
    const sorted = [...samples].sort((left, right) => left - right)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  }

  // Phase 0 diagnostics: the three output-latency signals for this device's AudioContext.
  getOutputLatencyMetrics(): ParallaxOutputLatencyMetrics {
    this.sampleParallaxTimestampLatency()
    const ctx = this.context
    return {
      outputLatencyMs: ctx
        ? this.normalizeReportedLatencyMs((ctx as AudioContext & { outputLatency?: number }).outputLatency)
        : null,
      baseLatencyMs: ctx
        ? this.normalizeReportedLatencyMs((ctx as AudioContext & { baseLatency?: number }).baseLatency)
        : null,
      timestampLatencyMs: this.medianParallaxTimestampLatencyMs()
    }
  }

  async playCurrentBufferOnParallaxTimeline(timeline: ParallaxTimelineState): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Parallax host playback is only available in standard mode.')
    }
    const playLoadGeneration = this.loadGeneration
    await this.initContext()
    this.assertCurrentLoadOperation(playLoadGeneration)
    if (!this.audioBuffer || !this.context) return
    if (this.context.state === 'suspended') {
      await this.context.resume()
      this.assertCurrentLoadOperation(playLoadGeneration)
    }

    this.assertCurrentLoadOperation(playLoadGeneration)
    this.stopSource()
    this.clearPauseFadeTimer()
    this.cancelScheduledNext()
    this.clearParallaxSinkState()

    // Acoustic-timeline scheduling on the host endpoint. The host is the timeline owner and its
    // wall clock IS the host clock, so target sink-wall = target host-wall = startHostTimeMs.
    // Subtract our own output latency so the host's *speaker* — not the DAC write — emits at the
    // target wall instant. Symmetric with the sink (each endpoint compensates its own latency); the
    // per-device latency difference cancels and both speakers emit startFrame at the same wall
    // instant. We clamp Math.max(ctx.currentTime, …) here because sourceNode.start with a past
    // time can throw; assertParallaxScheduledLead surfaces the negative-lead case before the clamp.
    const offset = Math.max(0, Math.min(this.audioBuffer.duration, timeline.startFrame / this.audioBuffer.sampleRate))
    const startDelaySeconds = (timeline.startHostTimeMs - (performance.timeOrigin + performance.now())) / 1000
    const hostLatencySec = this.getParallaxEndpointLatencySeconds()
    const mappedStartContextTime = this.context.currentTime + startDelaySeconds - hostLatencySec
    const scheduledLeadMs = (mappedStartContextTime - this.context.currentTime) * 1000
    this.assertParallaxScheduledLead('playCurrentBufferOnParallaxTimeline', scheduledLeadMs, {
      targetAcousticHostTimeMs: timeline.startHostTimeMs,
      localLatencyMs: hostLatencySec * 1000,
      mappedStartContextTime,
      ctxNow: this.context.currentTime
    })
    const startAtContextTime = Math.max(this.context.currentTime, mappedStartContextTime)

    this.sourceNode = this.context.createBufferSource()
    this.sourceNode.buffer = this.audioBuffer
    this.connectSourceWithRouting(this.sourceNode, this.audioBuffer.numberOfChannels)
    this.connectSourceToAnalysisTap(this.sourceNode, this.audioBuffer.numberOfChannels)
    const parallaxSource = this.sourceNode
    parallaxSource.onended = () => this.handleStandardSourceEnded(parallaxSource)
    this.startTime = startAtContextTime - offset
    this.pauseTime = offset
    // A pause fade leaves fadeGainNode at 0 and only play() restores it, which this parallax
    // path bypasses — fade back in, anchored at the scheduled start so the ramp tracks the
    // source onset. When the gain is already at unity (seek while playing), leave the schedule
    // untouched so the skip-declick dip from stopSource() above is not cancelled mid-dip.
    if (this.fadeGainNode && this.fadeGainNode.gain.value < 0.999) {
      const fade = this.fadeGainNode.gain
      fade.cancelScheduledValues(this.context.currentTime)
      fade.setValueAtTime(0, startAtContextTime)
      fade.linearRampToValueAtTime(1, startAtContextTime + PLAYBACK_FADE_MS / 1000)
    }
    this.sourceNode.start(startAtContextTime, offset)
    this._playbackState = 'playing'
    this.emit('stateChange', this._playbackState)
    this.startTimeUpdate()
  }

  async publishCurrentBufferToParallax(streamId: string, timeline?: ParallaxTimelineState): Promise<void> {
    const buffer = this.audioBuffer
    if (!buffer) {
      throw new Error('No decoded local track is available for Parallax streaming.')
    }
    const channels = Math.max(1, Math.min(8, buffer.numberOfChannels))
    const totalFrames = buffer.length
    const publishGeneration = ++this.parallaxHostPublishGeneration
    const initialFrame = timeline
      ? Math.floor(Math.max(0, timeline.startFrame) / PARALLAX_AUDIO_CHUNK_FRAMES) * PARALLAX_AUDIO_CHUNK_FRAMES
      : 0

    for (let startFrame = initialFrame; startFrame < totalFrames; startFrame += PARALLAX_AUDIO_CHUNK_FRAMES) {
      if (publishGeneration !== this.parallaxHostPublishGeneration) return
      if (timeline) {
        const chunkHostTimeMs = timeline.startHostTimeMs + (((startFrame - timeline.startFrame) / buffer.sampleRate) * 1000)
        let delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
        while (delayMs > 0) {
          await this.sleep(Math.min(PARALLAX_HOST_STREAM_SLEEP_SLICE_MS, delayMs))
          if (publishGeneration !== this.parallaxHostPublishGeneration) return
          delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
        }
      }

      const frameCount = Math.min(PARALLAX_AUDIO_CHUNK_FRAMES, totalFrames - startFrame)
      const interleaved = new Float32Array(frameCount * channels)
      for (let channelIndex = 0; channelIndex < channels; channelIndex++) {
        const source = buffer.getChannelData(channelIndex)
        for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
          interleaved[(frameIndex * channels) + channelIndex] = source[startFrame + frameIndex] ?? 0
        }
      }
      await window.electronAPI.parallax.publishHostAudioChunk({
        streamId,
        sampleRate: buffer.sampleRate,
        channels,
        startFrame,
        frameCount,
        hostTimeMs: timeline
          ? timeline.startHostTimeMs + (((startFrame - timeline.startFrame) / buffer.sampleRate) * 1000)
          : performance.timeOrigin + performance.now(),
        pcmData: interleaved.buffer
      })
    }
  }

  // §21 Gapless sink handoff (host). Stream the pre-buffered NEXT track to sinks ahead of the
  // boundary under its own streamId, paced to a FUTURE-anchored timeline (startHostTimeMs = the
  // boundary). Captures the `nextBuffer` reference so it keeps streaming seamlessly after the gapless
  // swap turns that same buffer into the current `audioBuffer` (main re-routes the streamId from
  // pending → active on promote). Cancellation is per-loop-token so a fresh pre-announce supersedes
  // only the un-promoted loop, never one that already crossed the boundary.
  async publishNextBufferToParallax(streamId: string, timeline: ParallaxTimelineState): Promise<void> {
    const buffer = this.nextBuffer
    if (!buffer) return
    const channels = Math.max(1, Math.min(8, buffer.numberOfChannels))
    const totalFrames = buffer.length
    // Supersede any prior un-promoted pending-next loop (the next track changed).
    if (this.parallaxPendingNextPublishToken) {
      this.parallaxNextPublishTokens.delete(this.parallaxPendingNextPublishToken)
    }
    const token = Symbol('parallax-next-publish')
    this.parallaxPendingNextPublishToken = token
    this.parallaxNextPublishTokens.add(token)
    const initialFrame =
      Math.floor(Math.max(0, timeline.startFrame) / PARALLAX_AUDIO_CHUNK_FRAMES) * PARALLAX_AUDIO_CHUNK_FRAMES
    try {
      for (let startFrame = initialFrame; startFrame < totalFrames; startFrame += PARALLAX_AUDIO_CHUNK_FRAMES) {
        if (!this.parallaxNextPublishTokens.has(token)) return
        const chunkHostTimeMs =
          timeline.startHostTimeMs + (((startFrame - timeline.startFrame) / buffer.sampleRate) * 1000)
        let delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
        while (delayMs > 0) {
          await this.sleep(Math.min(PARALLAX_HOST_STREAM_SLEEP_SLICE_MS, delayMs))
          if (!this.parallaxNextPublishTokens.has(token)) return
          delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
        }

        const frameCount = Math.min(PARALLAX_AUDIO_CHUNK_FRAMES, totalFrames - startFrame)
        const interleaved = new Float32Array(frameCount * channels)
        for (let channelIndex = 0; channelIndex < channels; channelIndex++) {
          const source = buffer.getChannelData(channelIndex)
          for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
            interleaved[(frameIndex * channels) + channelIndex] = source[startFrame + frameIndex] ?? 0
          }
        }
        await window.electronAPI.parallax.publishHostAudioChunk({
          streamId,
          sampleRate: buffer.sampleRate,
          channels,
          startFrame,
          frameCount,
          hostTimeMs: chunkHostTimeMs,
          pcmData: interleaved.buffer
        })
      }
    } finally {
      this.parallaxNextPublishTokens.delete(token)
      if (this.parallaxPendingNextPublishToken === token) this.parallaxPendingNextPublishToken = null
    }
  }

  // §21. Withdraw the un-promoted pending-next publish loop (skip/seek/queue edit before boundary).
  cancelParallaxHostNextPublishing(): void {
    if (this.parallaxPendingNextPublishToken) {
      this.parallaxNextPublishTokens.delete(this.parallaxPendingNextPublishToken)
      this.parallaxPendingNextPublishToken = null
    }
  }

  // §21. Boundary crossed — detach the pending-next loop so it continues streaming the (now current)
  // track and a subsequent pre-announce can't cancel it. The loop ends naturally at end-of-buffer.
  promoteParallaxHostNextPublish(): void {
    this.parallaxPendingNextPublishToken = null
  }

  // ── Parallax trim test tone (synced metronome) ──────────────────────────────
  // A pleasant accented metronome (HIGH-low-low-low) generated as one looping bar. It is streamed
  // through the normal host-stream path so every sink plays + trims it in sync, letting the user
  // tune a speaker by ear. Generated buffer is one bar; the publish loop reads it modulo its length
  // so the stream loops seamlessly while the timeline stays linear.

  /** Build the metronome buffer at the context sample rate and stash it. Returns stream specs. */
  async prepareParallaxTestTone(): Promise<{ sampleRate: number; channels: number; totalFrames: number; durationSeconds: number }> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Parallax test tone is only available in standard mode.')
    }
    await this.initContext()
    if (!this.context) throw new Error('Audio context unavailable for Parallax test tone.')
    const sampleRate = this.context.sampleRate
    const beatsPerBar = 4
    const beatSeconds = 0.6 // ~100 BPM
    const barFrames = Math.round(beatsPerBar * beatSeconds * sampleRate)
    const buffer = this.context.createBuffer(1, barFrames, sampleRate)
    const data = buffer.getChannelData(0)
    const accentHz = 1318.51 // E6 downbeat
    const beatHz = 880 // A5 off-beats
    const toneSeconds = 0.09
    const toneFrames = Math.round(toneSeconds * sampleRate)
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const isAccent = beat === 0
      const freq = isAccent ? accentHz : beatHz
      const peak = isAccent ? 0.5 : 0.34
      const beatStart = Math.round(beat * beatSeconds * sampleRate)
      for (let i = 0; i < toneFrames; i++) {
        const t = i / sampleRate
        // Soft attack + exponential decay so it sounds like a pleasant tick, not a hard click.
        const attack = Math.min(1, (i / sampleRate) / 0.004)
        const env = attack * Math.exp(-t * 38)
        data[beatStart + i] = Math.sin(2 * Math.PI * freq * t) * env * peak
      }
    }
    this.testToneBuffer = buffer
    // Report a long virtual duration: the publish loop streams indefinitely (ever-increasing
    // startFrame) by reading the bar buffer modulo its length, so sinks must not bound-reject.
    const totalFrames = Math.round(sampleRate * 3600)
    return { sampleRate, channels: 1, totalFrames, durationSeconds: 3600 }
  }

  /** Schedule the metronome on the host's own output, aligned to the shared acoustic timeline. */
  async playTestToneOnParallaxTimeline(timeline: ParallaxTimelineState): Promise<void> {
    await this.initContext()
    if (!this.testToneBuffer || !this.context) return
    if (this.context.state === 'suspended') {
      await this.context.resume()
    }
    this.stopTestToneSource()
    const startDelaySeconds = (timeline.startHostTimeMs - (performance.timeOrigin + performance.now())) / 1000
    const hostLatencySec = this.getParallaxEndpointLatencySeconds()
    const mappedStartContextTime = this.context.currentTime + startDelaySeconds - hostLatencySec
    const startAtContextTime = Math.max(this.context.currentTime, mappedStartContextTime)
    const source = this.context.createBufferSource()
    source.buffer = this.testToneBuffer
    source.loop = true
    const normalizationBypass = this.context.createGain()
    const currentNormalizationGain = this.getCurrentNormalizationLinearGain()
    normalizationBypass.gain.value = Number.isFinite(currentNormalizationGain) && currentNormalizationGain > 0
      ? 1 / currentNormalizationGain
      : 1
    source.connect(normalizationBypass)
    this.connectSourceWithRouting(normalizationBypass, this.testToneBuffer.numberOfChannels)
    // The trim tone bypasses the normal play()/host-track path, so it must also undo a completed
    // pause fade itself. Without this, the local audible chain can remain at zero while the
    // independent Parallax publisher still sends the tone to sinks.
    if (this.fadeGainNode) {
      const fade = this.fadeGainNode.gain
      const now = this.context.currentTime
      const current = fade.value
      fade.cancelScheduledValues(now)
      fade.setValueAtTime(current, now)
      fade.setValueAtTime(current, startAtContextTime)
      fade.linearRampToValueAtTime(1, startAtContextTime + PLAYBACK_FADE_MS / 1000)
    }
    const sourceOffsetSeconds = ((timeline.startFrame % this.testToneBuffer.length) + this.testToneBuffer.length)
      % this.testToneBuffer.length / this.testToneBuffer.sampleRate
    source.start(startAtContextTime, sourceOffsetSeconds)
    this.testToneSourceNode = source
    this.testToneNormalizationBypassNode = normalizationBypass
    this.testToneStartContextTime = startAtContextTime
    this.testToneStartSourceFrame = timeline.startFrame
  }

  /** Stream the metronome to sinks indefinitely (looping the bar) until stopped. */
  async publishTestToneToParallax(streamId: string, timeline: ParallaxTimelineState): Promise<void> {
    const buffer = this.testToneBuffer
    if (!buffer) return
    const generation = ++this.testTonePublishGeneration
    const sampleRate = buffer.sampleRate
    const totalLen = buffer.length
    const source = buffer.getChannelData(0)
    let virtualFrame = Math.floor(Math.max(0, timeline.startFrame) / PARALLAX_AUDIO_CHUNK_FRAMES) * PARALLAX_AUDIO_CHUNK_FRAMES
    while (generation === this.testTonePublishGeneration) {
      const chunkHostTimeMs = timeline.startHostTimeMs + (((virtualFrame - timeline.startFrame) / sampleRate) * 1000)
      let delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
      while (delayMs > 0) {
        await this.sleep(Math.min(PARALLAX_HOST_STREAM_SLEEP_SLICE_MS, delayMs))
        if (generation !== this.testTonePublishGeneration) return
        delayMs = (chunkHostTimeMs - PARALLAX_HOST_STREAM_LOOKAHEAD_MS) - (performance.timeOrigin + performance.now())
      }
      const frameCount = PARALLAX_AUDIO_CHUNK_FRAMES
      const interleaved = new Float32Array(frameCount)
      for (let i = 0; i < frameCount; i++) {
        interleaved[i] = source[(virtualFrame + i) % totalLen] ?? 0
      }
      await window.electronAPI.parallax.publishHostAudioChunk({
        streamId,
        sampleRate,
        channels: 1,
        startFrame: virtualFrame,
        frameCount,
        hostTimeMs: chunkHostTimeMs,
        pcmData: interleaved.buffer
      })
      virtualFrame += frameCount
    }
  }

  private stopTestToneSource(): void {
    if (this.testToneSourceNode) {
      try {
        this.testToneSourceNode.onended = null
        this.testToneSourceNode.stop()
      } catch {
        // already stopped
      }
      try {
        this.testToneSourceNode.disconnect()
      } catch {
        // already disconnected
      }
      this.testToneSourceNode = null
    }
    this.testToneStartContextTime = null
    this.testToneStartSourceFrame = 0
    if (this.testToneNormalizationBypassNode) {
      this.disconnectSourceRouting(this.testToneNormalizationBypassNode)
      try {
        this.testToneNormalizationBypassNode.disconnect()
      } catch {
        // already disconnected
      }
      this.testToneNormalizationBypassNode = null
    }
  }

  /** Halt the publish loop and the host's local metronome. */
  stopParallaxTestTone(): void {
    this.testTonePublishGeneration += 1
    this.stopTestToneSource()
  }

  private deinterleaveParallaxChunk(chunk: ParallaxAudioChunk): Float32Array[] {
    const interleaved = new Float32Array(chunk.pcmData)
    const channels = Math.max(1, Math.min(8, chunk.channels))
    const channelData = Array.from({ length: channels }, () => new Float32Array(chunk.frameCount))
    for (let frameIndex = 0; frameIndex < chunk.frameCount; frameIndex++) {
      for (let channelIndex = 0; channelIndex < channels; channelIndex++) {
        channelData[channelIndex][frameIndex] = interleaved[(frameIndex * channels) + channelIndex] ?? 0
      }
    }
    return channelData
  }

  async setSourceSpeakerRoutingMap(map: SourceSpeakerRoutingMap | null): Promise<void> {
    this.sourceSpeakerRoutingMap = normalizeSourceSpeakerRoutingMap(map)

    if (this.isNativeExclusiveMode()) {
      return
    }

    await this.initContext()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this.multichannelEnabled && this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  async setSpeakerOutputConfiguration(
    profile: DeviceSpeakerProfile,
    deviceMaxChannels: number
  ): Promise<void> {
    const previousDirectSpeakerIds = this.getDirectSpeakerChannelIds().join('|')
    this.deviceMaxOutputChannels = normalizeDeviceMaxChannels(deviceMaxChannels)
    this.speakerProfile = normalizeDeviceSpeakerProfile(profile, this.deviceMaxOutputChannels)
    const logicalLayoutChanged = previousDirectSpeakerIds !== this.getDirectSpeakerChannelIds().join('|')
    this.stopSpeakerTestTone()

    if (this.isNativeExclusiveMode()) return

    await this.initContext()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()
    if (!logicalLayoutChanged) return

    if (this.rebuildRemoteStreamRoutingIfActive()) return
    if (this.rebuildParallaxSinkRoutingIfActive()) return
    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  getLogicalOutputChannelCount(): number {
    return this.getRoutingOutputChannelCount(this.audioBuffer?.numberOfChannels)
  }

  getSpeakerHardwareBusWidth(): number {
    return buildSpeakerHardwareRoutingPlan(this.speakerProfile).hardwareBusWidth
  }

  private createSpeakerTestNoiseBuffer(): AudioBuffer | null {
    if (!this.context) return null
    const frameCount = Math.max(1, Math.round(this.context.sampleRate * SPEAKER_TEST_DURATION_SECONDS))
    const buffer = this.context.createBuffer(1, frameCount, this.context.sampleRate)
    const samples = buffer.getChannelData(0)
    let b0 = 0
    let b1 = 0
    let b2 = 0
    let b3 = 0
    let b4 = 0
    let b5 = 0
    let b6 = 0
    for (let index = 0; index < samples.length; index++) {
      const white = (Math.random() * 2) - 1
      b0 = 0.99886 * b0 + white * 0.0555179
      b1 = 0.99332 * b1 + white * 0.0750759
      b2 = 0.969 * b2 + white * 0.153852
      b3 = 0.8665 * b3 + white * 0.3104856
      b4 = 0.55 * b4 + white * 0.5329522
      b5 = -0.7616 * b5 - white * 0.016898
      samples[index] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11
      b6 = white * 0.115926
    }
    return buffer
  }

  private restoreProgramDuckGain(): void {
    if (!this.context || !this.programDuckGainNode) return
    const now = this.context.currentTime
    const gain = this.programDuckGainNode.gain
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now)
    gain.linearRampToValueAtTime(1, now + SPEAKER_TEST_DUCK_RELEASE_SECONDS)
  }

  private clearSpeakerTestTone(stopSource: boolean): void {
    const source = this.activeSpeakerTestSource
    this.activeSpeakerTestSource = null
    if (source) {
      source.onended = null
      if (stopSource) {
        try { source.stop() } catch { /* already stopped */ }
      }
      try { source.disconnect() } catch { /* ignore */ }
    }
    for (const node of this.activeSpeakerTestNodes) {
      try {
        if ('stop' in node && typeof node.stop === 'function') node.stop()
      } catch {
        // A silence source may already have stopped.
      }
      try { node.disconnect() } catch { /* ignore */ }
    }
    this.activeSpeakerTestNodes = []
    this.speakerTestLevelGainNode = null
    const previousRole = this.activeSpeakerTestRole
    this.activeSpeakerTestRole = null
    this.restoreProgramDuckGain()
    this.rebuildHardwareOutputRouting()
    if (previousRole) this.emit('speakerTestChange', null)
  }

  stopSpeakerTestTone(): void {
    if (!this.activeSpeakerTestSource && this.activeSpeakerTestNodes.length === 0) return
    this.clearSpeakerTestTone(true)
  }

  async playSpeakerTestTone(speakerRole: SpeakerRoleId): Promise<boolean> {
    if (this.isNativeExclusiveMode()) return false
    this.stopSpeakerTestTone()
    await this.initContext()
    if (!this.context || !this.programDuckGainNode) return false
    if (this.context.state === 'suspended') await this.context.resume()

    const layout = getSpeakerLayoutDefinition(this.speakerProfile.layoutId)
    if (!layout.speakers.includes(speakerRole)) return false
    const hardwareOutput = this.speakerProfile.outputMap[speakerRole]
    if (hardwareOutput == null || hardwareOutput < 0 || hardwareOutput >= this.deviceMaxOutputChannels) {
      return false
    }

    const noiseBuffer = this.createSpeakerTestNoiseBuffer()
    if (!noiseBuffer) return false
    const plan = buildSpeakerHardwareRoutingPlan(this.speakerProfile)
    const source = this.context.createBufferSource()
    const highpass = this.context.createBiquadFilter()
    const lowpass = this.context.createBiquadFilter()
    const envelope = this.context.createGain()
    const level = this.context.createGain()
    const merger = this.context.createChannelMerger(plan.hardwareBusWidth)
    highpass.type = 'highpass'
    highpass.frequency.value = 250
    highpass.Q.value = 0.707
    lowpass.type = 'lowpass'
    lowpass.frequency.value = 6000
    lowpass.Q.value = 0.707
    level.gain.value = (this._isMuted ? 0 : this._volume) * SPEAKER_TEST_LEVEL_GAIN
    source.buffer = noiseBuffer

    for (const node of [source, highpass, lowpass, envelope, level]) {
      this.applyNodeRoutingMode(node, 1, 'explicit', 'discrete')
    }
    this.applyNodeRoutingMode(merger, plan.hardwareBusWidth, 'explicit', 'discrete')
    this.applyNodeRoutingMode(
      this.context.destination,
      plan.hardwareBusWidth,
      plan.hardwareBusWidth > 2 ? 'explicit' : 'max',
      plan.hardwareBusWidth > 2 ? 'discrete' : 'speakers'
    )

    source.connect(highpass)
    highpass.connect(lowpass)
    lowpass.connect(envelope)
    envelope.connect(level)
    level.connect(merger, 0, hardwareOutput)
    const silenceNodes = this.connectSilentMergerInputs(
      merger,
      plan.hardwareBusWidth,
      new Set([hardwareOutput])
    )
    merger.connect(this.context.destination)

    const now = this.context.currentTime
    const startTime = now + SPEAKER_TEST_DUCK_ATTACK_SECONDS + 0.01
    const endTime = startTime + SPEAKER_TEST_DURATION_SECONDS
    const programGain = this.programDuckGainNode.gain
    programGain.cancelScheduledValues(now)
    programGain.setValueAtTime(programGain.value, now)
    programGain.linearRampToValueAtTime(SPEAKER_TEST_DUCK_GAIN, now + SPEAKER_TEST_DUCK_ATTACK_SECONDS)
    envelope.gain.setValueAtTime(0, startTime)
    envelope.gain.linearRampToValueAtTime(1, startTime + SPEAKER_TEST_FADE_SECONDS)
    envelope.gain.setValueAtTime(1, endTime - SPEAKER_TEST_FADE_SECONDS)
    envelope.gain.linearRampToValueAtTime(0, endTime)

    this.activeSpeakerTestSource = source
    this.activeSpeakerTestNodes = [highpass, lowpass, envelope, level, ...silenceNodes, merger]
    this.activeSpeakerTestRole = speakerRole
    this.speakerTestLevelGainNode = level
    source.onended = () => this.clearSpeakerTestTone(false)
    source.start(startTime)
    source.stop(endTime)
    this.emit('speakerTestChange', speakerRole)
    return true
  }

  async setMultichannelEnabled(enabled: boolean): Promise<void> {
    this.stopSpeakerTestTone()
    this.multichannelEnabled = enabled
    if (this.isNativeExclusiveMode()) {
      return
    }

    await this.initContext()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  async setIncludeLfeInDownmix(enabled: boolean): Promise<void> {
    this.includeLfeInDownmix = Boolean(enabled)
    if (this.isNativeExclusiveMode()) {
      return
    }

    await this.initContext()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  async setStereoUpmixMode(mode: StereoUpmixMode): Promise<void> {
    this.stereoUpmixMode = normalizeStereoUpmixMode(mode)
    if (this.isNativeExclusiveMode()) {
      return
    }

    await this.initContext()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  getSpatialStatus(): SpatialStatus {
    return {
      state: this.spatialWorkletState,
      sampleRate: this.context ? Math.round(this.context.sampleRate) : null,
      taps: this.spatialTailTaps,
      message: this.spatialStatusMessage,
      profileId: this.spatialProfile.id,
      profileName: this.spatialProfile.name,
      switchingProfileId: this.spatialSwitchingProfileId,
    }
  }

  private emitSpatialStatus(): void {
    this.emit('spatialStatusChange', this.getSpatialStatus())
  }

  private handleSpatialWorkletMessage(event: MessageEvent): void {
    const data = event.data ?? {}
    if (data.type === 'error') {
      this.spatialWorkletState = 'error'
      this.spatialStatusMessage = typeof data.message === 'string' && data.message.length > 0
        ? data.message
        : 'The binaural renderer failed to initialize.'
      this.emitSpatialStatus()
    }
  }

  private async prepareHrtfProfile(
    profile: HrtfProfileSummary,
    requestId: number,
    profileBytesOverride?: ArrayBuffer
  ): Promise<PreparedHrtfProfile> {
    const worker = new Worker('./spatial-hrtf-worker.js', { name: `astra-hrtf-${requestId}` })
    try {
      const prepWasmBytes = await window.electronAPI.getSpatialHrtfPrepWasmBytes()
      let profileBytes: ArrayBuffer | undefined
      if (profile.kind === 'sofa') {
        if (profileBytesOverride) {
          profileBytes = profileBytesOverride.slice(0)
        } else {
          const result = await window.electronAPI.hrtfProfiles.read(profile.id)
          if (!result.ok) throw result.error
          profileBytes = result.bytes
        }
      }

      return await new Promise<PreparedHrtfProfile>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          reject({ code: 'renderer-error', message: 'Timed out preparing the HRTF profile.' } satisfies HrtfProfileError)
        }, SPATIAL_PREP_TIMEOUT_MS)
        worker.onmessage = (event: MessageEvent) => {
          const data = event.data ?? {}
          if (Number(data.requestId) !== requestId) return
          if (data.type === 'error') {
            window.clearTimeout(timeout)
            reject(data.error as HrtfProfileError)
            return
          }
          if (data.type !== 'prepared') return
          window.clearTimeout(timeout)
          worker.onmessage = null
          resolve({
            worker,
            config: data.config as PreparedHrtfConfig,
            filters: data.filters as PreparedSpeakerFilter[],
          })
        }
        worker.onerror = (event) => {
          window.clearTimeout(timeout)
          reject({ code: 'renderer-error', message: event.message || 'The HRTF preparation worker failed.' } satisfies HrtfProfileError)
        }
        const message: Record<string, unknown> = {
          type: 'load',
          requestId,
          wasmBytes: prepWasmBytes,
          profileKind: profile.kind,
          sampleRate: this.context ? Math.round(this.context.sampleRate) : 48_000,
          speakers: buildSpatialSpeakerMessage(this.virtualSpeakers),
        }
        const transfer: Transferable[] = [prepWasmBytes]
        if (profileBytes) {
          message.profileBytes = profileBytes
          transfer.push(profileBytes)
        }
        worker.postMessage(message, transfer)
      })
    } catch (error) {
      worker.terminate()
      throw error
    }
  }

  async validateHrtfCandidate(bytes: ArrayBuffer): Promise<HrtfProfileValidationError | null> {
    const requestId = ++this.spatialProfileSwitchGeneration
    const candidate: HrtfProfileSummary = {
      id: `candidate:${requestId}`,
      name: 'Imported HRTF',
      kind: 'sofa',
      builtIn: false,
      importedAt: null,
      sizeBytes: bytes.byteLength,
    }
    try {
      const prepared = await this.prepareHrtfProfile(candidate, requestId, bytes)
      prepared.worker.terminate()
      return null
    } catch (error) {
      const candidateError = error as Partial<HrtfProfileError>
      return {
        code: (candidateError.code ?? 'invalid-sofa') as HrtfProfileValidationError['code'],
        message: candidateError.message ?? 'The selected file is not a compatible SOFA HRTF profile.',
      }
    }
  }

  private async createPreparedSpatialRenderer(
    profile: HrtfProfileSummary,
    prepared: PreparedHrtfProfile
  ): Promise<SpatialRendererInstance> {
    if (!this.context || !this.normalizationGainNode || !this.spatialInputNode) {
      prepared.worker.terminate()
      throw new Error('The audio context is not ready.')
    }
    if (!this.spatialWorkletModuleLoaded) {
      await this.context.audioWorklet.addModule('./spatial-worklet.js')
      this.spatialWorkletModuleLoaded = true
    }

    const node = new AudioWorkletNode(this.context, 'spatial-renderer-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    })
    const outputGain = this.context.createGain()
    outputGain.gain.value = 0
    const inputChannels = Math.max(1, Math.min(SPATIAL_MAX_SPEAKERS, this.virtualSpeakers.length || 2))
    this.applyNodeRoutingMode(node, inputChannels, 'explicit', 'discrete')
    this.applyNodeRoutingMode(this.spatialInputNode, inputChannels, 'explicit', 'discrete')
    this.spatialInputNode.connect(node)
    node.connect(outputGain)
    outputGain.connect(this.normalizationGainNode)

    try {
      const wasmBytes = await window.electronAPI.getSpatialWasmBytes()
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('Timed out initializing the binaural renderer.')), 10_000)
        node.port.onmessage = (event: MessageEvent) => {
          const data = event.data ?? {}
          if (data.type === 'ready') {
            window.clearTimeout(timeout)
            resolve()
          } else if (data.type === 'error' || data.type === 'unsupported-samplerate') {
            window.clearTimeout(timeout)
            reject(new Error(typeof data.message === 'string' ? data.message : 'The binaural renderer failed to initialize.'))
          }
        }
        const transfer: Transferable[] = [wasmBytes]
        for (const filter of prepared.filters) {
          if (filter.left) transfer.push(filter.left.buffer as ArrayBuffer)
          if (filter.right) transfer.push(filter.right.buffer as ArrayBuffer)
        }
        node.port.postMessage({
          type: 'init-prebaked',
          wasmBytes,
          config: prepared.config,
          filters: prepared.filters,
        }, transfer)
      })
      return { node, outputGain, prepWorker: prepared.worker, profile, taps: prepared.config.taps }
    } catch (error) {
      try { this.spatialInputNode.disconnect(node) } catch { /* ignore */ }
      try { node.disconnect() } catch { /* ignore */ }
      try { outputGain.disconnect() } catch { /* ignore */ }
      prepared.worker.terminate()
      throw error
    }
  }

  private attachActivePrepWorker(worker: Worker): void {
    worker.onmessage = (event: MessageEvent) => {
      if (worker !== this.spatialPrepWorker || !this.spatialWorkletNode) return
      const data = event.data ?? {}
      if (data.type !== 'speaker-filters' || Number(data.generation) !== this.spatialSpeakerGeneration) return
      const filters = data.filters as PreparedSpeakerFilter[]
      const transfer: Transferable[] = []
      for (const filter of filters) {
        if (filter.left) transfer.push(filter.left.buffer as ArrayBuffer)
        if (filter.right) transfer.push(filter.right.buffer as ArrayBuffer)
      }
      this.spatialWorkletNode.port.postMessage({ type: 'set-speaker-filters', filters }, transfer)
    }
  }

  private requestPreparedSpeakerUpdate(): void {
    if (!this.spatialPrepWorker || this.spatialWorkletState !== 'ready') return
    const generation = ++this.spatialSpeakerGeneration
    this.spatialPrepWorker.postMessage({
      type: 'set-speakers',
      generation,
      speakers: buildSpatialSpeakerMessage(this.virtualSpeakers),
    })
  }

  private disposeCurrentSpatialRenderer(): void {
    if (this.spatialInputNode && this.spatialWorkletNode) {
      try { this.spatialInputNode.disconnect(this.spatialWorkletNode) } catch { /* ignore */ }
    }
    try { this.spatialWorkletNode?.disconnect() } catch { /* ignore */ }
    try { this.spatialOutputGainNode?.disconnect() } catch { /* ignore */ }
    this.spatialPrepWorker?.terminate()
    this.spatialWorkletNode = null
    this.spatialOutputGainNode = null
    this.spatialPrepWorker = null
    this.spatialTailTaps = 0
    this.spatialWorkletState = 'idle'
  }

  private disposeSpatialRendererInstance(instance: SpatialRendererInstance): void {
    try { this.spatialInputNode?.disconnect(instance.node) } catch { /* ignore */ }
    try { instance.node.disconnect() } catch { /* ignore */ }
    try { instance.outputGain.disconnect() } catch { /* ignore */ }
    instance.prepWorker.terminate()
  }

  private async activateSpatialRenderer(
    instance: SpatialRendererInstance,
    generation = this.spatialProfileSwitchGeneration
  ): Promise<boolean> {
    // Serialize the short graph transitions. This keeps rapid profile picks
    // from scheduling overlapping gain curves while still allowing the next
    // profile to prepare in parallel with the current crossfade.
    const previousActivation = this.spatialActivationQueue
    let releaseActivation!: () => void
    this.spatialActivationQueue = new Promise<void>((resolve) => { releaseActivation = resolve })
    await previousActivation
    try {
      if (generation !== this.spatialProfileSwitchGeneration || !this.context || !this.spatialInputNode) {
        this.disposeSpatialRendererInstance(instance)
        return false
      }
      const previousNode = this.spatialWorkletNode
      const previousGain = this.spatialOutputGainNode
      const previousWorker = this.spatialPrepWorker

      this.spatialWorkletNode = instance.node
      this.spatialOutputGainNode = instance.outputGain
      this.spatialPrepWorker = instance.prepWorker
      this.spatialProfile = instance.profile
      this.spatialTailTaps = instance.taps
      this.spatialWorkletState = 'ready'
      this.spatialStatusMessage = null
      this.spatialSwitchingProfileId = null
      instance.node.port.onmessage = (event: MessageEvent) => this.handleSpatialWorkletMessage(event)
      this.attachActivePrepWorker(instance.prepWorker)
      this.requestPreparedSpeakerUpdate()
      this.emitSpatialStatus()

      if (!previousNode || !previousGain) {
        instance.outputGain.gain.value = 1
        return true
      }

      const primeSeconds = (2 * 128) / this.context.sampleRate
      const durationSeconds = SPATIAL_PROFILE_CROSSFADE_MS / 1000
      const startTime = this.context.currentTime + primeSeconds
      const curveLength = 32
      const fadeIn = new Float32Array(curveLength)
      const fadeOut = new Float32Array(curveLength)
      for (let index = 0; index < curveLength; index++) {
        const phase = (index / (curveLength - 1)) * Math.PI * 0.5
        fadeIn[index] = Math.sin(phase)
        fadeOut[index] = Math.cos(phase)
      }
      instance.outputGain.gain.setValueAtTime(0, this.context.currentTime)
      instance.outputGain.gain.setValueCurveAtTime(fadeIn, startTime, durationSeconds)
      previousGain.gain.setValueCurveAtTime(fadeOut, startTime, durationSeconds)

      await new Promise<void>((resolve) => window.setTimeout(
        resolve,
        Math.ceil((primeSeconds + durationSeconds) * 1000) + 20
      ))
      try { this.spatialInputNode?.disconnect(previousNode) } catch { /* ignore */ }
      try { previousNode.disconnect() } catch { /* ignore */ }
      try { previousGain.disconnect() } catch { /* ignore */ }
      previousWorker?.terminate()
      return true
    } finally {
      releaseActivation()
    }
  }

  async setHrtfProfile(profile: HrtfProfileSelection): Promise<boolean> {
    if (
      profile.id === this.spatialProfile.id &&
      !this.spatialSwitchingProfileId &&
      (this.spatialMode !== 'binaural' || (this.spatialWorkletState === 'ready' && this.spatialWorkletNode))
    ) return true
    const generation = ++this.spatialProfileSwitchGeneration
    this.spatialSwitchingProfileId = profile.id
    this.spatialStatusMessage = null

    if (this.spatialMode !== 'binaural' || this.isNativeExclusiveMode()) {
      if (profile.id !== this.spatialProfile.id && this.spatialWorkletNode) {
        this.disposeCurrentSpatialRenderer()
      }
      this.spatialProfile = profile
      this.spatialSwitchingProfileId = null
      if (!this.spatialWorkletNode) this.spatialWorkletState = 'idle'
      this.emitSpatialStatus()
      return true
    }

    if (!this.spatialWorkletNode) this.spatialWorkletState = 'loading'
    this.emitSpatialStatus()

    try {
      await this.initContext()
      const prepared = await this.prepareHrtfProfile(profile, generation)
      if (generation !== this.spatialProfileSwitchGeneration) {
        prepared.worker.terminate()
        return false
      }
      const instance = await this.createPreparedSpatialRenderer(profile, prepared)
      if (generation !== this.spatialProfileSwitchGeneration) {
        this.disposeSpatialRendererInstance(instance)
        return false
      }
      return await this.activateSpatialRenderer(instance, generation)
    } catch (error) {
      if (generation !== this.spatialProfileSwitchGeneration) return false
      const profileError = error as Partial<HrtfProfileError>
      this.spatialSwitchingProfileId = null
      this.spatialStatusMessage = profileError.message ?? 'Failed to load the HRTF profile.'
      if (!this.spatialWorkletNode) {
        this.spatialWorkletState = profileError.code === 'unsupported-samplerate' ? 'unsupported-samplerate' : 'error'
      }
      this.emitSpatialStatus()
      return false
    }
  }

  /**
   * Loads the spatial worklet module, creates the persistent render node and
   * initializes the WASM renderer. Resolves once the worklet reports a
   * terminal state; the graph is only rewired through the node when the state
   * lands on 'ready' (see isBinauralActive), so failures leave routing
   * untouched.
   */
  private async ensureSpatialWorklet(): Promise<void> {
    if (!this.context) return
    if (this.spatialWorkletState === 'ready' && this.spatialWorkletNode) return
    await this.setHrtfProfile({ ...this.spatialProfile, id: `${this.spatialProfile.id}` })
  }

  /** Keeps the persistent spatial node attached only while binaural is on. */
  private syncSpatialNodeConnection(): void {
    // The stable input hub remains attached to the active renderer. Switching
    // modes reroutes sources into or around that hub, so no worklet teardown
    // is needed here.
  }

  async setSpatialMode(mode: SpatialMode): Promise<void> {
    this.stopSpeakerTestTone()
    this.spatialMode = mode === 'binaural' ? 'binaural' : 'off'
    if (this.isNativeExclusiveMode()) {
      return
    }

    await this.initContext()
    if (this.spatialMode === 'binaural') {
      await this.ensureSpatialWorklet()
    }
    this.syncSpatialNodeConnection()
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  /**
   * Updates virtual speaker positions. Same-width updates (drags) only push
   * new angles to the worklet — the renderer fades filters internally, no
   * graph rebuild. Width changes (preset switches) rewire the render bus.
   */
  async setVirtualSpeakers(speakers: VirtualSpeaker[]): Promise<void> {
    const previousCount = this.virtualSpeakers.length
    this.virtualSpeakers = speakers.slice(0, SPATIAL_MAX_SPEAKERS)

    this.requestPreparedSpeakerUpdate()

    if (this.isNativeExclusiveMode()) return
    if (this.spatialMode !== 'binaural') return
    if (this.virtualSpeakers.length === previousCount) return

    await this.initContext()
    if (this.spatialMode === 'binaural') {
      await this.ensureSpatialWorklet()
    }
    this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
    await this.ensureAdaptiveUpmixer()

    if (this.rebuildRemoteStreamRoutingIfActive()) {
      return
    }
    if (this.rebuildParallaxSinkRoutingIfActive()) {
      return
    }

    if (this._playbackState === 'playing' && this.audioBuffer) {
      await this.seek(this.currentTime)
    }
  }

  private async initContext(options: { sampleRate?: number; allowSampleRateMismatch?: boolean } = {}): Promise<void> {
    if (!this.context) {
      const requestedSampleRate = Number.isFinite(options.sampleRate) && Number(options.sampleRate) > 0
        ? Math.max(8_000, Math.round(Number(options.sampleRate)))
        : null
      this.context = requestedSampleRate
        ? new AudioContext({ sampleRate: requestedSampleRate })
        : new AudioContext()

      // Create persistent nodes
      this.gainNode = this.context.createGain()
      this.gainNode.gain.value = this._isMuted ? 0 : this._volume

      // Fade node (after volume, last stage before destination) for play/pause/skip fades
      this.fadeGainNode = this.context.createGain()
      this.fadeGainNode.gain.value = 1.0
      this.programDuckGainNode = this.context.createGain()
      this.programDuckGainNode.gain.value = 1.0

      // Normalization gain node (applied before volume)
      this.normalizationGainNode = this.context.createGain()
      this.normalizationGainNode.gain.value = 1.0
      this.spatialInputNode = this.context.createGain()
      this.spatialInputNode.gain.value = 1.0
      this.analysisNormalizationGainNode = this.context.createGain()
      this.analysisNormalizationGainNode.gain.value = 1.0
      this.analysisDelayNode = this.context.createDelay(ANALYSIS_DELAY_MAX_SEC)
      this.analysisDelayNode.delayTime.value = this.analysisDelayMs / 1000

      // Preamp node (after metering worklet, before EQ filters)
      this.preampNode = this.context.createGain()
      this.preampNode.gain.value = 1.0

      // Post-EQ analyser node (for EQ panel spectrum overlay)
      this.eqAnalyserNode = this.context.createAnalyser()
      this.eqAnalyserNode.fftSize = 4096
      this.eqAnalyserNode.smoothingTimeConstant = 0.7
      this.eqAnalysisDelayNode = this.context.createDelay(ANALYSIS_DELAY_MAX_SEC)
      this.eqAnalysisDelayNode.delayTime.value = this.analysisDelayMs / 1000
      this.eqDisplayAnalyserNode = this.context.createAnalyser()
      this.eqDisplayAnalyserNode.fftSize = 4096
      this.eqDisplayAnalyserNode.smoothingTimeConstant = 0.7
      this.eqAnalysisTapSinkNode = this.context.createGain()
      this.eqAnalysisTapSinkNode.gain.value = 0

      // Load and create AudioWorklet for real-time analysis
      if (!this.workletLoaded) {
        try {
          await this.context.audioWorklet.addModule('./oscilloscope-worklet.js')
          this.workletLoaded = true
        } catch (err) {
          console.error('Failed to load audio worklet:', err)
        }
      }

      if (this.workletLoaded) {
        this.workletNode = new AudioWorkletNode(this.context, 'oscilloscope-processor')

        // Set up worklet message handler
        this.workletNode.port.onmessage = (event: MessageEvent) => {
          const { channels, left, right } = event.data ?? {}
          if (Array.isArray(channels) && channels.length > 0) {
            this.queueVisualizerSamples(channels)
            return
          }
          if (left && right && left.length > 0) {
            this.queueVisualizerSamples([left, right])
          }
        }
        this.syncStandardVisualizerStreaming()
      }

      if (this.remoteStreamChunkUnsubscribe === null) {
        this.remoteStreamChunkUnsubscribe = window.electronAPI.onProgressiveStreamChunk((chunk) => {
          this.handleRemoteStreamChunk(chunk)
        })
      }

      if (this.remoteStreamEventUnsubscribe === null) {
        this.remoteStreamEventUnsubscribe = window.electronAPI.onProgressiveStreamEvent((payload) => {
          this.handleRemoteStreamEvent(payload)
        })
      }

      if (this.workletNode && this.analysisNormalizationGainNode && this.analysisDelayNode) {
        this.analysisTapSinkNode = this.context.createGain()
        this.analysisTapSinkNode.gain.value = 0
      }

      this.rebuildStandardAnalysisGraphRouting()

      // Keep stereo behavior for stereo sinks. Enable explicit/discrete routing on multichannel sinks.
      this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
      this.applyAnalysisRoutingPreferences(this.audioBuffer?.numberOfChannels)
    } else if (Number.isFinite(options.sampleRate) && Number(options.sampleRate) > 0) {
      const requestedSampleRate = Math.max(8_000, Math.round(Number(options.sampleRate)))
      if (!options.allowSampleRateMismatch && Math.abs(this.context.sampleRate - requestedSampleRate) > 1) {
        throw new Error(`Parallax sink requires ${requestedSampleRate} Hz, but the active AudioContext is ${Math.round(this.context.sampleRate)} Hz.`)
      }
    }
  }

  private clampGainDb(gainDb: number): number {
    return Math.max(NORMALIZATION_MIN_GAIN_DB, Math.min(NORMALIZATION_MAX_GAIN_DB, gainDb))
  }

  private toLinearGain(gainDb: number): number {
    return dbToLinear(gainDb)
  }

  private normalizeReplayGainCandidate(value: number | null | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  // Loudness analysis is only worth computing when the resolved gain could
  // actually depend on it (normalization on, no ReplayGain tag overriding it).
  private shouldAnalyzeLoudnessForLoad(replayGainDb: number | null): boolean {
    if (!this._normalizationEnabled) return false
    if (this._replayGainEnabled && replayGainDb != null) return false
    return true
  }

  private async resolveLoudnessAnalysisForLoad(
    buffer: AudioBuffer,
    options: AudioLoadDataOptions,
    replayGainDb: number | null,
    assertCurrent: () => void = () => undefined,
    onSource?: (source: LoadLoudnessSource) => void
  ): Promise<LoudnessAnalysis | null> {
    if (!this.shouldAnalyzeLoudnessForLoad(replayGainDb)) {
      onSource?.('not_required')
      return null
    }

    if (options.loudnessAnalysis) {
      let external: ExternalLoudnessResult | null = null
      try {
        external = await options.loudnessAnalysis
      } catch {
        // Fall back to the in-renderer analyzer below.
      }
      // Cancellation of an obsolete external job must not turn into a full
      // renderer analysis for a load/prebuffer that can no longer commit.
      assertCurrent()
      if (external && Number.isFinite(external.loudnessLufs)) {
        onSource?.(external.source ?? 'external')
        return {
          loudnessLufs: external.loudnessLufs,
          peakLinear: external.peakLinear ?? 0,
          sampleRate: buffer.sampleRate,
          frameCount: buffer.length
        }
      }
    }

    assertCurrent()
    onSource?.('renderer')
    const analysis = await analyzeAudioBufferLoudness(buffer)
    assertCurrent()
    if (options.trackPath && Number.isFinite(analysis.loudnessLufs)) {
      void window.electronAPI.storeTrackLoudness(options.trackPath, {
        loudnessLufs: analysis.loudnessLufs,
        peakLinear: Number.isFinite(analysis.peakLinear) ? analysis.peakLinear : null,
        method: 'kweight-ungated'
      }).catch(() => false)
    }
    return analysis
  }

  // Fill in the current track's loudness after the fact when a settings toggle
  // makes normalization need it (e.g. enabling normalization mid-track after
  // the load-time analysis was skipped).
  private ensureCurrentLoudnessAnalysis(): void {
    if (this.playbackOutputMode === 'bitperfect' || (this.remoteStreamState && !this.remoteStreamState.completeBuffer)) return
    if (!this._normalizationEnabled || this.currentNormalizationAnalysis) return
    if (this._replayGainEnabled && this.currentReplayGainDb != null) return
    const trackPath = this.currentBufferTrackPath
    if (!trackPath || (!this.getAudioBuffer() && !this.isProcessedExclusiveMode())) return
    if (retainedRemoteSourceFromPath(trackPath)) return // The retained cache scan supplies this analysis.
    if (this.pendingCurrentLoudnessTrackPath === trackPath) return

    this.pendingCurrentLoudnessTrackPath = trackPath
    void window.electronAPI.analyzeTrackLoudness(trackPath)
      .catch(() => null)
      .then((result) => {
        if (this.pendingCurrentLoudnessTrackPath === trackPath) {
          this.pendingCurrentLoudnessTrackPath = null
        }
        if (!result || !Number.isFinite(result.loudnessLufs)) return
        if (this.currentBufferTrackPath !== trackPath) return
        if (this.currentNormalizationAnalysis) return
        const sampleRate = this.getAudioBuffer()?.sampleRate
          ?? this.nativeSnapshot?.sampleRate
          ?? 48_000
        const frameCount = this.getAudioBuffer()?.length
          ?? Math.max(0, Math.round((this.nativeSnapshot?.duration ?? 0) * sampleRate))
        this.currentNormalizationAnalysis = {
          loudnessLufs: result.loudnessLufs,
          peakLinear: result.peakLinear ?? 0,
          sampleRate,
          frameCount
        }
        this.applyNormalization()
        this.syncNativeTrackGain()
      })
  }

  getLastLoadTimings(): AudioLoadTimings | null {
    return this.lastLoadTimings ? { ...this.lastLoadTimings } : null
  }

  /** Timings for the PCM currently staged as the Standard next-track buffer. */
  getLastPrebufferLoadTimings(): AudioLoadTimings | null {
    return this.lastPrebufferLoadTimings ? { ...this.lastPrebufferLoadTimings } : null
  }

  // Whether loading a track with this ReplayGain candidate would need a
  // loudness analysis; lets callers pre-resolve one in parallel with decode.
  needsLoudnessAnalysisForLoad(replayGainDb: number | null | undefined): boolean {
    if (this.playbackOutputMode === 'bitperfect') return false
    return this.shouldAnalyzeLoudnessForLoad(this.normalizeReplayGainCandidate(replayGainDb))
  }

  private computeNormalizationForAnalysis(
    analysis: LoudnessAnalysis,
    options: { log?: boolean } = {}
  ): GainState {
    const normalizationGain = resolveStaticNormalizationGain({
      targetLufs: this._targetLufs,
      loudnessLufs: analysis.loudnessLufs,
      peakLinear: analysis.peakLinear,
      minGainDb: NORMALIZATION_MIN_GAIN_DB,
      maxGainDb: NORMALIZATION_MAX_GAIN_DB,
      peakCeilingLinear: NORMALIZATION_PEAK_CEILING_LINEAR
    })

    if (options.log !== false) {
      const peakNote = normalizationGain.peakLimited ? ', peak-limited' : ''
      console.log(
        `Normalization: ${analysis.loudnessLufs.toFixed(1)} LUFS -> ${this._targetLufs} LUFS ` +
        `(gain: ${normalizationGain.gainDb.toFixed(1)} dB${peakNote})`
      )
    }

    return {
      gainDb: normalizationGain.gainDb,
      linearGain: normalizationGain.linearGain,
      mode: 'normalization'
    }
  }

  private resolveGainStateForAnalysis(analysis: LoudnessAnalysis | null, replayGainDb: number | null): GainState {
    if (!this._normalizationEnabled) {
      return {
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      }
    }

    if (this._replayGainEnabled && replayGainDb != null) {
      const clampedGainDb = this.clampGainDb(replayGainDb)
      return {
        gainDb: clampedGainDb,
        linearGain: this.toLinearGain(clampedGainDb),
        mode: 'replaygain'
      }
    }

    if (!analysis) {
      return {
        gainDb: 0,
        linearGain: 1,
        mode: 'normalization'
      }
    }

    return this.computeNormalizationForAnalysis(analysis)
  }

  private applyParallaxSinkNormalization(): void {
    const sinkState = this.parallaxSinkState
    if (!sinkState) return

    const gainDb = sinkState.normalizationMode === 'off'
      ? 0
      : this.clampGainDb(sinkState.normalizationGainDb)

    sinkState.normalizationGainDb = gainDb
    this.normalizationApproximate = false
    this.applyGainState({
      gainDb,
      linearGain: this.toLinearGain(gainDb),
      mode: sinkState.normalizationMode
    })
  }

  private applyGainState(gainState: GainState): void {
    this._normalizationGainDb = gainState.gainDb
    this._normalizationMode = gainState.mode
    // Every progressive source applies gain per session so a prepared successor
    // never inherits the outgoing track's normalization, including large locals.
    const streamedGain = !!this.remoteStreamState
    const gainBase = this.remoteStreamState?.gainBase ?? 1
    if (streamedGain) {
      this.remoteStreamNode?.port.postMessage({ type: 'set-gain', sessionId: this.remoteStreamState!.sessionId,
        gain: gainState.linearGain / gainBase })
      this.updatePreparedRemoteGain()
    }
    for (const param of [this.normalizationGainNode?.gain, this.analysisNormalizationGainNode?.gain]) {
      if (!param) continue
      const now = this.context?.currentTime ?? 0
      if (streamedGain) param.cancelScheduledValues(now)
      param.value = streamedGain ? gainBase : gainState.linearGain
    }
  }

  private getCurrentNormalizationLinearGain(): number {
    if (!this._normalizationEnabled && this._normalizationMode === 'off') return 1
    return this.toLinearGain(this._normalizationGainDb)
  }

  private clearNextNormalizationCache(): void {
    this.nextNormalizationGainDb = null
    this.nextNormalizationLinearGain = null
    this.nextNormalizationMode = null
  }

  private updateNextNormalizationCache(): void {
    if (!this.nextBuffer || !this.nextNormalizationAnalysis) {
      this.clearNextNormalizationCache()
      return
    }

    const nextGain = this.resolveGainStateForAnalysis(this.nextNormalizationAnalysis, this.nextReplayGainDb)
    this.nextNormalizationGainDb = nextGain.gainDb
    this.nextNormalizationLinearGain = nextGain.linearGain
    this.nextNormalizationMode = nextGain.mode
  }

  private getPendingNextNormalization(): GainState {
    if (
      this.nextNormalizationGainDb != null
      && this.nextNormalizationLinearGain != null
      && this.nextNormalizationMode != null
    ) {
      return {
        gainDb: this.nextNormalizationGainDb,
        linearGain: this.nextNormalizationLinearGain,
        mode: this.nextNormalizationMode
      }
    }

    return this.resolveGainStateForAnalysis(this.nextNormalizationAnalysis, this.nextReplayGainDb)
  }

  private scheduleNormalizationTransition(targetLinearGain: number, transitionTime: number): void {
    if (!this.context || !this.normalizationGainNode || !this.analysisNormalizationGainNode) return

    const now = this.context.currentTime
    const currentLinearGain = this.getCurrentNormalizationLinearGain()
    const params = [this.normalizationGainNode.gain, this.analysisNormalizationGainNode.gain]

    for (const param of params) {
      param.cancelScheduledValues(now)
      param.setValueAtTime(currentLinearGain, now)
      param.setValueAtTime(targetLinearGain, transitionTime)
    }
  }

  private restoreCurrentNormalizationGainNow(): void {
    if (!this.context || !this.normalizationGainNode || !this.analysisNormalizationGainNode) return

    const now = this.context.currentTime
    const currentLinearGain = this.remoteStreamState
      ? this.remoteStreamState.gainBase ?? 1 : this.getCurrentNormalizationLinearGain()
    const params = [this.normalizationGainNode.gain, this.analysisNormalizationGainNode.gain]

    for (const param of params) {
      param.cancelScheduledValues(now)
      param.setValueAtTime(currentLinearGain, now)
    }
  }

  private applyNormalization(): void {
    const normalization = this.resolveGainStateForAnalysis(this.currentNormalizationAnalysis, this.currentReplayGainDb)
    this.applyGainState(normalization)
  }

  // Normalization settings
  get normalizationEnabled(): boolean {
    return this._normalizationEnabled
  }

  set normalizationEnabled(enabled: boolean) {
    this._normalizationEnabled = enabled
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
      this.syncNativeTrackGain()
      return
    }
    if (this.remoteStreamState) {
      this.applyRemoteNormalizationIfNeeded(this.remoteStreamState, {
        force: true,
        markComplete: this.remoteStreamState.sourceEnded
      })
      return
    }
    if (this.parallaxSinkState) {
      this.applyParallaxSinkNormalization()
      return
    }
    if (!enabled) {
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    } else if (enabled && this.audioBuffer) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
    } else {
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    }

    this.updateNextNormalizationCache()
    if (this._playbackState === 'playing' && this.nextBuffer) {
      this.scheduleGaplessTransition()
    }
  }

  get targetLufs(): number {
    return this._targetLufs
  }

  set targetLufs(lufs: number) {
    this._targetLufs = lufs
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
      this.syncNativeTrackGain()
      return
    }
    if (this.remoteStreamState) {
      this.applyRemoteNormalizationIfNeeded(this.remoteStreamState, {
        force: true,
        markComplete: this.remoteStreamState.sourceEnded
      })
      return
    }
    if (this.parallaxSinkState) {
      this.applyParallaxSinkNormalization()
      return
    }
    if (this._normalizationEnabled && this.audioBuffer) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
    }

    this.updateNextNormalizationCache()
    if (this._playbackState === 'playing' && this.nextBuffer) {
      this.scheduleGaplessTransition()
    }
  }

  getNormalizationGainDb(): number {
    return this._normalizationGainDb
  }

  getNormalizationMode(): GainApplicationMode {
    return this._normalizationMode
  }

  // §21 Gapless sink handoff. The pre-buffered next track + its normalization, for building the
  // pre-announced next stream's info. Normalization falls back to current if not yet computed.
  getNextAudioBuffer(): AudioBuffer | null {
    return this.nextBuffer
  }

  getNextNormalization(): { gainDb: number; mode: GainApplicationMode } {
    if (this.nextNormalizationGainDb != null && this.nextNormalizationMode != null) {
      return { gainDb: this.nextNormalizationGainDb, mode: this.nextNormalizationMode }
    }
    return { gainDb: this._normalizationGainDb, mode: this._normalizationMode }
  }

  setCurrentReplayGainDb(replayGainDb: number | null): void {
    const normalized = this.normalizeReplayGainCandidate(replayGainDb)
    if (this.currentReplayGainDb === normalized) return

    this.currentReplayGainDb = normalized
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
      this.syncNativeTrackGain()
      return
    }

    if (this.remoteStreamState) {
      this.applyRemoteNormalizationIfNeeded(this.remoteStreamState, {
        force: true,
        markComplete: this.remoteStreamState.sourceEnded
      })
      return
    }
    if (this.parallaxSinkState) {
      this.applyParallaxSinkNormalization()
      return
    }

    if (this.audioBuffer) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
    } else if (!this._normalizationEnabled) {
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    }

    this.updateNextNormalizationCache()
    if (this._playbackState === 'playing' && this.nextBuffer) {
      this.scheduleGaplessTransition()
    }
  }

  setReplayGainEnabled(enabled: boolean): void {
    const normalized = Boolean(enabled)
    if (this._replayGainEnabled === normalized) return

    this._replayGainEnabled = normalized
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
      this.syncNativeTrackGain()
      return
    }

    if (this.remoteStreamState) {
      this.remoteStreamState.normalization = this.remoteStreamState.sourceType === 'local' || isRetainedRemoteSource(this.remoteStreamState.sourceType)
        ? null
        : this._replayGainEnabled && this.currentReplayGainDb != null
          ? null
          : this.remoteStreamState.normalization ?? this.createProgressiveNormalizationAccumulator(this.remoteStreamState.sampleRate)
      this.applyRemoteNormalizationIfNeeded(this.remoteStreamState, {
        force: true,
        markComplete: this.remoteStreamState.sourceEnded
      })
      return
    }
    if (this.parallaxSinkState) {
      this.applyParallaxSinkNormalization()
      return
    }

    if (this.audioBuffer) {
      this.applyNormalization()
      this.ensureCurrentLoudnessAnalysis()
    } else if (!this._normalizationEnabled) {
      this.applyGainState({
        gainDb: 0,
        linearGain: 1,
        mode: 'off'
      })
    }

    this.updateNextNormalizationCache()
    if (this._playbackState === 'playing' && this.nextBuffer) {
      this.scheduleGaplessTransition()
    }
  }

  // Event emitter methods
  on(event: string, callback: EventCallback): () => void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set())
    }
    this.eventListeners.get(event)!.add(callback)
    return () => {
      this.off(event, callback)
    }
  }

  off(event: string, callback: EventCallback): void {
    this.eventListeners.get(event)?.delete(callback)
  }

  private emit(event: string, ...args: unknown[]): void {
    this.eventListeners.get(event)?.forEach(cb => cb(...args))
  }

  // Getters
  get playbackState(): PlaybackState {
    return this._playbackState
  }

  get volume(): number {
    return this._volume
  }

  get isMuted(): boolean {
    return this._isMuted
  }

  get currentTime(): number {
    if (this.isNativeExclusiveMode()) {
      return this.nativeSnapshot?.currentTime ?? 0
    }
    if (this.remoteStreamState) {
      if (this.remoteStreamState.sampleRate <= 0) return 0
      const scheduledOffset = this.remoteStreamState.startsAtContextTime !== undefined && this.context
        ? Math.min(0, this.context.currentTime - this.remoteStreamState.startsAtContextTime) : 0
      return Math.max(
        0,
        (this.remoteStreamState.startFrame + this.remoteStreamState.currentFrame) /
          this.remoteStreamState.sampleRate + scheduledOffset - this.getAdaptiveUpmixLatencySeconds()
      )
    }
    if (this.parallaxSinkState) {
      if (this.parallaxSinkState.sampleRate <= 0) return 0
      return Math.max(
        0,
        this.parallaxSinkState.currentFrame / this.parallaxSinkState.sampleRate -
          this.getAdaptiveUpmixLatencySeconds()
      )
    }
    if (!this.context || this._playbackState === 'stopped' || this._playbackState === 'loading') return 0
    if (this._playbackState === 'paused') return this.pauseTime
    return Math.max(0, this.context.currentTime - this.startTime - this.getAdaptiveUpmixLatencySeconds())
  }

  get duration(): number {
    if (this.isNativeExclusiveMode()) {
      return this.nativeSnapshot?.duration ?? 0
    }
    if (this.remoteStreamState) {
      return this.remoteStreamState.durationSeconds
    }
    if (this.parallaxSinkState) {
      return this.parallaxSinkState.durationSeconds
    }
    return this.audioBuffer?.duration ?? 0
  }

  getAudioBuffer(): AudioBuffer | null {
    return this.audioBuffer ?? this.remoteStreamState?.completeBuffer ?? null
  }

  async getBufferMemoryStats(): Promise<AudioBufferMemoryStats> {
    if (this.isNativeExclusiveMode()) {
      try {
        return await window.nativeAudioAPI.getBufferMemoryStats()
      } catch {
        return { ...EMPTY_AUDIO_BUFFER_MEMORY_STATS }
      }
    }

    const currentBytes = this.getDecodedAudioBufferBytes(this.getAudioBuffer())
    const nextBytes = this.getDecodedAudioBufferBytes(this.nextBuffer ?? this.nextRemoteStream?.state.completeBuffer ?? null)
    return {
      currentBytes,
      nextBytes,
      totalBytes: currentBytes + nextBytes
    }
  }

  getCurrentTrackChannelCount(): number | null {
    if (this.isNativeExclusiveMode()) {
      return this.nativeSnapshot?.channels ?? null
    }
    if (this.remoteStreamState) {
      return this.remoteStreamState.channels
    }
    if (this.parallaxSinkState) {
      return this.parallaxSinkState.channels
    }
    return this.audioBuffer?.numberOfChannels ?? null
  }

  getRemoteBufferedSeconds(): number {
    if (this.isNativeExclusiveMode()) return this.nativeRemoteProgress?.path === this.currentBufferTrackPath
      ? this.nativeRemoteProgress.bufferedSeconds : 0
    if (!this.remoteStreamState || this.remoteStreamState.completeBuffer || this.remoteStreamState.sampleRate <= 0) return 0
    return (this.remoteStreamState.startFrame + this.remoteStreamState.bufferedFrames) / this.remoteStreamState.sampleRate
  }

  getRemoteStreamSessionId(): number | null {
    if (this.isNativeExclusiveMode()) return this.nativeSnapshot?.progressiveSessionId ?? null
    return this.remoteStreamState?.completeBuffer ? null : this.remoteStreamState?.sessionId ?? null
  }

  /** Read only, sampled by visible streaming views. No new worklet messages. */
  getStreamingDiagnosticsState() {
    const native = this.isNativeExclusiveMode()
    const current = native ? null : this.remoteStreamState
    const next = native ? null : this.nextRemoteStream?.state
    return {
      sessionId: native ? this.nativeRemoteProgress?.diagnosticsSessionId ?? null : this.getRemoteStreamSessionId(),
      nextSessionId: next && !next.completeBuffer ? next.sessionId : null,
      path: this.currentBufferTrackPath,
      position: this.currentTime,
      duration: this.duration,
      state: this.playbackState,
      start: current ? current.startFrame / current.sampleRate : null,
      bufferedEnd: this.getRemoteBufferedSeconds(),
      completeLocalBuffer: !native && !!(this.audioBuffer || current?.completeBuffer) && !current?.transport,
      transport: current?.transport === 'stratum-proof' || (native && this.nativeRemoteProgress?.transport === 'stratum-proof')
        ? 'stratum' as const : null,
      quality: this.getRemotePlaybackQuality()
    }
  }

  isNormalizationApproximate(): boolean {
    return this.normalizationApproximate
  }

  getDiagnosticsSnapshot(): {
    playbackOutputMode: PlaybackOutputMode
    bitPerfectActive: boolean
    hasContext: boolean
    hasAudioBuffer: boolean
    hasNextBuffer: boolean
    currentBufferTrackPath: string | null
    nextBufferTrackPath: string | null
    currentBufferBytes: number
    nextBufferBytes: number
    totalBufferBytes: number
    nativeNextTrackBuffered: boolean
    gaplessScheduled: boolean
    gaplessTargetDeltaSeconds: number | null
    remoteStreamActive: boolean
    remoteStreamSessionId: number | null
    remoteStreamSourceType: string | null
    remoteBufferedSeconds: number
    remoteBufferedFrames: number
    remoteAnalyzedFrames: number
    parallaxSinkActive: boolean
    parallaxSinkStreamId: string | null
    parallaxSinkBufferedFrames: number
    parallaxSinkUnderruns: number
    normalizationApproximate: boolean
    visualizerConsumerCount: number
    activeVisualizerScopes: ScopeKind[]
    activeMiniVisualizerModes: Array<'spectrum' | 'oscilloscope'>
    pendingOscilloscopeChunks: number
    pendingSpectrumChunks: number
    pendingFullscreenSpectrumChunks: number
    pendingSpectrogramChunks: number
    pendingVectorscopeChunks: number
    pendingVUMeterChunks: number
    pendingLUFSMeterChunks: number
    pendingWaveformChunks: number
    pendingMiniVisualizerChunks: number
    pendingVisualizerChunksTotal: number
  } {
    const currentBufferBytes = this.getDecodedAudioBufferBytes(this.audioBuffer)
    const nextBufferBytes = this.getDecodedAudioBufferBytes(this.nextBuffer)
    const activeVisualizerScopes = SCOPE_KINDS.filter((scope) => this.hasVisualizerDemand(scope))
    const activeMiniVisualizerModes: Array<'spectrum' | 'oscilloscope'> = []
    if (this.hasMiniVisualizerDemand('spectrum')) {
      activeMiniVisualizerModes.push('spectrum')
    }
    if (this.hasMiniVisualizerDemand('oscilloscope')) {
      activeMiniVisualizerModes.push('oscilloscope')
    }
    const gaplessTargetDeltaSeconds = this.context && this.scheduledEndTime > 0
      ? Math.max(0, this.scheduledEndTime - this.context.currentTime)
      : null
    const pendingVisualizerChunksTotal =
      this.pendingOscilloscopeSamples.length +
      this.pendingSpectrumSamples.length +
      this.pendingFullscreenSpectrumSamples.length +
      this.pendingSpectrogramSamples.length +
      this.pendingVectorscopeSamples.length +
      this.pendingVUMeterSamples.length +
      this.pendingLUFSMeterSamples.length +
      this.pendingWaveformSamples.length +
      this.pendingMiniVisualizerChunks.length

    return {
      playbackOutputMode: this.playbackOutputMode,
      bitPerfectActive: this.isBitPerfectActive(),
      hasContext: this.context !== null,
      hasAudioBuffer: this.audioBuffer !== null,
      hasNextBuffer: this.nextBuffer !== null,
      currentBufferTrackPath: this.currentBufferTrackPath,
      nextBufferTrackPath: this.nextBufferTrackPath,
      currentBufferBytes,
      nextBufferBytes,
      totalBufferBytes: currentBufferBytes + nextBufferBytes,
      nativeNextTrackBuffered: this.nativeNextTrackBuffered,
      gaplessScheduled: this.nextSourceNode !== null || this.nativeNextTrackBuffered,
      gaplessTargetDeltaSeconds,
      remoteStreamActive: this.remoteStreamState !== null,
      remoteStreamSessionId: this.remoteStreamState?.sessionId ?? null,
      remoteStreamSourceType: this.remoteStreamState?.sourceType ?? null,
      remoteBufferedSeconds: this.getRemoteBufferedSeconds(),
      remoteBufferedFrames: this.remoteStreamState?.bufferedFrames ?? 0,
      remoteAnalyzedFrames: this.remoteStreamState?.analyzedFrames ?? 0,
      parallaxSinkActive: this.parallaxSinkState !== null,
      parallaxSinkStreamId: this.parallaxSinkState?.streamId ?? null,
      parallaxSinkBufferedFrames: this.parallaxSinkState?.bufferedFrames ?? 0,
      parallaxSinkUnderruns: this.parallaxSinkState?.underruns ?? 0,
      normalizationApproximate: this.normalizationApproximate,
      visualizerConsumerCount: this.visualizerConsumerDemand.size,
      activeVisualizerScopes,
      activeMiniVisualizerModes,
      pendingOscilloscopeChunks: this.pendingOscilloscopeSamples.length,
      pendingSpectrumChunks: this.pendingSpectrumSamples.length,
      pendingFullscreenSpectrumChunks: this.pendingFullscreenSpectrumSamples.length,
      pendingSpectrogramChunks: this.pendingSpectrogramSamples.length,
      pendingVectorscopeChunks: this.pendingVectorscopeSamples.length,
      pendingVUMeterChunks: this.pendingVUMeterSamples.length,
      pendingLUFSMeterChunks: this.pendingLUFSMeterSamples.length,
      pendingWaveformChunks: this.pendingWaveformSamples.length,
      pendingMiniVisualizerChunks: this.pendingMiniVisualizerChunks.length,
      pendingVisualizerChunksTotal
    }
  }

  /**
   * Returns the actual Standard-mode AudioContext rate so native decoding
   * performs the same resampling decodeAudioData would have performed.
   */
  async getStandardDecodeSampleRate(): Promise<number> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Standard decoding is unavailable while native-exclusive output is active.')
    }
    await this.initContext()
    if (this.isNativeExclusiveMode()) {
      throw new Error('Standard decoding is unavailable while native-exclusive output is active.')
    }
    if (!this.context) throw new Error('AudioContext not initialized')
    return this.context.sampleRate
  }

  // Get actual sample rate from AudioContext (for native DSP sync)
  getSampleRate(): number {
    if (this.isNativeExclusiveMode()) {
      return this.nativeSnapshot?.outputStatus.processing.targetSampleRate
        ?? this.nativeSnapshot?.sampleRate
        ?? 48000
    }
    return this.context?.sampleRate ?? 48000
  }

  // Get post-EQ analyser node for spectrum overlay
  getEQAnalyserNode(): AnalyserNode | null {
    if (this.isNativeExclusiveMode() || this.shouldBypassStandardAnalysisGraph()) {
      return null
    }
    return this.eqDisplayAnalyserNode ?? this.eqAnalyserNode
  }

  getOutputMaxChannelCount(): number | null {
    if (this.isNativeExclusiveMode()) {
      return this.nativeCapabilities.selectedDeviceMaxChannels ?? null
    }
    return this.context?.destination.maxChannelCount ?? null
  }

  async setAnalysisDelayMs(ms: number): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      this.analysisDelayMs = 0
      return
    }
    await this.initContext()
    const safeMs = Number.isFinite(ms) ? ms : 0
    const clampedMs = Math.max(0, Math.min(ANALYSIS_DELAY_MAX_MS, safeMs))
    this.analysisDelayMs = clampedMs

    this.syncAnalysisDelayNodes()
  }

  async runOutputDelayCalibration(inputDeviceId: string = ''): Promise<OutputDelayCalibrationResult> {
    if (this.isNativeExclusiveMode()) {
      return {
        ok: false,
        code: 'not-supported',
        message: BIT_PERFECT_UNSUPPORTED_MESSAGE
      }
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        ok: false,
        code: 'not-supported',
        message: 'Microphone calibration is not supported in this browser.'
      }
    }

    await this.initContext()
    if (!this.context) {
      return {
        ok: false,
        code: 'not-supported',
        message: 'Audio context is unavailable for calibration.'
      }
    }
    if (!this.workletLoaded) {
      return {
        ok: false,
        code: 'worklet-unavailable',
        message: 'Audio worklet is unavailable for calibration.'
      }
    }

    if (this.context.state === 'suspended') {
      await this.context.resume()
    }

    const normalizedInputDeviceId = inputDeviceId.trim()
    const selectedInputDeviceId = (
      normalizedInputDeviceId.length > 0 && normalizedInputDeviceId !== 'default'
    )
      ? normalizedInputDeviceId
      : null

    let stream: MediaStream
    try {
      const audioConstraints: MediaTrackConstraints = {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }

      if (selectedInputDeviceId) {
        audioConstraints.deviceId = { exact: selectedInputDeviceId }
      }

      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false
      })
    } catch (error) {
      const code = this.isLikelyPermissionDenied(error) ? 'mic-denied' : 'mic-unavailable'
      return {
        ok: false,
        code,
        message: code === 'mic-denied'
          ? 'Microphone permission was denied for calibration.'
          : 'Microphone is unavailable for calibration.'
      }
    }

    try {
      const audioTrack = stream.getAudioTracks()[0] ?? null
      const trackSettings = audioTrack?.getSettings?.()
      const rawInputLatencySeconds = (
        trackSettings as (MediaTrackSettings & { latency?: number }) | undefined
      )?.latency
      const inputLatencyMs = this.normalizeReportedLatencyMs(rawInputLatencySeconds)
      const outputLatencyMs = this.normalizeReportedLatencyMs(this.context.outputLatency)
      const baseLatencyMs = this.normalizeReportedLatencyMs(this.context.baseLatency)

      const micSource = this.context.createMediaStreamSource(stream)
      const toneSignal = this.createCalibrationToneSignal()
      const successfulPasses: Array<{ roundTripMs: number; confidence: number }> = []
      let lastFailure: OutputDelayCalibrationResult = {
        ok: false,
        code: 'low-confidence',
        message: 'Could not detect a reliable calibration response.'
      }

      for (let passIndex = 0; passIndex < CALIBRATION_PASSES; passIndex++) {
        const passResult = await this.runSingleCalibrationPass(micSource, toneSignal)
        if (passResult.ok) {
          successfulPasses.push({
            roundTripMs: passResult.roundTripMs,
            confidence: passResult.confidence
          })
        } else {
          lastFailure = passResult
          if (passResult.code === 'mic-denied' || passResult.code === 'mic-unavailable') {
            break
          }
        }

        if (passIndex < CALIBRATION_PASSES - 1) {
          await this.sleep(120)
        }
      }

      try {
        micSource.disconnect()
      } catch {
        // Ignore disconnect failures during calibration cleanup.
      }

      if (successfulPasses.length < CALIBRATION_MIN_SUCCESSFUL_PASSES) {
        return lastFailure
      }

      const roundTrips = successfulPasses
        .map((entry) => entry.roundTripMs)
        .sort((a, b) => a - b)
      const medianRoundTrip = roundTrips[Math.floor(roundTrips.length / 2)]
      const averageConfidence = successfulPasses.reduce((sum, entry) => sum + entry.confidence, 0) / successfulPasses.length
      const quantizedRoundTrip = Math.round(medianRoundTrip / 5) * 5
      const minRoundTrip = roundTrips[0]
      const maxRoundTrip = roundTrips[roundTrips.length - 1]
      const roundTripSpreadMs = maxRoundTrip - minRoundTrip
      const nearUpperBound = quantizedRoundTrip >= (CALIBRATION_RTT_MAX_MS - CALIBRATION_EDGE_LOCK_MARGIN_MS)

      if (
        nearUpperBound
        && (
          averageConfidence < CALIBRATION_EDGE_LOCK_MIN_CONFIDENCE
          && roundTripSpreadMs > CALIBRATION_EDGE_LOCK_MAX_SPREAD_MS
        )
      ) {
        return {
          ok: false,
          code: 'low-confidence',
          message: `Calibration locked near max RTT (${quantizedRoundTrip} ms) with weak confidence/spread. Try calibrating again at higher output volume or quieter conditions.`
        }
      }

      return {
        ok: true,
        roundTripMs: Math.max(0, Math.min(CALIBRATION_RTT_MAX_MS, quantizedRoundTrip)),
        confidence: Math.round(averageConfidence * 1000) / 1000,
        sampleRate: this.context.sampleRate,
        inputLatencyMs,
        outputLatencyMs,
        baseLatencyMs
      }
    } catch (error) {
      console.error('Output delay calibration failed:', error)
      return {
        ok: false,
        code: 'unknown',
        message: 'Calibration failed unexpectedly.'
      }
    } finally {
      stream.getTracks().forEach((track) => track.stop())
    }
  }

  /**
   * Differential dual-output BT latency calibration.
   *
   * Plays staggered chirps through reference and BT outputs into a single mic.
   * Mic latency cancels algebraically when comparing per-fire offsets.
   */
  async runDifferentialCalibration(
    btDeviceId: string,
    referenceDeviceId: string = '',
    inputDeviceId: string = ''
  ): Promise<DifferentialCalibrationResult> {
    if (this.isNativeExclusiveMode()) {
      return {
        ok: false,
        code: 'not-supported',
        message: BIT_PERFECT_UNSUPPORTED_MESSAGE
      }
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        ok: false,
        code: 'not-supported',
        message: 'Microphone calibration is not supported in this browser.'
      }
    }

    let supportProbe: AudioContext | null = null
    try {
      supportProbe = new AudioContext()
      if (!('setSinkId' in supportProbe)) {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Differential calibration requires setSinkId support in this browser.'
        }
      }
    } catch {
      return {
        ok: false,
        code: 'not-supported',
        message: 'Differential calibration is not supported in this environment.'
      }
    } finally {
      if (supportProbe) {
        try {
          await supportProbe.close()
        } catch {
          // Ignore probe cleanup failures.
        }
      }
    }

    const normalizedBtDeviceId = btDeviceId.trim()
    const normalizedReferenceDeviceId = referenceDeviceId.trim()
    const normalizedInputDeviceId = inputDeviceId.trim()

    let stream: MediaStream
    try {
      const audioConstraints: MediaTrackConstraints = {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }

      if (normalizedInputDeviceId.length > 0 && normalizedInputDeviceId !== 'default') {
        audioConstraints.deviceId = { exact: normalizedInputDeviceId }
      }

      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false
      })
    } catch (error) {
      const code = this.isLikelyPermissionDenied(error) ? 'mic-denied' : 'mic-unavailable'
      return {
        ok: false,
        code,
        message: code === 'mic-denied'
          ? 'Microphone permission was denied for differential calibration.'
          : 'Microphone is unavailable for differential calibration.'
      }
    }

    let btContext: AudioContext | null = null
    let refContext: AudioContext | null = null
    let btWarmupSource: AudioBufferSourceNode | null = null

    try {
      btContext = new AudioContext()
      refContext = new AudioContext()

      const setSinkId = (ctx: AudioContext, sinkId: string): Promise<void> => {
        return (ctx as AudioContext & { setSinkId: (id: string) => Promise<void> }).setSinkId(sinkId)
      }

      try {
        await setSinkId(
          btContext,
          normalizedBtDeviceId.length > 0 && normalizedBtDeviceId !== 'default'
            ? normalizedBtDeviceId
            : ''
        )
      } catch {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Could not route Bluetooth output for differential calibration.'
        }
      }
      const btSinkId = (btContext as AudioContext & { sinkId?: unknown }).sinkId
      if (
        normalizedBtDeviceId.length > 0
        && normalizedBtDeviceId !== 'default'
        && typeof btSinkId === 'string'
        && btSinkId.length > 0
        && btSinkId !== normalizedBtDeviceId
      ) {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Bluetooth output routing did not apply to the selected device.'
        }
      }

      try {
        await setSinkId(
          refContext,
          normalizedReferenceDeviceId.length > 0 && normalizedReferenceDeviceId !== 'default'
            ? normalizedReferenceDeviceId
            : ''
        )
      } catch {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Could not route reference output for differential calibration.'
        }
      }
      const refSinkId = (refContext as AudioContext & { sinkId?: unknown }).sinkId
      if (
        normalizedReferenceDeviceId.length > 0
        && normalizedReferenceDeviceId !== 'default'
        && typeof refSinkId === 'string'
        && refSinkId.length > 0
        && refSinkId !== normalizedReferenceDeviceId
      ) {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Reference output routing did not apply to the selected device.'
        }
      }

      await btContext.resume()
      await refContext.resume()
      if (btContext.state !== 'running' || refContext.state !== 'running') {
        return {
          ok: false,
          code: 'not-supported',
          message: 'Audio outputs are not active for differential calibration.'
        }
      }

      try {
        const warmupBuffer = btContext.createBuffer(
          1,
          Math.max(1, Math.round(btContext.sampleRate * 0.25)),
          btContext.sampleRate
        )
        btWarmupSource = btContext.createBufferSource()
        btWarmupSource.buffer = warmupBuffer
        btWarmupSource.loop = true
        btWarmupSource.connect(btContext.destination)
        btWarmupSource.start()
      } catch (error) {
        console.warn('Failed to start differential Bluetooth warmup audio:', error)
      }

      try {
        await btContext.audioWorklet.addModule('./oscilloscope-worklet.js')
      } catch {
        return {
          ok: false,
          code: 'worklet-unavailable',
          message: 'Audio worklet is unavailable for differential calibration.'
        }
      }

      const captureRate = btContext.sampleRate
      const btTone = this.createCalibrationToneSignalForContext(btContext, {
        startFreqHz: DIFFERENTIAL_START_FREQ_HZ,
        endFreqHz: DIFFERENTIAL_END_FREQ_HZ
      })
      const refTone = this.createCalibrationToneSignalForContext(refContext, {
        startFreqHz: DIFFERENTIAL_START_FREQ_HZ,
        endFreqHz: DIFFERENTIAL_END_FREQ_HZ
      })

      // Preview only on reference output so users can confirm routing before the measurement run.
      const referencePreviewSource = refContext.createBufferSource()
      referencePreviewSource.buffer = refTone.buffer
      const referencePreviewGain = refContext.createGain()
      referencePreviewGain.gain.value = CALIBRATION_OUTPUT_GAIN
      referencePreviewSource.connect(referencePreviewGain)
      referencePreviewGain.connect(refContext.destination)
      referencePreviewSource.start(refContext.currentTime + (DIFFERENTIAL_REFERENCE_PREVIEW_DELAY_MS / 1000))

      await this.sleep(
        DIFFERENTIAL_REFERENCE_PREVIEW_DELAY_MS
        + Math.round(CALIBRATION_CHIRP_DURATION_SEC * 1000)
        + DIFFERENTIAL_REFERENCE_PREVIEW_TAIL_MS
      )

      const captureNode = new AudioWorkletNode(btContext, 'calibration-capture-processor')
      const captureSink = btContext.createGain()
      captureSink.gain.value = 0
      captureSink.connect(btContext.destination)

      const micSource = btContext.createMediaStreamSource(stream)
      micSource.connect(captureNode)
      captureNode.connect(captureSink)

      const captureChunks: Float32Array[] = []
      captureNode.port.onmessage = (event: MessageEvent<{ samples?: Float32Array }>) => {
        const samples = event.data?.samples
        if (!samples || samples.length === 0) return
        captureChunks.push(new Float32Array(samples))
      }

      const minScheduleGuardSec = 0.08
      const headroomSec = DIFFERENTIAL_SCHEDULE_HEADROOM_MS / 1000
      const staggerSec = DIFFERENTIAL_STAGGER_MS / 1000
      const captureStartContextTime = btContext.currentTime

      // Primary schedule path: use each context's own timeline to avoid cross-context drift bugs.
      let refFireAt = refContext.currentTime + headroomSec
      let wiredFireInBtContext = btContext.currentTime + headroomSec
      let btFireAt = btContext.currentTime + headroomSec + staggerSec

      // Optional refinement via getOutputTimestamp mapping. If mapping looks invalid,
      // keep the timeline-local schedule above.
      const btClock = this.getContextClockSnapshot(btContext)
      const refClock = this.getContextClockSnapshot(refContext)
      const scheduleWallNowMs = performance.now()
      const wiredWallFireMs = scheduleWallNowMs + DIFFERENTIAL_SCHEDULE_HEADROOM_MS
      const mappedRefFireAt = refClock.contextTime + ((wiredWallFireMs - refClock.performanceTime) / 1000)
      const mappedWiredFireInBtContext = btClock.contextTime + ((wiredWallFireMs - btClock.performanceTime) / 1000)
      const mappedBtFireAt = mappedWiredFireInBtContext + staggerSec
      const mappedTimesAreUsable = (
        Number.isFinite(mappedRefFireAt)
        && Number.isFinite(mappedWiredFireInBtContext)
        && Number.isFinite(mappedBtFireAt)
        && mappedRefFireAt >= (refContext.currentTime + minScheduleGuardSec)
        && mappedBtFireAt >= (btContext.currentTime + minScheduleGuardSec)
      )
      if (mappedTimesAreUsable) {
        refFireAt = mappedRefFireAt
        wiredFireInBtContext = mappedWiredFireInBtContext
        btFireAt = mappedBtFireAt
      }

      refFireAt = Math.max(refFireAt, refContext.currentTime + minScheduleGuardSec)
      wiredFireInBtContext = Math.max(wiredFireInBtContext, btContext.currentTime + minScheduleGuardSec)
      btFireAt = Math.max(
        btFireAt,
        btContext.currentTime + minScheduleGuardSec + staggerSec,
        wiredFireInBtContext + staggerSec
      )

      const captureLeadInSamples = Math.max(
        0,
        Math.round((wiredFireInBtContext - captureStartContextTime) * captureRate)
      )
      const staggerSamples = Math.max(
        0,
        Math.round((DIFFERENTIAL_STAGGER_MS / 1000) * captureRate)
      )

      const refSource = refContext.createBufferSource()
      refSource.buffer = refTone.buffer
      const refGain = refContext.createGain()
      refGain.gain.value = CALIBRATION_OUTPUT_GAIN
      refSource.connect(refGain)
      refGain.connect(refContext.destination)

      const btSource = btContext.createBufferSource()
      btSource.buffer = btTone.buffer
      const btGain = btContext.createGain()
      btGain.gain.value = Math.min(1, CALIBRATION_OUTPUT_GAIN * DIFFERENTIAL_BT_GAIN_MULTIPLIER)
      btSource.connect(btGain)
      btGain.connect(btContext.destination)

      refSource.start(refFireAt)
      btSource.start(btFireAt)

      const captureDurationMs = (
        DIFFERENTIAL_SCHEDULE_HEADROOM_MS
        + DIFFERENTIAL_STAGGER_MS
        + DIFFERENTIAL_BT_SEARCH_WINDOW_MS
        + 450
      )
      await this.sleep(captureDurationMs)

      const capturedSignal = this.combineFloat32Chunks(captureChunks)
      if (capturedSignal.length === 0) {
        return {
          ok: false,
          code: 'timeout',
          message: 'No microphone signal was captured during differential calibration.'
        }
      }

      const estimate = this.estimateDifferentialDelay(
        capturedSignal,
        captureRate,
        btTone.referenceSequence,
        captureLeadInSamples,
        staggerSamples
      )
      if (!estimate) {
        return {
          ok: false,
          code: 'low-confidence',
          message: 'Could not find both differential chirp arrivals. Ensure both outputs are audible to the mic and retry.'
        }
      }

      const refOutputLatencyMs = (
        (this.normalizeReportedLatencyMs(refContext.outputLatency) ?? 0)
        + (this.normalizeReportedLatencyMs(refContext.baseLatency) ?? 0)
      )
      const knownRefOutputLatencyMs = refOutputLatencyMs > 0
        ? refOutputLatencyMs
        : DIFFERENTIAL_WIRED_FALLBACK_LATENCY_MS

      const btOutputLatencyMs = Math.max(
        0,
        (((estimate.offsetBtSamples - estimate.offsetWiredSamples) / captureRate) * 1000)
          + knownRefOutputLatencyMs
      )

      const impliedMicAndPropagationMs = (
        ((estimate.offsetWiredSamples / captureRate) * 1000)
        - knownRefOutputLatencyMs
      )
      const propagationBiasWarning = impliedMicAndPropagationMs > 60

      return {
        ok: true,
        btOutputLatencyMs,
        refOutputLatencyMs: knownRefOutputLatencyMs,
        propagationBiasWarning,
        confidence: Math.max(0, Math.min(1, estimate.confidence)),
        sampleRate: captureRate
      }
    } catch (error) {
      console.error('Differential output delay calibration failed:', error)
      return {
        ok: false,
        code: 'unknown',
        message: 'Differential calibration failed unexpectedly.'
      }
    } finally {
      if (btWarmupSource) {
        try {
          btWarmupSource.stop()
        } catch {
          // Ignore warmup stop failures.
        }
        try {
          btWarmupSource.disconnect()
        } catch {
          // Ignore warmup disconnect failures.
        }
      }
      stream.getTracks().forEach((track) => track.stop())
      if (btContext) {
        try {
          await btContext.close()
        } catch {
          // Ignore context close failures.
        }
      }
      if (refContext) {
        try {
          await refContext.close()
        } catch {
          // Ignore context close failures.
        }
      }
    }
  }

  private async runSingleCalibrationPass(
    micSource: MediaStreamAudioSourceNode,
    toneSignal: CalibrationToneSignal
  ): Promise<OutputDelayCalibrationPassResult> {
    if (!this.context || !this.workletLoaded) {
      return {
        ok: false,
        code: 'worklet-unavailable',
        message: 'Calibration processor is unavailable.'
      }
    }

    const captureNode = new AudioWorkletNode(this.context, 'calibration-capture-processor')
    const captureSink = this.context.createGain()
    captureSink.gain.value = 0

    const playbackGain = this.context.createGain()
    playbackGain.gain.value = CALIBRATION_OUTPUT_GAIN

    const playbackSource = this.context.createBufferSource()
    playbackSource.buffer = toneSignal.buffer

    const captureChunks: Float32Array[] = []
    captureNode.port.onmessage = (event: MessageEvent<{ samples?: Float32Array }>) => {
      const samples = event.data?.samples
      if (!samples || samples.length === 0) return
      captureChunks.push(new Float32Array(samples))
    }

    try {
      micSource.connect(captureNode)
      captureNode.connect(captureSink)
      captureSink.connect(this.context.destination)

      playbackSource.connect(playbackGain)
      playbackGain.connect(this.context.destination)

      const toneStartAt = this.context.currentTime + 0.05
      playbackSource.start(toneStartAt)

      await this.sleep(CALIBRATION_CAPTURE_WINDOW_SEC * 1000)

      const capturedSignal = this.combineFloat32Chunks(captureChunks)
      if (capturedSignal.length === 0) {
        return {
          ok: false,
          code: 'timeout',
          message: 'No microphone signal was captured during calibration.'
        }
      }

      const estimate = this.estimateDelayFromCapture(
        capturedSignal,
        this.context.sampleRate,
        toneSignal.referenceSequence,
        toneSignal.leadInSamples
      )

      if (!estimate
        || estimate.correlation < CALIBRATION_MIN_CORRELATION
        || estimate.confidence < CALIBRATION_MIN_CONFIDENCE
      ) {
        const correlation = estimate ? Math.round(estimate.correlation * 100) / 100 : null
        const peakRatio = estimate ? Math.round(estimate.peakRatio * 100) / 100 : null
        return {
          ok: false,
          code: 'low-confidence',
          message: `Calibration signal was too noisy (corr ${correlation ?? 'n/a'}, peak ${peakRatio ?? 'n/a'}). Try raising output volume, moving mic closer, and selecting a specific calibration input.`
        }
      }

      return {
        ok: true,
        roundTripMs: estimate.roundTripMs,
        confidence: estimate.confidence
      }
    } finally {
      captureNode.port.onmessage = null
      try {
        micSource.disconnect(captureNode)
      } catch {
        // Ignore cleanup disconnect failures.
      }
      try {
        playbackSource.stop()
      } catch {
        // Ignore stop errors if already stopped.
      }
      try {
        playbackSource.disconnect()
      } catch {
        // Ignore cleanup disconnect failures.
      }
      try {
        playbackGain.disconnect()
      } catch {
        // Ignore cleanup disconnect failures.
      }
      try {
        captureNode.disconnect()
      } catch {
        // Ignore cleanup disconnect failures.
      }
      try {
        captureSink.disconnect()
      } catch {
        // Ignore cleanup disconnect failures.
      }
    }
  }

  private createCalibrationToneSignal(): CalibrationToneSignal {
    if (!this.context) {
      throw new Error('AudioContext not initialized')
    }

    const sampleRate = this.context.sampleRate
    const burst = this.createChirpBurst(sampleRate)
    const burstSamples = burst.length
    const gapSamples = Math.max(0, Math.round(CALIBRATION_GAP_SEC * sampleRate))
    const leadInSamples = Math.max(0, Math.round(CALIBRATION_LEAD_IN_SEC * sampleRate))
    const totalSamples = leadInSamples
      + (burstSamples * CALIBRATION_BURST_COUNT)
      + (gapSamples * Math.max(0, CALIBRATION_BURST_COUNT - 1))

    const sequence = new Float32Array(totalSamples)
    let writeIndex = leadInSamples

    for (let burstIndex = 0; burstIndex < CALIBRATION_BURST_COUNT; burstIndex++) {
      const weight = CALIBRATION_BURST_WEIGHTS[burstIndex] ?? (burstIndex % 2 === 0 ? 1 : -1)
      for (let sampleIndex = 0; sampleIndex < burst.length; sampleIndex++) {
        sequence[writeIndex + sampleIndex] = burst[sampleIndex] * weight
      }
      writeIndex += burstSamples
      if (burstIndex < CALIBRATION_BURST_COUNT - 1) {
        writeIndex += gapSamples
      }
    }

    const buffer = this.context.createBuffer(1, totalSamples, sampleRate)
    buffer.copyToChannel(sequence, 0)

    return {
      buffer,
      referenceSequence: sequence,
      leadInSamples
    }
  }

  private createCalibrationToneSignalForContext(
    ctx: AudioContext,
    options: { startFreqHz?: number; endFreqHz?: number } = {}
  ): CalibrationToneSignal {
    const sampleRate = ctx.sampleRate
    const burst = this.createChirpBurst(
      sampleRate,
      options.startFreqHz ?? CALIBRATION_START_FREQ_HZ,
      options.endFreqHz ?? CALIBRATION_END_FREQ_HZ
    )
    const burstSamples = burst.length
    const gapSamples = Math.max(0, Math.round(CALIBRATION_GAP_SEC * sampleRate))
    const leadInSamples = Math.max(0, Math.round(CALIBRATION_LEAD_IN_SEC * sampleRate))
    const totalSamples = leadInSamples
      + (burstSamples * CALIBRATION_BURST_COUNT)
      + (gapSamples * Math.max(0, CALIBRATION_BURST_COUNT - 1))

    const sequence = new Float32Array(totalSamples)
    let writeIndex = leadInSamples

    for (let burstIndex = 0; burstIndex < CALIBRATION_BURST_COUNT; burstIndex++) {
      const weight = CALIBRATION_BURST_WEIGHTS[burstIndex] ?? (burstIndex % 2 === 0 ? 1 : -1)
      for (let sampleIndex = 0; sampleIndex < burst.length; sampleIndex++) {
        sequence[writeIndex + sampleIndex] = burst[sampleIndex] * weight
      }
      writeIndex += burstSamples
      if (burstIndex < CALIBRATION_BURST_COUNT - 1) {
        writeIndex += gapSamples
      }
    }

    const buffer = ctx.createBuffer(1, totalSamples, sampleRate)
    buffer.copyToChannel(sequence, 0)
    return {
      buffer,
      referenceSequence: sequence,
      leadInSamples
    }
  }

  private createChirpBurst(
    sampleRate: number,
    startFreqHz: number = CALIBRATION_START_FREQ_HZ,
    endFreqHz: number = CALIBRATION_END_FREQ_HZ
  ): Float32Array {
    const burstSamples = Math.max(256, Math.round(CALIBRATION_CHIRP_DURATION_SEC * sampleRate))
    const chirp = new Float32Array(burstSamples)
    const safeStartFreqHz = Math.max(80, startFreqHz)
    const safeEndFreqHz = Math.max(safeStartFreqHz + 10, endFreqHz)
    const frequencyRatio = safeEndFreqHz / safeStartFreqHz
    let phase = 0

    for (let i = 0; i < burstSamples; i++) {
      const t = burstSamples > 1 ? i / (burstSamples - 1) : 0
      const frequency = safeStartFreqHz * Math.pow(frequencyRatio, t)
      phase += (2 * Math.PI * frequency) / sampleRate
      const window = 0.5 - (0.5 * Math.cos(2 * Math.PI * t))
      chirp[i] = Math.sin(phase) * window
    }

    return chirp
  }

  private estimateDelayFromCapture(
    capturedSignal: Float32Array,
    sampleRate: number,
    referenceSequence: Float32Array,
    leadInSamples: number
  ): { roundTripMs: number; correlation: number; peakRatio: number; confidence: number } | null {
    const processedCapture = this.preprocessCalibrationSignal(capturedSignal, sampleRate)
    const processedReference = this.preprocessCalibrationSignal(referenceSequence, sampleRate)
    const reducedCapture = this.downsampleForCorrelation(processedCapture, CALIBRATION_DOWNSAMPLE_FACTOR)
    const reducedReference = this.downsampleForCorrelation(processedReference, CALIBRATION_DOWNSAMPLE_FACTOR)
    if (reducedCapture.length <= reducedReference.length || reducedReference.length < 16) {
      return null
    }

    const reducedRate = sampleRate / CALIBRATION_DOWNSAMPLE_FACTOR
    const leadInReduced = Math.max(0, Math.floor(leadInSamples / CALIBRATION_DOWNSAMPLE_FACTOR))
    const maxDelaySamples = Math.floor((CALIBRATION_RTT_MAX_MS / 1000) * reducedRate)
    const preRollSamples = Math.floor(CALIBRATION_PRE_ROLL_SEC * reducedRate)
    const tailSamples = Math.floor(CALIBRATION_SEARCH_TAIL_SEC * reducedRate)
    const peakSeparationSamples = Math.max(1, Math.floor(CALIBRATION_PEAK_SEPARATION_SEC * reducedRate))

    const searchStart = Math.max(0, leadInReduced - preRollSamples)
    const maxSearchIndex = reducedCapture.length - reducedReference.length
    const searchEnd = Math.min(maxSearchIndex, leadInReduced + maxDelaySamples + tailSamples)
    if (searchEnd <= searchStart) {
      return null
    }

    let referenceEnergy = 0
    for (let i = 0; i < reducedReference.length; i++) {
      const value = reducedReference[i]
      referenceEnergy += value * value
    }
    if (referenceEnergy <= 1e-12) {
      return null
    }

    const searchLength = searchEnd - searchStart + 1
    const correlations = new Float32Array(searchLength)
    const segmentEnergies = new Float32Array(searchLength)
    let bestCorrelation = Number.NEGATIVE_INFINITY
    let bestIndex = -1
    let maxSegmentEnergy = 0

    for (let startIndex = searchStart; startIndex <= searchEnd; startIndex++) {
      let dot = 0
      let segmentEnergy = 0
      for (let i = 0; i < reducedReference.length; i++) {
        const captured = reducedCapture[startIndex + i]
        const reference = reducedReference[i]
        dot += captured * reference
        segmentEnergy += captured * captured
      }

      const correlationIndex = startIndex - searchStart
      segmentEnergies[correlationIndex] = segmentEnergy
      if (segmentEnergy > maxSegmentEnergy) {
        maxSegmentEnergy = segmentEnergy
      }
      if (segmentEnergy <= 1e-12) {
        correlations[correlationIndex] = Number.NEGATIVE_INFINITY
        continue
      }
      const correlation = dot / Math.sqrt(segmentEnergy * referenceEnergy)
      correlations[correlationIndex] = correlation
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation
        bestIndex = startIndex
      }
    }

    if (!Number.isFinite(bestCorrelation) || bestIndex < 0) {
      return null
    }
    const globalBestCorrelation = bestCorrelation

    const directPathEnergyThreshold = maxSegmentEnergy * CALIBRATION_MIN_RELATIVE_SEGMENT_ENERGY
    const bestHighEnergy = this.findBestHighEnergyCorrelationIndex(
      correlations,
      segmentEnergies,
      searchStart,
      directPathEnergyThreshold
    )
    if (bestHighEnergy) {
      bestIndex = bestHighEnergy.index
      bestCorrelation = bestHighEnergy.correlation
    }

    // Prefer the earliest strong candidate near the best-correlation solution.
    const directPathCorrelationThreshold = Math.max(
      CALIBRATION_MIN_CORRELATION,
      bestCorrelation * CALIBRATION_DIRECT_PATH_RELATIVE_THRESHOLD
    )
    const selectedPeak = this.selectDirectPathCandidate(
      correlations,
      segmentEnergies,
      searchStart,
      directPathCorrelationThreshold,
      directPathEnergyThreshold,
      peakSeparationSamples
    )
    let selectedIndex = selectedPeak?.index ?? bestIndex
    let selectedCorrelation = selectedPeak?.correlation ?? bestCorrelation
    const aliasAdjustedPeak = this.resolveBurstPeriodAliasCandidate(
      correlations,
      segmentEnergies,
      searchStart,
      selectedIndex,
      reducedRate,
      peakSeparationSamples
    )
    if (aliasAdjustedPeak) {
      selectedIndex = aliasAdjustedPeak.index
      selectedCorrelation = aliasAdjustedPeak.correlation
    }

    let secondBestCorrelation = Number.NEGATIVE_INFINITY
    for (let i = 0; i < correlations.length; i++) {
      const startIndex = searchStart + i
      if (Math.abs(startIndex - selectedIndex) <= peakSeparationSamples) {
        continue
      }

      const correlation = correlations[i]
      if (correlation > secondBestCorrelation) {
        secondBestCorrelation = correlation
      }
    }

    const offsetReducedSamples = selectedIndex - leadInReduced
    const roundTripSamples = offsetReducedSamples * CALIBRATION_DOWNSAMPLE_FACTOR
    const estimatedRoundTripMs = (roundTripSamples / sampleRate) * 1000
    if (!Number.isFinite(estimatedRoundTripMs) || estimatedRoundTripMs < 0) {
      return null
    }
    if (estimatedRoundTripMs > (CALIBRATION_RTT_MAX_MS + CALIBRATION_ROUNDTRIP_OVERSHOOT_TOLERANCE_MS)) {
      return null
    }
    const roundTripMs = Math.max(0, Math.min(CALIBRATION_RTT_MAX_MS, estimatedRoundTripMs))

    const secondPeakFloor = Number.isFinite(secondBestCorrelation)
      ? Math.max(0.01, secondBestCorrelation)
      : Math.max(0.01, selectedCorrelation * 0.85)
    const peakRatio = selectedCorrelation / secondPeakFloor
    const selectedVsGlobalPeak = selectedCorrelation / Math.max(0.01, globalBestCorrelation)
    const normalizedCorrelation = Math.max(0, Math.min(1, selectedCorrelation))
    const normalizedSelectedVsGlobalPeak = Math.max(0, Math.min(1, selectedVsGlobalPeak))
    const normalizedPeakRatio = Math.max(0, Math.min(1, (peakRatio - CALIBRATION_MIN_PEAK_RATIO) / (1.35 - CALIBRATION_MIN_PEAK_RATIO)))
    const prominence = Number.isFinite(secondBestCorrelation)
      ? Math.max(0, selectedCorrelation - secondBestCorrelation)
      : selectedCorrelation
    const normalizedProminence = Math.max(0, Math.min(1, prominence / 0.45))
    let confidence = Math.max(0, Math.min(1, (
      (normalizedCorrelation * 0.45)
      + (normalizedSelectedVsGlobalPeak * 0.35)
      + (normalizedPeakRatio * 0.12)
      + (normalizedProminence * 0.08)
    )))
    if (estimatedRoundTripMs > CALIBRATION_RTT_MAX_MS) {
      confidence *= 0.7
    }

    return {
      roundTripMs,
      correlation: selectedCorrelation,
      peakRatio,
      confidence
    }
  }

  private estimateDifferentialDelay(
    capturedSignal: Float32Array,
    sampleRate: number,
    referenceSequence: Float32Array,
    captureLeadInSamples: number,
    staggerSamples: number
  ): { offsetWiredSamples: number; offsetBtSamples: number; confidence: number } | null {
    const processedCapture = this.preprocessCalibrationSignal(capturedSignal, sampleRate)
    const processedReference = this.preprocessCalibrationSignal(referenceSequence, sampleRate)
    const reducedCapture = this.downsampleForCorrelation(processedCapture, CALIBRATION_DOWNSAMPLE_FACTOR)
    const reducedReference = this.downsampleForCorrelation(processedReference, CALIBRATION_DOWNSAMPLE_FACTOR)

    if (reducedCapture.length <= reducedReference.length || reducedReference.length < 16) {
      return null
    }

    const reducedRate = sampleRate / CALIBRATION_DOWNSAMPLE_FACTOR
    const templateLength = reducedReference.length
    let referenceEnergy = 0
    for (let i = 0; i < templateLength; i++) {
      const value = reducedReference[i]
      referenceEnergy += value * value
    }
    if (referenceEnergy <= 1e-12) {
      return null
    }

    const leadInReduced = Math.max(0, Math.floor(captureLeadInSamples / CALIBRATION_DOWNSAMPLE_FACTOR))
    const staggerReduced = Math.max(0, Math.floor(staggerSamples / CALIBRATION_DOWNSAMPLE_FACTOR))
    const preRollReduced = Math.max(0, Math.floor((DIFFERENTIAL_SEARCH_PRE_ROLL_MS / 1000) * reducedRate))
    const minBtReduced = Math.max(1, Math.floor((DIFFERENTIAL_MIN_BT_LATENCY_MS / 1000) * reducedRate))
    const wiredWindowReduced = Math.max(1, Math.floor((DIFFERENTIAL_WIRED_SEARCH_WINDOW_MS / 1000) * reducedRate))
    const btWindowReduced = Math.max(1, Math.floor((DIFFERENTIAL_BT_SEARCH_WINDOW_MS / 1000) * reducedRate))

    const maxSearchIndex = reducedCapture.length - templateLength
    if (maxSearchIndex <= 0) {
      return null
    }

    const wiredSearchStart = Math.max(0, Math.min(maxSearchIndex, leadInReduced - preRollReduced))
    const wiredSearchEnd = Math.max(0, Math.min(maxSearchIndex, leadInReduced + wiredWindowReduced))
    const btSearchStart = Math.max(
      0,
      Math.min(maxSearchIndex, leadInReduced + staggerReduced + minBtReduced - preRollReduced)
    )
    const btSearchEnd = Math.max(0, Math.min(maxSearchIndex, leadInReduced + staggerReduced + btWindowReduced))

    if (wiredSearchEnd <= wiredSearchStart || btSearchEnd <= btSearchStart) {
      return null
    }

    const findBestPeak = (
      searchStart: number,
      searchEnd: number
    ): { index: number; correlation: number } | null => {
      let bestCorrelation = Number.NEGATIVE_INFINITY
      let bestIndex = -1

      for (let startIndex = searchStart; startIndex <= searchEnd; startIndex++) {
        let dot = 0
        let segmentEnergy = 0
        for (let i = 0; i < templateLength; i++) {
          const captured = reducedCapture[startIndex + i]
          const reference = reducedReference[i]
          dot += captured * reference
          segmentEnergy += captured * captured
        }

        if (segmentEnergy <= 1e-12) continue
        const correlation = dot / Math.sqrt(segmentEnergy * referenceEnergy)
        if (correlation > bestCorrelation) {
          bestCorrelation = correlation
          bestIndex = startIndex
        }
      }

      if (!Number.isFinite(bestCorrelation) || bestIndex < 0 || bestCorrelation < DIFFERENTIAL_MIN_CORRELATION) {
        return null
      }

      return {
        index: bestIndex,
        correlation: bestCorrelation
      }
    }

    const wiredPeak = findBestPeak(wiredSearchStart, wiredSearchEnd)
    const btPeak = findBestPeak(btSearchStart, btSearchEnd)
    if (!wiredPeak || !btPeak) {
      return null
    }

    const offsetWiredSamples = (wiredPeak.index - leadInReduced) * CALIBRATION_DOWNSAMPLE_FACTOR
    const offsetBtSamples = (btPeak.index - leadInReduced - staggerReduced) * CALIBRATION_DOWNSAMPLE_FACTOR
    if (offsetWiredSamples < 0 || offsetBtSamples < 0) {
      return null
    }

    return {
      offsetWiredSamples,
      offsetBtSamples,
      confidence: Math.min(wiredPeak.correlation, btPeak.correlation)
    }
  }

  private findBestHighEnergyCorrelationIndex(
    correlations: Float32Array,
    segmentEnergies: Float32Array,
    searchStart: number,
    minEnergy: number
  ): { index: number; correlation: number } | null {
    let bestIndex = -1
    let bestCorrelation = Number.NEGATIVE_INFINITY

    for (let offset = 0; offset < correlations.length; offset++) {
      if (segmentEnergies[offset] < minEnergy) continue
      const correlation = correlations[offset]
      if (!Number.isFinite(correlation)) continue
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation
        bestIndex = searchStart + offset
      }
    }

    if (bestIndex < 0 || !Number.isFinite(bestCorrelation)) {
      return null
    }

    return {
      index: bestIndex,
      correlation: bestCorrelation
    }
  }

  private selectDirectPathCandidate(
    correlations: Float32Array,
    segmentEnergies: Float32Array,
    searchStart: number,
    minCorrelation: number,
    minEnergy: number,
    peakSeparationSamples: number
  ): { index: number; correlation: number } | null {
    const peaks = this.collectCorrelationPeaks(
      correlations,
      searchStart,
      peakSeparationSamples
    )
    if (peaks.length === 0) {
      return null
    }

    let bestPeakCorrelation = Number.NEGATIVE_INFINITY
    for (const peak of peaks) {
      if (peak.correlation > bestPeakCorrelation) {
        bestPeakCorrelation = peak.correlation
      }
    }

    const candidateCorrelationThreshold = Math.max(
      minCorrelation,
      bestPeakCorrelation * CALIBRATION_DIRECT_PATH_RELATIVE_THRESHOLD
    )

    for (const peak of peaks) {
      const offset = peak.index - searchStart
      if (offset < 0 || offset >= segmentEnergies.length) continue
      if (segmentEnergies[offset] < minEnergy) continue
      if (peak.correlation < candidateCorrelationThreshold) continue
      return peak
    }

    return null
  }

  private collectCorrelationPeaks(
    correlations: Float32Array,
    searchStart: number,
    peakSeparationSamples: number
  ): Array<{ index: number; correlation: number }> {
    const localPeaks: Array<{ offset: number; correlation: number }> = []

    for (let offset = 1; offset < (correlations.length - 1); offset++) {
      const correlation = correlations[offset]
      if (!Number.isFinite(correlation)) continue
      if (correlation < CALIBRATION_MIN_CORRELATION_FOR_PEAK_SCAN) continue

      const prev = correlations[offset - 1]
      const next = correlations[offset + 1]
      if (correlation < prev || correlation < next) continue
      localPeaks.push({ offset, correlation })
    }

    if (localPeaks.length === 0) {
      return []
    }

    localPeaks.sort((a, b) => b.correlation - a.correlation)
    const selected: Array<{ offset: number; correlation: number }> = []
    for (const peak of localPeaks) {
      const tooClose = selected.some((chosen) => (
        Math.abs(chosen.offset - peak.offset) <= peakSeparationSamples
      ))
      if (tooClose) continue
      selected.push(peak)
      if (selected.length >= CALIBRATION_MAX_PEAK_CANDIDATES) break
    }

    selected.sort((a, b) => a.offset - b.offset)
    return selected.map((peak) => ({
      index: searchStart + peak.offset,
      correlation: peak.correlation
    }))
  }

  private resolveBurstPeriodAliasCandidate(
    correlations: Float32Array,
    segmentEnergies: Float32Array,
    searchStart: number,
    selectedIndex: number,
    reducedRate: number,
    peakSeparationSamples: number
  ): { index: number; correlation: number } | null {
    if (CALIBRATION_BURST_COUNT <= 1) {
      return null
    }

    const burstPeriodSamples = Math.max(
      1,
      Math.round((CALIBRATION_CHIRP_DURATION_SEC + CALIBRATION_GAP_SEC) * reducedRate)
    )
    const selectedOffset = selectedIndex - searchStart
    if (selectedOffset < 0 || selectedOffset >= correlations.length) {
      return null
    }
    const selectedCorrelation = correlations[selectedOffset]
    const selectedEnergy = segmentEnergies[selectedOffset]
    if (!Number.isFinite(selectedCorrelation) || !Number.isFinite(selectedEnergy)) {
      return null
    }

    const searchRadius = Math.max(1, Math.floor(peakSeparationSamples / 3))
    let best: { index: number; correlation: number } = {
      index: selectedIndex,
      correlation: selectedCorrelation
    }
    let bestEnergy = selectedEnergy

    for (let step = 1; step <= 1; step++) {
      const targetIndex = selectedIndex - (step * burstPeriodSamples)
      if (targetIndex < searchStart) {
        break
      }

      const candidate = this.findStrongestPeakAroundOffset(
        correlations,
        segmentEnergies,
        searchStart,
        targetIndex,
        searchRadius
      )
      if (!candidate) {
        continue
      }

      if (candidate.correlation < (best.correlation * CALIBRATION_PERIOD_ALIAS_CORRELATION_THRESHOLD)) {
        continue
      }
      if (candidate.energy < (bestEnergy * CALIBRATION_PERIOD_ALIAS_ENERGY_THRESHOLD)) {
        continue
      }

      best = {
        index: candidate.index,
        correlation: candidate.correlation
      }
      bestEnergy = candidate.energy
    }

    if (best.index === selectedIndex) {
      return null
    }

    return best
  }

  private findStrongestPeakAroundOffset(
    correlations: Float32Array,
    segmentEnergies: Float32Array,
    searchStart: number,
    targetIndex: number,
    radius: number
  ): { index: number; correlation: number; energy: number } | null {
    const targetOffset = targetIndex - searchStart
    const startOffset = Math.max(1, targetOffset - radius)
    const endOffset = Math.min(correlations.length - 2, targetOffset + radius)
    if (startOffset > endOffset) {
      return null
    }

    let bestCorrelation = Number.NEGATIVE_INFINITY
    let bestOffset = -1
    for (let offset = startOffset; offset <= endOffset; offset++) {
      const correlation = correlations[offset]
      if (!Number.isFinite(correlation)) continue
      if (correlation < CALIBRATION_MIN_CORRELATION_FOR_PEAK_SCAN) continue
      const prev = correlations[offset - 1]
      const next = correlations[offset + 1]
      if (correlation < prev || correlation < next) continue
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation
        bestOffset = offset
      }
    }

    if (bestOffset < 0) {
      return null
    }

    return {
      index: searchStart + bestOffset,
      correlation: bestCorrelation,
      energy: segmentEnergies[bestOffset]
    }
  }

  private preprocessCalibrationSignal(
    input: Float32Array,
    sampleRate: number
  ): Float32Array {
    if (input.length === 0) {
      return new Float32Array(0)
    }

    const output = new Float32Array(input.length)
    const highPassCutoff = Math.max(80, Math.min(CALIBRATION_START_FREQ_HZ * 0.65, sampleRate * 0.2))
    const antiAliasCutoff = Math.max(
      highPassCutoff * 1.4,
      Math.min(
        CALIBRATION_END_FREQ_HZ * 1.1,
        (sampleRate / (2 * CALIBRATION_DOWNSAMPLE_FACTOR)) * 0.9
      )
    )
    const hpAlpha = Math.exp((-2 * Math.PI * highPassCutoff) / sampleRate)
    const lpAlpha = 1 - Math.exp((-2 * Math.PI * antiAliasCutoff) / sampleRate)

    let previousInput = 0
    let highPassState = 0
    let lowPassState = 0
    for (let i = 0; i < input.length; i++) {
      const sample = input[i]
      highPassState = sample - previousInput + (hpAlpha * highPassState)
      previousInput = sample
      lowPassState += lpAlpha * (highPassState - lowPassState)
      output[i] = lowPassState
    }

    return output
  }

  private downsampleForCorrelation(input: Float32Array, factor: number): Float32Array {
    if (!Number.isFinite(factor) || factor <= 1) {
      return new Float32Array(input)
    }

    const sampleFactor = Math.max(1, Math.trunc(factor))
    const length = Math.floor(input.length / sampleFactor)
    if (length <= 0) {
      return new Float32Array(0)
    }

    const reduced = new Float32Array(length)
    for (let i = 0; i < length; i++) {
      const start = i * sampleFactor
      let sum = 0
      for (let k = 0; k < sampleFactor; k++) {
        sum += input[start + k]
      }
      reduced[i] = sum / sampleFactor
    }
    return reduced
  }

  private combineFloat32Chunks(chunks: Float32Array[]): Float32Array {
    let totalSamples = 0
    for (const chunk of chunks) {
      totalSamples += chunk.length
    }

    if (totalSamples === 0) {
      return new Float32Array(0)
    }

    const combined = new Float32Array(totalSamples)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.length
    }

    return combined
  }

  private isLikelyPermissionDenied(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    return error.name === 'NotAllowedError' || error.name === 'SecurityError'
  }

  private normalizeReportedLatencyMs(seconds: number | undefined): number | null {
    if (!Number.isFinite(seconds)) return null
    const ms = Number(seconds) * 1000
    if (!Number.isFinite(ms) || ms < 0) return null
    return Math.max(0, Math.min(5000, ms))
  }

  // Canonical per-endpoint output-latency estimator used by every Parallax scheduling site (host
  // local playback, sink initial anchor, sink hard re-sync). Single estimator policy: outputLatency
  // + baseLatency. They are *components* of the render→DAC path and sum (baseLatency = destination
  // node to audio subsystem, outputLatency = audio subsystem to device). The alternative —
  // (ctx.currentTime − getOutputTimestamp().contextTime) — measures the same total directly but is
  // jittery without filtering and is kept only as a diagnostic in `getOutputLatencyMetrics()`. Do
  // NOT add the two estimators together; that's the double-count trap.
  //
  // Manual per-endpoint advance trim hooks here (positive = play this endpoint earlier). §14.1.1
  // wires `parallaxSinkAdvanceMs` to the host-pushed per-sink trim; the field defaults to 0 so
  // unset trims behave exactly like before this feature landed.
  private getParallaxEndpointLatencySeconds(): number {
    return this.getParallaxEndpointLatencyMs() / 1000
  }

  // Public canonical estimator — same value the three scheduling sites subtract. Consumers that
  // need this for *consistency with scheduling* (the drift loop's target, host timeline anchors
  // expressed in acoustic time) must use this method rather than re-summing `outputLatency +
  // baseLatency` from `getOutputLatencyMetrics()`. Otherwise the per-sink trim would shift
  // scheduling but not the drift target — the loop would slew to undo the trim.
  getParallaxEndpointLatencyMs(): number {
    const ctx = this.context
    if (!ctx) return 0
    const outMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { outputLatency?: number }).outputLatency)
    const baseMs = this.normalizeReportedLatencyMs((ctx as AudioContext & { baseLatency?: number }).baseLatency)
    const autoMs = (outMs ?? 0) + (baseMs ?? 0)
    return autoMs + this.parallaxSinkAdvanceMs
  }

  // §14.1.1 — host pushes per-sink trim via `sink-trim-update` events. The drift loop and snap
  // target both consume `getParallaxEndpointLatencyMs()` so they see the new value on the next
  // 1 Hz tick; small changes discharge via slew, larger changes may produce one snap.
  setParallaxSinkAdvanceMs(ms: number): void {
    if (!Number.isFinite(ms)) return
    this.parallaxSinkAdvanceMs = ms
  }

  // §14.1.1 — public getter so the sink renderer can echo the currently-applied trim back into the
  // periodic telemetry payload, letting the host UI display the live-effective value (and detect
  // any mismatch between what it pushed and what the sink is actually running).
  getParallaxSinkAdvanceMs(): number {
    return this.parallaxSinkAdvanceMs
  }

  // §14.1.1 / §15.4 fallback path — Chromium's AudioContext.sinkId is the *device id currently
  // assigned via setSinkId*, which returns `''` for the system default route and may be empty
  // during context initialization. The renderer normalizes `''` → `'default'` so the storage key
  // is stable; pre-context returns `''` to let callers know to wait. Codex's constraint (b) says
  // the *primary* identity source is `audioSettingsStore.selectedDeviceId` (user intent), so this
  // is only consulted when settings are unset.
  getOutputDeviceId(): string {
    const ctx = this.context as (AudioContext & { sinkId?: string }) | null
    if (!ctx) return ''
    const raw = (ctx.sinkId ?? '').trim()
    if (!raw) return 'default'
    return raw
  }

  // Fail-loud guard at every Parallax scheduling site. After auto output-latency compensation
  // `mappedStartContextTime` should sit at or after `ctx.currentTime`; if it drops noticeably
  // negative, the acoustic-timeline invariant has been violated (stale anchor, bad clock offset,
  // arithmetic error in the scheduling math). Previously such cases were silently clamped via
  // `Math.max(ctx.currentTime, ...)`, which masked the -2543-frame sentinel that turned up in the
  // CSV. We still clamp at the call site so playback keeps going, but a console.warn surfaces the
  // context so the bug is impossible to miss in the next CSV trace.
  private assertParallaxScheduledLead(
    site: string,
    scheduledLeadMs: number,
    context: {
      targetAcousticHostTimeMs?: number
      localLatencyMs: number
      mappedStartContextTime: number
      ctxNow: number
    }
  ): void {
    if (scheduledLeadMs >= -50) return
    console.warn(
      `[parallax] ${site}: scheduled lead is strongly negative (${scheduledLeadMs.toFixed(2)} ms) — `
        + `acoustic-timeline invariant violated, clamping to ctx.currentTime. context:`,
      {
        scheduledLeadMs,
        ctxNow: context.ctxNow,
        mappedStartContextTime: context.mappedStartContextTime,
        localLatencyMs: context.localLatencyMs,
        targetAcousticHostTimeMs: context.targetAcousticHostTimeMs ?? null
      }
    )
  }

  private getContextClockSnapshot(ctx: AudioContext): { contextTime: number; performanceTime: number } {
    const fallback = {
      contextTime: ctx.currentTime,
      performanceTime: performance.now()
    }

    if (!('getOutputTimestamp' in ctx)) {
      return fallback
    }

    try {
      const timestamp = (
        ctx as AudioContext & {
          getOutputTimestamp: () => { contextTime: number; performanceTime: number }
        }
      ).getOutputTimestamp()

      const contextTime = Number(timestamp.contextTime)
      const performanceTime = Number(timestamp.performanceTime)
      if (!Number.isFinite(contextTime) || !Number.isFinite(performanceTime)) {
        return fallback
      }

      return {
        contextTime,
        performanceTime
      }
    } catch {
      return fallback
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      window.setTimeout(resolve, ms)
    })
  }

  // Audio output device selection
  async setOutputDevice(deviceId: string): Promise<void> {
    this.stopSpeakerTestTone()
    if (this.isNativeExclusiveMode()) {
      await this.initNativeAudio()
      this.nativeCapabilities = await window.nativeAudioAPI.setOutputDevice(deviceId)
      await this.refreshNativeSnapshot()
      this.notifyTrackChange()
      return
    }

    await this.initContext()
    if (this.context && 'setSinkId' in this.context) {
      await (this.context as AudioContext & { setSinkId: (id: string) => Promise<void> }).setSinkId(deviceId)
      // Losing an endpoint can suspend the context while transport still intends
      // to play. Recover that case without starting paused/stopped playback.
      if (this._playbackState === 'playing' && this.context.state === 'suspended') {
        await this.context.resume()
      }
      this.applyChannelRoutingPreferences(this.audioBuffer?.numberOfChannels)
      if (this.rebuildRemoteStreamRoutingIfActive()) return
      if (this.rebuildParallaxSinkRoutingIfActive()) return
      if (this._playbackState === 'playing' && this.audioBuffer) {
        await this.seek(this.currentTime)
      }
    } else {
      throw new Error('Audio output device selection is unavailable in this browser.')
    }
  }

  async ensureContextReady(): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      await this.initNativeAudio()
      return
    }
    await this.initContext()
  }

  // Check if audio context is initialized and ready
  isContextReady(): boolean {
    if (this.isNativeExclusiveMode()) {
      return this.isProcessedExclusiveMode()
        ? this.nativeCapabilities.processedExclusiveAvailable
        : this.nativeCapabilities.bitPerfectAvailable
    }
    return this.context !== null && this.workletLoaded
  }

  get worklet(): AudioWorkletNode | null {
    if (this.isNativeExclusiveMode()) {
      return null
    }
    return this.workletNode
  }

  // Latest audio data from worklet (for visualizers)
  getLatestLeftChannel(): Float32Array {
    return this.latestLeftChannel
  }

  getLatestRightChannel(): Float32Array {
    return this.latestRightChannel
  }

  getLatestMonoChannel(): Float32Array {
    return this.latestMonoChannel
  }

  // Flush all pending oscilloscope samples (prevents sample loss from worklet timing)
  flushPendingOscilloscopeSamples(): Float32Array[] {
    return this.pendingOscilloscopeSamples.drain()
  }

  // Flush all pending mono chunks for spectrum processing.
  flushPendingSpectrumSamples(): Float32Array[] {
    return this.pendingSpectrumSamples.drain()
  }

  flushPendingFullscreenSpectrumSamples(): Float32Array[] {
    return this.pendingFullscreenSpectrumSamples.drain()
  }

  // Flush all pending stereo chunks for mid/side spectrum processing.
  flushPendingSpectrumStereoSamples(): { left: Float32Array; right: Float32Array }[] {
    return this.pendingSpectrumStereoSamples.drain()
  }

  // Flush all pending mono chunks for spectrogram processing.
  flushPendingSpectrogramSamples(): Float32Array[] {
    return this.pendingSpectrogramSamples.drain()
  }

  // Flush all pending stereo chunks for vectorscope processing.
  flushPendingVectorscopeSamples(): { left: Float32Array; right: Float32Array }[] {
    return this.pendingVectorscopeSamples.drain()
  }

  // Flush all pending multichannel chunks for VU meter processing.
  flushPendingVUMeterSamples(): MultichannelAudioChunk[] {
    return this.pendingVUMeterSamples.drain()
  }

  // Flush all pending stereo chunks for LUFS meter processing.
  flushPendingLUFSMeterSamples(): { left: Float32Array; right: Float32Array }[] {
    return this.pendingLUFSMeterSamples.drain()
  }

  // Flush all pending mono chunks for scrolling waveform processing.
  flushPendingWaveformSamples(): Float32Array[] {
    return this.pendingWaveformSamples.drain()
  }

  // Flush all pending stereo chunks for stereo/multiband waveform processing.
  flushPendingWaveformStereoSamples(): { left: Float32Array; right: Float32Array }[] {
    return this.pendingWaveformStereoSamples.drain()
  }

  // Flush all pending chunks for mini-player real-time visualizer stream.
  flushPendingMiniVisualizerChunks(): { left: Float32Array; mono: Float32Array }[] {
    return this.pendingMiniVisualizerChunks.drain()
  }

  get hasNextBuffered(): boolean {
    if (this.isNativeExclusiveMode()) {
      return this.nativeNextTrackBuffered
    }
    return this.nextBuffer !== null || !!this.nextRemoteStream?.ready
  }

  get nextBufferedTrackPath(): string | null {
    if (this.nextRemoteStream) return this.nextRemoteStream.state.path
    return this.hasNextBuffered ? this.nextBufferTrackPath : null
  }

  // Load audio from ArrayBuffer
  /**
   * Decodes an IAMF (Eclipsa Audio) file via the wasm decode worker into a
   * 12-channel AudioBuffer in STANDARD_LAYOUTS[12] order — from there the
   * existing multichannel routing (and the 7.1.4 binaural path) takes over.
   * The worker does the heavy lifting off this thread; here we only copy
   * planar channels into the buffer.
   */
  private async decodeIamfToAudioBuffer(
    arrayBuffer: ArrayBuffer,
    container: IamfContainerKind
  ): Promise<AudioBuffer> {
    if (!this.context) throw new Error('AudioContext not initialized')
    this.iamfDecoder ??= new IamfDecoderClient()
    const handle = this.iamfDecoder.decode(arrayBuffer, container)
    this.activeIamfDecodes.add(handle)
    try {
      const decoded = await handle.promise
      const buffer = this.context.createBuffer(decoded.channels, decoded.frames, decoded.sampleRate)
      for (let channel = 0; channel < decoded.channels; channel++) {
        buffer.copyToChannel(decoded.channelData[channel] as Float32Array<ArrayBuffer>, channel)
        // Release each planar array right after its copy so peak overhead
        // stays ~1/12 of the decoded size instead of 2x.
        decoded.channelData[channel] = new Float32Array(0)
      }
      return buffer
    } finally {
      this.activeIamfDecodes.delete(handle)
    }
  }

  /**
   * Installs a complete native float32 decode into a regular AudioBuffer.
   * The rest of Standard playback deliberately cannot distinguish this from
   * an AudioBuffer produced by decodeAudioData().
   */
  private createAudioBufferFromPcm(pcm: CompleteFloat32Pcm): InstalledPcmAudioBuffer {
    if (!this.context) throw new Error('AudioContext not initialized')
    // Validate before asking Web Audio for a potentially large allocation.
    validateCompleteFloat32Pcm(pcm)
    const validPcmBytes = pcm.pcmByteLength
    const backingBufferBytes = pcm.interleavedPcm.byteLength

    const allocationStartedAt = performance.now()
    const buffer = this.context.createBuffer(pcm.channels, pcm.frames, pcm.sampleRate)
    const webAudioBufferAllocationMs = performance.now() - allocationStartedAt

    const deinterleaveStartedAt = performance.now()
    const destinationChannels = Array.from(
      { length: pcm.channels },
      (_, channelIndex) => buffer.getChannelData(channelIndex),
    )
    copyCompleteFloat32PcmToChannels(pcm, destinationChannels)
    // The AudioBuffer now owns the only samples playback needs. Drop the
    // interleaved IPC payload before loudness resolution can keep this async
    // load alive, avoiding a full-track duplicate throughout that wait.
    if (!Object.isFrozen(pcm)) {
      pcm.interleavedPcm = new ArrayBuffer(0)
    }
    const pcmDeinterleaveMs = performance.now() - deinterleaveStartedAt
    return {
      buffer,
      validPcmBytes,
      backingBufferBytes,
      webAudioBufferAllocationMs,
      pcmDeinterleaveMs,
    }
  }

  private buildPcmLoadTimings(
    pcm: CompleteFloat32Pcm,
    installed: Omit<InstalledPcmAudioBuffer, 'buffer'>,
    loudnessMsValue: number,
    delivery?: PcmRendererDeliveryTiming,
  ): AudioLoadTimings {
    const transportSummary: PcmTransportTimingSummary | null = delivery
      ? summarizePcmTransportTimings(pcm.transportTimings, delivery.rendererBridgeCallMs)
      : null
    const nativeProbeMs = transportSummary?.probeMs
      ?? clampDiagnosticDurationMs(pcm.probeMs)
    const nativeDecodeMs = transportSummary?.ffmpegMs
      ?? clampDiagnosticDurationMs(pcm.decodeMs)
    const loudnessMs = clampDiagnosticDurationMs(loudnessMsValue) ?? 0

    // Initial PCM allocation happens before FFmpeg and is decoder work. Growth
    // allocations happen while FFmpeg is running, so they remain exposed but
    // are not double-counted. Older timing envelopes did not split the two;
    // their allocation is safe to add only when no growth occurred.
    const initialPcmAllocationMs = transportSummary?.initialPcmAllocationMs
      ?? (transportSummary?.allocationGrowthCount === 0
        ? transportSummary?.pcmAllocationMs
        : undefined)
    const decodeWorkMs = sumDiagnosticDurations(
      transportSummary?.binaryResolutionMs,
      nativeProbeMs,
      initialPcmAllocationMs,
      nativeDecodeMs,
      transportSummary?.payloadFinalizationMs,
      installed.webAudioBufferAllocationMs,
      installed.pcmDeinterleaveMs,
    )
    const decodeRequestId = transportSummary?.decodeRequestId ?? delivery?.decodeRequestId
    const validPcmBytes = transportSummary?.validPcmBytes ?? installed.validPcmBytes
    const backingBufferBytes = transportSummary?.backingBufferBytes ?? installed.backingBufferBytes

    return {
      decodeMs: decodeWorkMs,
      analysisMs: loudnessMs,
      decodeWorkMs,
      loudnessMs,
      webAudioBufferAllocationMs: installed.webAudioBufferAllocationMs,
      pcmDeinterleaveMs: installed.pcmDeinterleaveMs,
      ...(decodeRequestId === undefined ? {} : { decodeRequestId }),
      validPcmBytes,
      backingBufferBytes,
      ...(transportSummary?.allocationGrowthCount === undefined
        ? {}
        : { allocationGrowthCount: transportSummary.allocationGrowthCount }),
      ...(transportSummary?.transportRoute === undefined
        ? {}
        : { transportRoute: transportSummary.transportRoute }),
      ...(transportSummary?.mainHandlerMs === undefined
        ? {}
        : { mainHandlerMs: transportSummary.mainHandlerMs }),
      ...(transportSummary?.binaryResolutionMs === undefined
        ? {}
        : {
            binaryResolutionMs: transportSummary.binaryResolutionMs,
            nativeBinaryResolutionMs: transportSummary.binaryResolutionMs,
          }),
      ...(nativeProbeMs === undefined ? {} : { probeMs: nativeProbeMs, nativeProbeMs }),
      ...(nativeDecodeMs === undefined ? {} : { ffmpegMs: nativeDecodeMs, nativeDecodeMs }),
      ...(transportSummary?.pcmAllocationMs === undefined
        ? {}
        : { pcmAllocationMs: transportSummary.pcmAllocationMs }),
      ...(transportSummary?.initialPcmAllocationMs === undefined
        ? {}
        : { initialPcmAllocationMs: transportSummary.initialPcmAllocationMs }),
      ...(transportSummary?.growthPcmAllocationMs === undefined
        ? {}
        : { growthPcmAllocationMs: transportSummary.growthPcmAllocationMs }),
      ...(transportSummary?.payloadFinalizationMs === undefined
        ? {}
        : { payloadFinalizationMs: transportSummary.payloadFinalizationMs }),
      ...(transportSummary?.preloadInvokeMs === undefined
        ? {}
        : { preloadInvokeMs: transportSummary.preloadInvokeMs }),
      ...(delivery ? { rendererBridgeCallMs: transportSummary?.rendererBridgeCallMs ?? 0 } : {}),
      ...(transportSummary?.electronIpcResidualMs === undefined
        ? {}
        : { electronIpcResidualMs: transportSummary.electronIpcResidualMs }),
      ...(transportSummary?.contextBridgeResidualMs === undefined
        ? {}
        : { contextBridgeResidualMs: transportSummary.contextBridgeResidualMs }),
      ...(transportSummary?.streamChunkCount === undefined
        ? {}
        : { streamChunkCount: transportSummary.streamChunkCount }),
      ...(transportSummary?.streamDispatchCopyMs === undefined
        ? {}
        : { streamDispatchCopyMs: transportSummary.streamDispatchCopyMs }),
      ...(transportSummary?.streamDispatchPostMs === undefined
        ? {}
        : { streamDispatchPostMs: transportSummary.streamDispatchPostMs }),
      ...(transportSummary?.streamTailMs === undefined
        ? {}
        : { streamTailMs: transportSummary.streamTailMs }),
      ...(transportSummary?.rendererPcmAssemblyAllocationMs === undefined
        ? {}
        : { rendererPcmAssemblyAllocationMs: transportSummary.rendererPcmAssemblyAllocationMs }),
      ...(transportSummary?.rendererPcmAssemblyCopyMs === undefined
        ? {}
        : { rendererPcmAssemblyCopyMs: transportSummary.rendererPcmAssemblyCopyMs }),
      ...(transportSummary?.rendererPortRequestMs === undefined
        ? {}
        : { rendererPortRequestMs: transportSummary.rendererPortRequestMs }),
      ...(transportSummary?.streamTransportResidualMs === undefined
        ? {}
        : { streamTransportResidualMs: transportSummary.streamTransportResidualMs }),
    }
  }

  /** Cancels in-flight IAMF decodes (current load and/or prebuffer). */
  private cancelActiveIamfDecodes(): void {
    for (const handle of this.activeIamfDecodes) {
      handle.cancel()
    }
    this.activeIamfDecodes.clear()
  }

  async loadAudioData(arrayBuffer: ArrayBuffer, options: AudioLoadDataOptions = {}): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Native exclusive modes require local, path-based loading.')
    }
    const loadOperation = this.beginLoadOperation()
    const contextInitStartedAt = performance.now()
    await this.initContext()
    const audioContextInitMs = performance.now() - contextInitStartedAt
    this.assertCurrentLoadOperation(loadOperation)
    if (!this.context) throw new Error('AudioContext not initialized')

    this._playbackState = 'loading'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()

    try {
      // Stop any current playback
      this.stopSource()
      this.clearNextBuffer()
      this.cancelActiveIamfDecodes()
      await this.clearRemoteStreamState(true)
      this.clearParallaxSinkState()
      this.assertCurrentLoadOperation(loadOperation)
      // Clear current decoded buffer so failed decode cannot replay stale audio.
      this.audioBuffer = null
      this.currentWaveformRequestId = null
      this.currentNormalizationAnalysis = null
      this.currentBufferTrackPath = null
      this.pauseTime = 0
      this.currentReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)

      // Decode audio data. IAMF (Eclipsa) files must branch BEFORE
      // decodeAudioData: Chromium cannot decode them and the ffmpeg fallback
      // (6.0) cannot rescue them either.
      const decodeStart = performance.now()
      const iamfContainer = detectIamfContainer(arrayBuffer)
      const decodedBuffer = iamfContainer
        ? await this.decodeIamfToAudioBuffer(arrayBuffer, iamfContainer)
        : await this.context.decodeAudioData(arrayBuffer)
      const decodeMs = Math.round(performance.now() - decodeStart)
      this.assertCurrentLoadOperation(loadOperation)
      const analysisStart = performance.now()
      let loudnessSource: LoadLoudnessSource = 'not_required'
      const normalizationAnalysis = await this.resolveLoudnessAnalysisForLoad(
        decodedBuffer,
        options,
        this.currentReplayGainDb,
        () => this.assertCurrentLoadOperation(loadOperation),
        (source) => { loudnessSource = source }
      )
      this.lastLoadTimings = {
        decodeMs, analysisMs: Math.round(performance.now() - analysisStart),
        audioContextInitMs, loudnessSource
      }
      this.assertCurrentLoadOperation(loadOperation)
      this.audioBuffer = decodedBuffer
      this.currentWaveformRequestId = null
      this.currentNormalizationAnalysis = normalizationAnalysis
      this.currentBufferTrackPath = options.trackPath ?? null
      this.applyChannelRoutingPreferences(this.audioBuffer.numberOfChannels)

      // Notify visualizers of track change (reset their state for fresh pitch detection)
      this.notifyTrackChange()

      this.applyNormalization()

      this._playbackState = 'stopped'
      this.pauseTime = 0
      this.emit('stateChange', this._playbackState)
      this.emit('durationChange', this.audioBuffer.duration)
      this.emit('bufferReady', this.audioBuffer, {
        trackPath: this.currentBufferTrackPath,
        waveformRequestId: null,
      } satisfies AudioBufferReadyMetadata)
    } catch (err) {
      if (isSupersededAudioLoadError(err) || loadOperation !== this.loadGeneration) {
        throw new SupersededAudioLoadError()
      }
      this.audioBuffer = null
      this.currentWaveformRequestId = null
      this.currentNormalizationAnalysis = null
      this.currentBufferTrackPath = null
      this.pauseTime = 0
      this.currentReplayGainDb = null
      this._playbackState = 'stopped'
      this.emit('stateChange', this._playbackState)
      this.emit('durationChange', 0)
      this.emit('error', err instanceof Error ? err : new Error('Failed to decode audio'))
      throw err
    }
  }

  /**
   * Loads a complete native float32 decode through the same AudioBuffer path
   * as loadAudioData. Only compressed decoding changes; routing, DSP,
   * Parallax, visualizers, seeking, and gapless playback remain unchanged.
   */
  private async loadPcmDataForOperation(
    pcm: CompleteFloat32Pcm,
    options: AudioLoadDataOptions,
    loadOperation: number,
    delivery?: PcmRendererDeliveryTiming,
  ): Promise<void> {
    this.assertCurrentLoadOperation(loadOperation)
    if (!this.context) throw new Error('AudioContext not initialized')

    this._playbackState = 'loading'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()

    try {
      this.stopSource()
      this.clearNextBuffer()
      this.cancelActiveIamfDecodes()
      await this.clearRemoteStreamState(true)
      this.clearParallaxSinkState()
      this.assertCurrentLoadOperation(loadOperation)
      this.audioBuffer = null
      this.currentWaveformRequestId = null
      this.currentNormalizationAnalysis = null
      this.currentBufferTrackPath = null
      this.pauseTime = 0
      this.currentReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)

      const installed = this.createAudioBufferFromPcm(pcm)
      const decodedBuffer = installed.buffer
      this.assertCurrentLoadOperation(loadOperation)
      const analysisStart = performance.now()
      let loudnessSource: LoadLoudnessSource = 'not_required'
      const normalizationAnalysis = await this.resolveLoudnessAnalysisForLoad(
        decodedBuffer,
        options,
        this.currentReplayGainDb,
        () => this.assertCurrentLoadOperation(loadOperation),
        (source) => { loudnessSource = source }
      )
      const analysisMs = performance.now() - analysisStart
      const baseTimings = {
        ...this.buildPcmLoadTimings(pcm, installed, analysisMs, delivery),
        audioContextInitMs: delivery?.audioContextInitMs,
        loudnessSource
      }
      // Preserve the existing visibility point for listeners while the final
      // synchronous commit duration is still being measured.
      this.lastLoadTimings = baseTimings
      this.assertCurrentLoadOperation(loadOperation)

      const commitStartedAt = performance.now()
      this.audioBuffer = decodedBuffer
      this.currentWaveformRequestId = delivery?.decodeRequestId ?? null
      this.currentNormalizationAnalysis = normalizationAnalysis
      this.currentBufferTrackPath = options.trackPath ?? null
      this.applyChannelRoutingPreferences(this.audioBuffer.numberOfChannels)

      this.notifyTrackChange()
      this.applyNormalization()

      this._playbackState = 'stopped'
      this.pauseTime = 0
      this.emit('stateChange', this._playbackState)
      this.emit('durationChange', this.audioBuffer.duration)
      this.emit('bufferReady', this.audioBuffer, {
        trackPath: this.currentBufferTrackPath,
        waveformRequestId: this.currentWaveformRequestId,
      } satisfies AudioBufferReadyMetadata)

      const committedAt = performance.now()
      this.lastLoadTimings = {
        ...baseTimings,
        pcmCommitMs: Math.max(0, committedAt - commitStartedAt),
        ...(delivery
          ? {
              postDeliveryCommitMs: Math.max(0, committedAt - delivery.deliveredAt),
              standardLoadPipelineMs: Math.max(0, committedAt - delivery.pipelineStartedAt),
            }
          : {}),
      }
    } catch (err) {
      if (isSupersededAudioLoadError(err) || loadOperation !== this.loadGeneration) {
        throw new SupersededAudioLoadError()
      }
      this.audioBuffer = null
      this.currentWaveformRequestId = null
      this.currentNormalizationAnalysis = null
      this.currentBufferTrackPath = null
      this.pauseTime = 0
      this.currentReplayGainDb = null
      this._playbackState = 'stopped'
      this.emit('stateChange', this._playbackState)
      this.emit('durationChange', 0)
      this.emit('error', err instanceof Error ? err : new Error('Failed to load decoded PCM'))
      throw err
    }
  }

  async loadPcmData(pcm: CompleteFloat32Pcm, options: AudioLoadDataOptions = {}): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Native-exclusive output requires path-based native loading.')
    }
    const loadOperation = this.beginLoadOperation()
    await this.initContext()
    await this.loadPcmDataForOperation(pcm, options, loadOperation)
  }

  /**
   * Decodes one known local track outside Chromium, then installs it through
   * the ordinary full-buffer Standard path. A failed native decode is kept
   * distinct from cancellation so the caller can safely choose whether to
   * fall back to decodeAudioData().
   */
  async loadStandardTrackFromPath(
    track: Track,
    options: StandardTrackDecodeOptions = {},
  ): Promise<StandardPcmLoadOutcome> {
    if (this.isNativeExclusiveMode()) return 'failed'
    if (track.sourceType && track.sourceType !== 'local') return 'failed'
    if (!Number.isInteger(track.channels) || Number(track.channels) < 1 || Number(track.channels) > 8) {
      // Never guess a channel count: FFmpeg's raw output has no layout header,
      // and forcing a fallback stereo count would silently downmix a source.
      return 'failed'
    }

    // Decoding is intentionally separate from a playback load operation. The
    // currently playing source and Parallax publisher stay untouched until a
    // complete, still-current PCM result is ready to commit.
    const pipelineStartedAt = performance.now()
    const decodeOperation = this.beginCurrentPcmDecodeOperation()
    let pcm: CompleteFloat32Pcm & { requestId: number }
    let delivery: PcmRendererDeliveryTiming
    try {
      const contextInitStartedAt = performance.now()
      const sampleRate = await this.getStandardDecodeSampleRate()
      const audioContextInitMs = performance.now() - contextInitStartedAt
      this.assertCurrentPcmDecodeOperation(decodeOperation)
      const legacyDecode = window.electronAPI?.decodeLocalAudioToPcm
      const openStream = window.electronAPI?.openLocalAudioPcmStream
      if (!openStream && !legacyDecode) return 'failed'

      const requestId = this.allocateLocalPcmDecodeRequestId()
      this.activeCurrentPcmDecodeRequestId = requestId
      const priority = options.priority ?? 'interactive'
      let result: Awaited<ReturnType<typeof preferLocalPcmStreamWithLegacyFallback>>
      try {
        const rendererBridgeStartedAt = performance.now()
        result = await preferLocalPcmStreamWithLegacyFallback(
          {
            requestId,
            filePath: track.path,
            outputSampleRate: sampleRate,
            expectedChannels: track.channels,
            priority,
          },
          legacyDecode
            ? async () => {
                const response = await legacyDecode(requestId, track.path, sampleRate, track.channels, priority)
                if (isLocalPcmDecodeLimitRefusal(response)) {
                  throw new LocalPcmStreamDecodeError(response.code, response.message)
                }
                return response
              }
            : null,
          this.localPcmStreamClient ? { client: this.localPcmStreamClient } : undefined,
        )
        const deliveredAt = performance.now()
        delivery = {
          decodeRequestId: requestId,
          audioContextInitMs,
          rendererBridgeCallMs: Math.max(0, deliveredAt - rendererBridgeStartedAt),
          deliveredAt,
          pipelineStartedAt,
        }
      } catch (error) {
        if (
          this.activeCurrentPcmDecodeRequestId !== requestId
          || decodeOperation !== this.currentPcmDecodeGeneration
        ) return 'cancelled'
        if (isLocalPcmDecodeLimitExceededError(error)) return 'progressive_required'
        return 'failed'
      } finally {
        if (this.activeCurrentPcmDecodeRequestId === requestId) {
          this.activeCurrentPcmDecodeRequestId = null
        }
      }

      if (decodeOperation !== this.currentPcmDecodeGeneration || !result) return 'cancelled'
      if (result.requestId !== requestId) return 'failed'
      if (
        result.transportTimings
        && result.transportTimings.decodeRequestId !== requestId
      ) return 'failed'
      // contextBridge may freeze returned objects. Own a shallow wrapper so
      // the large backing-buffer reference can be dropped after AudioBuffer copy.
      pcm = { ...result }
      result = null
    } catch (error) {
      if (isSupersededAudioLoadError(error) || decodeOperation !== this.currentPcmDecodeGeneration) {
        return 'cancelled'
      }
      if (isLocalPcmDecodeLimitExceededError(error)) return 'progressive_required'
      return 'failed'
    }

    // Enter the destructive playback load only after native decoding has
    // succeeded. No await occurs between the final decode-generation check
    // above and this claim, so a newer JS intent cannot slip in and let stale
    // PCM become current.
    const loadOperation = this.beginLoadOperation()
    try {
      await this.loadPcmDataForOperation(pcm, {
        ...options,
        trackPath: options.trackPath ?? track.path,
      }, loadOperation, delivery)
      return 'loaded'
    } catch (error) {
      return isSupersededAudioLoadError(error) || loadOperation !== this.loadGeneration
        ? 'cancelled'
        : 'failed'
    }
  }

  // Pre-buffer the next track for gapless playback
  async preBufferNext(arrayBuffer: ArrayBuffer, options: AudioLoadDataOptions = {}): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Native exclusive modes require local, path-based prebuffering.')
    }
    const prebufferOperation = this.beginPrebufferOperation()
    await this.initContext()
    this.assertCurrentPrebufferOperation(prebufferOperation)
    if (!this.context) throw new Error('AudioContext not initialized')

    try {
      // Clone the ArrayBuffer since decodeAudioData (and the IAMF worker
      // transfer) detaches it
      const clonedBuffer = arrayBuffer.slice(0)
      const iamfContainer = detectIamfContainer(clonedBuffer)
      const decodedBuffer = iamfContainer
        ? await this.decodeIamfToAudioBuffer(clonedBuffer, iamfContainer)
        : await this.context.decodeAudioData(clonedBuffer)
      this.assertCurrentPrebufferOperation(prebufferOperation)
      const nextReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
      const normalizationAnalysis = await this.resolveLoudnessAnalysisForLoad(
        decodedBuffer,
        options,
        nextReplayGainDb,
        () => this.assertCurrentPrebufferOperation(prebufferOperation)
      )
      this.assertCurrentPrebufferOperation(prebufferOperation)
      this.nextReplayGainDb = nextReplayGainDb
      this.nextBuffer = decodedBuffer
      this.nextWaveformRequestId = null
      this.nextNormalizationAnalysis = normalizationAnalysis
      this.nextBufferTrackPath = options.trackPath ?? null
      this.lastPrebufferLoadTimings = null
      this.updateNextNormalizationCache()

      // If currently playing, schedule the gapless transition
      if (this._playbackState === 'playing' && this.audioBuffer) {
        this.scheduleGaplessTransition()
      }
    } catch (err) {
      if (isSupersededAudioLoadError(err) || prebufferOperation !== this.prebufferGeneration) {
        return
      }
      if (err instanceof IamfDecodeCancelledError) {
        // A new load cancelled the prebuffer decode; the load path resets
        // prebuffer state itself.
        return
      }
      console.error('Failed to pre-buffer next track:', err)
      this.nextBuffer = null
      this.nextWaveformRequestId = null
      this.nextNormalizationAnalysis = null
      this.nextBufferTrackPath = null
      this.nextReplayGainDb = null
      this.lastPrebufferLoadTimings = null
      this.clearNextNormalizationCache()
    }
  }

  private async commitNextPcmBuffer(
    pcm: CompleteFloat32Pcm,
    options: AudioLoadDataOptions,
    prebufferOperation: number,
    delivery?: PcmRendererDeliveryTiming,
  ): Promise<void> {
    const installed = this.createAudioBufferFromPcm(pcm)
    const decodedBuffer = installed.buffer
    this.assertCurrentPrebufferOperation(prebufferOperation)
    const nextReplayGainDb = this.normalizeReplayGainCandidate(options.replayGainDb)
    const analysisStartedAt = performance.now()
    const normalizationAnalysis = await this.resolveLoudnessAnalysisForLoad(
      decodedBuffer,
      options,
      nextReplayGainDb,
      () => this.assertCurrentPrebufferOperation(prebufferOperation)
    )
    const analysisMs = performance.now() - analysisStartedAt
    const baseTimings = this.buildPcmLoadTimings(pcm, installed, analysisMs, delivery)
    this.assertCurrentPrebufferOperation(prebufferOperation)

    const commitStartedAt = performance.now()
    this.nextReplayGainDb = nextReplayGainDb
    this.nextBuffer = decodedBuffer
    this.nextWaveformRequestId = delivery?.decodeRequestId ?? null
    this.nextNormalizationAnalysis = normalizationAnalysis
    this.nextBufferTrackPath = options.trackPath ?? null
    this.updateNextNormalizationCache()

    if (this._playbackState === 'playing' && this.audioBuffer) {
      this.scheduleGaplessTransition()
    }
    const committedAt = performance.now()
    this.lastPrebufferLoadTimings = {
      ...baseTimings,
      pcmCommitMs: Math.max(0, committedAt - commitStartedAt),
      ...(delivery
        ? {
            postDeliveryCommitMs: Math.max(0, committedAt - delivery.deliveredAt),
            standardLoadPipelineMs: Math.max(0, committedAt - delivery.pipelineStartedAt),
          }
        : {}),
    }
  }

  /** Prebuffers a native float32 decode without changing gapless semantics. */
  async preBufferNextPcm(pcm: CompleteFloat32Pcm, options: AudioLoadDataOptions = {}): Promise<void> {
    if (this.isNativeExclusiveMode()) {
      throw new Error('Native-exclusive output requires path-based native prebuffering.')
    }
    const prebufferOperation = this.beginPrebufferOperation()
    await this.initContext()
    this.assertCurrentPrebufferOperation(prebufferOperation)
    if (!this.context) throw new Error('AudioContext not initialized')

    try {
      await this.commitNextPcmBuffer(pcm, options, prebufferOperation)
    } catch (err) {
      if (isSupersededAudioLoadError(err) || prebufferOperation !== this.prebufferGeneration) {
        return
      }
      console.error('Failed to pre-buffer decoded PCM:', err)
      this.nextBuffer = null
      this.nextWaveformRequestId = null
      this.nextNormalizationAnalysis = null
      this.nextBufferTrackPath = null
      this.nextReplayGainDb = null
      this.lastPrebufferLoadTimings = null
      this.clearNextNormalizationCache()
    }
  }

  /** Native full-buffer decode for the ordinary Standard next-track lane. */
  async preBufferNextStandardTrackFromPath(
    track: Track,
    options: StandardTrackDecodeOptions = {},
  ): Promise<StandardPcmLoadOutcome> {
    if (this.isNativeExclusiveMode()) return 'failed'
    if (track.sourceType && track.sourceType !== 'local') return 'failed'
    if (!Number.isInteger(track.channels) || Number(track.channels) < 1 || Number(track.channels) > 8) {
      return 'failed'
    }

    const pipelineStartedAt = performance.now()
    const prebufferOperation = this.beginPrebufferOperation()
    let delivery: PcmRendererDeliveryTiming
    try {
      const sampleRate = await this.getStandardDecodeSampleRate()
      this.assertCurrentPrebufferOperation(prebufferOperation)
      const legacyDecode = window.electronAPI?.decodeLocalAudioToPcm
      const openStream = window.electronAPI?.openLocalAudioPcmStream
      if (!openStream && !legacyDecode) return 'failed'

      const requestId = this.allocateLocalPcmDecodeRequestId()
      this.activePrebufferPcmDecodeRequestId = requestId
      this.activePrebufferPcmDecodeTrackPath = track.path
      const priority = options.priority ?? 'background'
      let result: Awaited<ReturnType<typeof preferLocalPcmStreamWithLegacyFallback>>
      try {
        const rendererBridgeStartedAt = performance.now()
        result = await preferLocalPcmStreamWithLegacyFallback(
          {
            requestId,
            filePath: track.path,
            outputSampleRate: sampleRate,
            expectedChannels: track.channels,
            priority,
          },
          legacyDecode
            ? async () => {
                const response = await legacyDecode(requestId, track.path, sampleRate, track.channels, priority)
                if (isLocalPcmDecodeLimitRefusal(response)) {
                  throw new LocalPcmStreamDecodeError(response.code, response.message)
                }
                return response
              }
            : null,
          this.localPcmStreamClient ? { client: this.localPcmStreamClient } : undefined,
        )
        const deliveredAt = performance.now()
        delivery = {
          decodeRequestId: requestId,
          rendererBridgeCallMs: Math.max(0, deliveredAt - rendererBridgeStartedAt),
          deliveredAt,
          pipelineStartedAt,
        }
      } catch (error) {
        if (
          this.activePrebufferPcmDecodeRequestId !== requestId
          || prebufferOperation !== this.prebufferGeneration
        ) return 'cancelled'
        if (isLocalPcmDecodeLimitExceededError(error)) return 'progressive_required'
        return 'failed'
      } finally {
        if (this.activePrebufferPcmDecodeRequestId === requestId) {
          this.activePrebufferPcmDecodeRequestId = null
          this.activePrebufferPcmDecodeTrackPath = null
        }
      }

      if (prebufferOperation !== this.prebufferGeneration || !result) return 'cancelled'
      if (result.requestId !== requestId) return 'failed'
      if (
        result.transportTimings
        && result.transportTimings.decodeRequestId !== requestId
      ) return 'failed'
      const ownedPcm = { ...result }
      result = null
      await this.commitNextPcmBuffer(ownedPcm, {
        ...options,
        trackPath: options.trackPath ?? track.path,
      }, prebufferOperation, delivery)
      return 'loaded'
    } catch (error) {
      if (isSupersededAudioLoadError(error) || prebufferOperation !== this.prebufferGeneration) {
        return 'cancelled'
      }
      if (isLocalPcmDecodeLimitExceededError(error)) return 'progressive_required'
      return 'failed'
    }
  }

  // Schedule the next track to start exactly when current ends
  private scheduleGaplessTransition(): void {
    if (!this.context || !this.nextBuffer || !this.audioBuffer) return
    if (this._playbackState !== 'playing') return

    if (this.nextNormalizationLinearGain == null) {
      this.updateNextNormalizationCache()
    }

    // Cancel any existing scheduled next source
    this.cancelScheduledNext()

    // Calculate when current track will end
    const currentPosition = this.currentTime + this.getAdaptiveUpmixLatencySeconds()
    const remaining = this.audioBuffer.duration - currentPosition
    this.scheduledEndTime = this.context.currentTime + remaining

    // Create and schedule the next source
    this.nextSourceNode = this.context.createBufferSource()
    this.nextSourceNode.buffer = this.nextBuffer
    this.connectSourceWithRouting(this.nextSourceNode, this.nextBuffer.numberOfChannels)
    this.connectSourceToAnalysisTap(this.nextSourceNode, this.nextBuffer.numberOfChannels)

    // Schedule to start exactly when current track ends
    this.nextSourceNode.start(this.scheduledEndTime)
    if (this.nextNormalizationLinearGain != null) {
      this.scheduleNormalizationTransition(
        this.nextNormalizationLinearGain,
        this.scheduledEndTime + this.getAdaptiveUpmixLatencySeconds()
      )
    }

    // Set up ended handler for the NEXT track (not current)
    this.nextSourceNode.onended = () => {
      // This fires when the next track ends (or is stopped)
      if (this._playbackState === 'playing' && !this.isGaplessTransition) {
        this._playbackState = 'stopped'
        this.pauseTime = 0
        this.stopSource()
        this.releaseDecodedBuffers()
        this.emit('stateChange', this._playbackState)
        this.emit('ended')
        this.stopTimeUpdate()
      }
    }
  }

  // Transition to the next track (called when current track actually ends)
  private performGaplessTransition(): void {
    if (!this.nextBuffer || !this.nextSourceNode) {
      this.nextReplayGainDb = null
      this.nextNormalizationAnalysis = null
      this.clearNextNormalizationCache()
      // No next track buffered, emit ended normally
      this._playbackState = 'stopped'
      this.pauseTime = 0
      this.stopSource()
      this.releaseDecodedBuffers()
      this.emit('stateChange', this._playbackState)
      this.emit('ended')
      this.stopTimeUpdate()
      return
    }

    this.isGaplessTransition = true

    const nextBuffer = this.nextBuffer
    const nextSourceNode = this.nextSourceNode
    const nextNormalization = this.getPendingNextNormalization()
    const nextNormalizationAnalysis = this.nextNormalizationAnalysis
    const nextWaveformRequestId = this.nextWaveformRequestId
    const nextReplayGainDb = this.nextReplayGainDb
    const nextLoadTimings = this.lastPrebufferLoadTimings

    // Swap buffers
    this.audioBuffer = nextBuffer
    this.nextBuffer = null
    this.currentWaveformRequestId = nextWaveformRequestId
    this.nextWaveformRequestId = null
    this.currentNormalizationAnalysis = nextNormalizationAnalysis
    this.nextNormalizationAnalysis = null
    this.currentBufferTrackPath = this.nextBufferTrackPath
    this.nextBufferTrackPath = null
    this.currentReplayGainDb = nextReplayGainDb
    this.nextReplayGainDb = null
    this.lastLoadTimings = nextLoadTimings
    this.lastPrebufferLoadTimings = null

    // Swap source nodes
    if (this.sourceNode) {
      this.sourceNode.onended = null
      this.disconnectSourceRouting(this.sourceNode, true)
      try {
        this.sourceNode.buffer = null
        this.sourceNode.disconnect()
      } catch { /* ignore */ }
    }
    this.sourceNode = nextSourceNode
    this.nextSourceNode = null

    // Update timing
    this.startTime = this.scheduledEndTime
    this.pauseTime = 0
    this.applyGainState(nextNormalization)
    this.clearNextNormalizationCache()
    this.applyChannelRoutingPreferences(this.audioBuffer.numberOfChannels)

    // Set up ended handler for the new current track
    const promotedSource = this.sourceNode
    promotedSource.onended = () => this.handleStandardSourceEnded(promotedSource)

    this.isGaplessTransition = false

    // Notify visualizers of track change (reset their state for fresh pitch detection)
    this.notifyTrackChange()

    // Emit events for the track change
    this.emit('durationChange', this.audioBuffer.duration)
    this.emit('gaplessTransition')
    this.emit('bufferReady', this.audioBuffer, {
      trackPath: this.currentBufferTrackPath,
      waveformRequestId: this.currentWaveformRequestId,
    } satisfies AudioBufferReadyMetadata)
  }

  // Promote the already-decoded prebuffered next track to "current" immediately, so a manual
  // "Next" press is gapless instead of cold-loading from disk. Mirrors performGaplessTransition
  // but starts the new source now (rather than at scheduledEndTime). Returns false when the
  // prebuffer is unusable, so the caller can fall back to the cold-load path.
  skipToPreBuffered(): boolean {
    // Bit-perfect/remote backends manage their own next-track promotion elsewhere.
    if (this.playbackOutputMode !== 'standard') return false
    if (this.remoteStreamState) return false
    if (this._playbackState !== 'playing') return false
    if (!this.context || !this.nextBuffer || !this.audioBuffer || !this.sourceNode) return false

    // A lingering pause fade-out timer would tear down the new source after we start it.
    this.clearPauseFadeTimer()
    this.isGaplessTransition = true

    // Snapshot next-track state before cancelScheduledNext / the swap clears it.
    const nextBuffer = this.nextBuffer
    const nextBufferTrackPath = this.nextBufferTrackPath
    const nextReplayGainDb = this.nextReplayGainDb
    const nextNormalizationAnalysis = this.nextNormalizationAnalysis
    const nextWaveformRequestId = this.nextWaveformRequestId
    const pendingNextNormalization = this.getPendingNextNormalization()
    const nextLoadTimings = this.lastPrebufferLoadTimings
    const oldSource = this.sourceNode

    // Discard the future-scheduled gapless source (if any) and reset its normalization ramp.
    this.cancelScheduledNext()

    // Build and immediately start the new current source from the prebuffered buffer.
    const newSource = this.context.createBufferSource()
    newSource.buffer = nextBuffer
    this.connectSourceWithRouting(newSource, nextBuffer.numberOfChannels)
    this.connectSourceToAnalysisTap(newSource, nextBuffer.numberOfChannels)
    newSource.onended = () => this.handleStandardSourceEnded(newSource)

    const now = this.context.currentTime
    newSource.start(now, 0)

    // Dip the shared fade node to silence and back; stop the outgoing source at the dip bottom.
    const declickSec = SKIP_DECLICK_MS / 1000
    const stopAt = this.fadeGainNode ? now + declickSec : now
    if (this.fadeGainNode) {
      const fade = this.fadeGainNode.gain
      fade.cancelScheduledValues(now)
      fade.setValueAtTime(fade.value, now)
      fade.linearRampToValueAtTime(0, now + declickSec)
      fade.linearRampToValueAtTime(1, now + declickSec * 2)
    }
    oldSource.onended = () => {
      this.disconnectSourceRouting(oldSource, true)
      try {
        oldSource.buffer = null
        oldSource.disconnect()
      } catch { /* ignore */ }
    }
    try {
      oldSource.stop(stopAt)
    } catch { /* ignore */ }

    // Swap buffers/bookkeeping (mirrors performGaplessTransition).
    this.audioBuffer = nextBuffer
    this.nextBuffer = null
    this.currentWaveformRequestId = nextWaveformRequestId
    this.nextWaveformRequestId = null
    this.currentNormalizationAnalysis = nextNormalizationAnalysis
    this.nextNormalizationAnalysis = null
    this.currentBufferTrackPath = nextBufferTrackPath
    this.nextBufferTrackPath = null
    this.currentReplayGainDb = nextReplayGainDb
    this.nextReplayGainDb = null
    this.lastLoadTimings = nextLoadTimings
    this.lastPrebufferLoadTimings = null

    this.sourceNode = newSource
    this.nextSourceNode = null

    // The new track starts at "now" from offset 0.
    this.startTime = now
    this.pauseTime = 0
    this.applyGainState(pendingNextNormalization)
    this.clearNextNormalizationCache()
    this.applyChannelRoutingPreferences(this.audioBuffer.numberOfChannels)

    this.isGaplessTransition = false

    // Adaptive audio reaches the output after its fixed STFT latency. Keep
    // visual resets and track-change events on that same acoustic boundary.
    const transitionedBuffer = this.audioBuffer
    const emitTransition = () => {
      if (this.sourceNode !== newSource || this.audioBuffer !== transitionedBuffer) return
      this.notifyTrackChange()
      this.emit('durationChange', transitionedBuffer.duration)
      this.emit('gaplessTransition')
      this.emit('bufferReady', transitionedBuffer, {
        trackPath: this.currentBufferTrackPath,
        waveformRequestId: this.currentWaveformRequestId,
      } satisfies AudioBufferReadyMetadata)
    }
    const adaptiveLatencyMs = this.getAdaptiveUpmixLatencySeconds() * 1000
    if (adaptiveLatencyMs > 0) window.setTimeout(emitTransition, Math.ceil(adaptiveLatencyMs))
    else emitTransition()

    return true
  }

  // Clear pre-buffered next track
  hasDecodedAudioBuffer(): boolean {
    return this.audioBuffer !== null
  }

  clearNextBuffer(): void | Promise<void> {
    this.invalidatePrebufferOperations()
    this.clearNextRemoteStream()
    this.nextNormalizationAnalysis = null
    this.lastPrebufferLoadTimings = null
    if (this.isNativeExclusiveMode()) {
      if (this.nativeSnapshot?.progressiveSessionId) {
        // With streamed input, withdrawing queued audio can acknowledge a
        // handoff while the sink pauses. Keep its identity available until the
        // controller has reconciled that boundary; a new load still suppresses
        // lifecycle events through its own retained command token.
        const generation = this.prebufferGeneration
        return window.nativeAudioAPI.clearNextTrack().catch((error) => {
          this.emit('error', error instanceof Error ? error : new Error('Failed to clear native next track'))
        }).finally(() => {
          if (generation !== this.prebufferGeneration) return
          this.nativeNextTrackBuffered = false
          this.nativeNextPlaybackSequence = null
          this.nextBufferTrackPath = null
          this.nextWaveformRequestId = null
        })
      }
      this.nativeNextTrackBuffered = false
      this.nativeNextPlaybackSequence = null
      this.nextBufferTrackPath = null
      this.nextWaveformRequestId = null
      const lifecycleSuppression = this.beginNativeLifecycleSuppression()
      return window.nativeAudioAPI.clearNextTrack().catch((error) => {
        this.emit('error', error instanceof Error ? error : new Error('Failed to clear native next track'))
      }).finally(() => {
        this.finishNativeLifecycleSuppression(lifecycleSuppression)
      })
    }
    this.cancelScheduledNext()
    this.nextBuffer = null
    this.nextWaveformRequestId = null
    this.nextBufferTrackPath = null
    this.nextReplayGainDb = null
    this.clearNextNormalizationCache()
  }

  // Cancel scheduled next track
  private cancelScheduledNext(): void {
    if (this.nextSourceNode) {
      try {
        this.nextSourceNode.onended = null
        this.disconnectSourceRouting(this.nextSourceNode)
        this.nextSourceNode.stop()
        this.nextSourceNode.buffer = null
        this.nextSourceNode.disconnect()
      } catch { /* ignore */ }
      this.nextSourceNode = null
    }
    this.restoreCurrentNormalizationGainNow()
    this.scheduledEndTime = 0
  }

  // Play
  async play(): Promise<void> {
    const progressiveSeek = this.getActiveProgressiveSeek()
    if (progressiveSeek) {
      progressiveSeek.playRequested = true
      if (!this.remoteStreamState) return progressiveSeek.operation ?? Promise.resolve()
    }
    const playLoadGeneration = this.loadGeneration
    if (this.isNativeExclusiveMode()) {
      const previousPlaybackState = this._playbackState
      const lifecycleSuppression = this.beginNativeLifecycleSuppression()
      this.consumeRetainedNativeLoadSuppression()
      this._playbackState = 'loading'
      this.emit('stateChange', this._playbackState)
      this.stopTimeUpdate()
      try {
        await this.initNativeAudio()
        this.assertCurrentLoadOperation(playLoadGeneration)
        const deviceStartStartedAt = performance.now()
        try {
          this.nativeSnapshot = await window.nativeAudioAPI.play()
          this.adoptNativePlaybackSequence(this.nativeSnapshot)
        } finally {
          this.lastLoadTimings = {
            ...(this.lastLoadTimings ?? { decodeMs: 0, analysisMs: 0 }),
            nativeDeviceStartMs: Math.round(performance.now() - deviceStartStartedAt)
          }
        }
        this.emit('nativeOutputStatusChange', this.nativeSnapshot.outputStatus)
        this.assertCurrentLoadOperation(playLoadGeneration)
        await this.refreshNativeCapabilities()
        this.assertCurrentLoadOperation(playLoadGeneration)
        this._playbackState = this.nativeSnapshot.playbackState as PlaybackState
        this.emit('stateChange', this._playbackState)
        this.syncNativeScopePolling()
        return
      } catch (error) {
        if (playLoadGeneration === this.loadGeneration) {
          this._playbackState = previousPlaybackState
          this.emit('stateChange', this._playbackState)
        }
        throw error
      } finally {
        this.finishNativeLifecycleSuppression(lifecycleSuppression)
      }
    }

    if (this.remoteStreamState) {
      const remoteState = this.remoteStreamState
      if (remoteState.started && !remoteState.paused && this._playbackState === 'playing') {
        return
      }
      remoteState.playRequested = true
      this.reportLocalProgressiveStreamPosition(remoteState, true)

      if (remoteState.started && remoteState.paused) {
        remoteState.paused = false
        this.remoteStreamNode?.port.postMessage({
          type: 'set-playing',
          playing: true
        })
        this._playbackState = 'playing'
        this.emit('stateChange', this._playbackState)
        this.startTimeUpdate()
        return
      }

      if (this.remotePlayPromise === null) {
        this.remotePlayPromise = new Promise<void>((resolve, reject) => {
          this.remotePlayResolver = resolve
          this.remotePlayRejecter = reject
        })
      }
      const pendingPlayPromise = this.remotePlayPromise

      this.maybeStartRemotePlayback()
      return pendingPlayPromise ?? Promise.resolve()
    }

    if (!this.audioBuffer || !this.context) return

    // Resume context if suspended (autoplay policy)
    if (this.context.state === 'suspended') {
      await this.context.resume()
      this.assertCurrentLoadOperation(playLoadGeneration)
    }

    // Rapid resume: a pause fade-out is still in flight and the source is still playing.
    // Cancel the teardown and ramp back up instead of restarting — gapless and click-free.
    if (this.pauseFadeTimer != null && this.sourceNode) {
      this.clearPauseFadeTimer()
      this._playbackState = 'playing'
      this.emit('stateChange', this._playbackState)
      this.startTimeUpdate()
      this.rampFadeGain(1, PLAYBACK_FADE_MS)
      if (this.nextBuffer) {
        this.scheduleGaplessTransition()
      }
      return
    }

    // If already playing, do nothing
    if (this._playbackState === 'playing') return

    // A completed pause fade may have left a stale timer reference; clear before a fresh start.
    this.clearPauseFadeTimer()

    // Stop existing source if any
    this.stopSource()

    // Create new source
    this.sourceNode = this.context.createBufferSource()
    this.sourceNode.buffer = this.audioBuffer
    this.connectSourceWithRouting(this.sourceNode, this.audioBuffer.numberOfChannels)
    this.connectSourceToAnalysisTap(this.sourceNode, this.audioBuffer.numberOfChannels)

    // Handle track end
    const playingSource = this.sourceNode
    playingSource.onended = () => this.handleStandardSourceEnded(playingSource)

    // Start from pause position, fading in from silence so the start is not abrupt.
    const offset = this.pauseTime
    this.startTime = this.context.currentTime - offset
    if (this.fadeGainNode) {
      const fadeStart = this.context.currentTime
      this.fadeGainNode.gain.cancelScheduledValues(fadeStart)
      this.fadeGainNode.gain.setValueAtTime(0, fadeStart)
      this.fadeGainNode.gain.linearRampToValueAtTime(1, fadeStart + PLAYBACK_FADE_MS / 1000)
    }
    this.sourceNode.start(0, offset)

    this._playbackState = 'playing'
    this.emit('stateChange', this._playbackState)
    this.startTimeUpdate()

    // If we have a next buffer, schedule the gapless transition
    if (this.nextBuffer) {
      this.scheduleGaplessTransition()
    }
  }

  // Ramp the fade node toward `target` over `durationMs`, holding the live value first so a
  // mid-fade reversal (rapid pause/play) stays smooth. No-op for bit-perfect/remote (no fade node).
  private rampFadeGain(target: number, durationMs: number): void {
    if (!this.context || !this.fadeGainNode) return
    const now = this.context.currentTime
    const gain = this.fadeGainNode.gain
    // Read the live (possibly mid-ramp) value, then anchor it explicitly. linearRampToValueAtTime
    // interpolates from the previous event, so a concrete setValueAtTime anchor is required —
    // cancelAndHoldAtTime is not a reliable ramp anchor in Chromium (the ramp jumps to target).
    const current = gain.value
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(current, now)
    gain.linearRampToValueAtTime(target, now + durationMs / 1000)
  }

  private clearPauseFadeTimer(): void {
    if (this.pauseFadeTimer != null) {
      clearTimeout(this.pauseFadeTimer)
      this.pauseFadeTimer = null
    }
  }

  // Pause
  pause(): void | Promise<void> {
    this.automaticQuality.cancel()
    const progressiveSeek = this.getActiveProgressiveSeek()
    if (progressiveSeek) {
      progressiveSeek.playRequested = false
      if (!this.remoteStreamState) {
        this._playbackState = 'paused'
        this.emit('stateChange', this._playbackState)
        this.emit('timeUpdate', progressiveSeek.targetTime)
        return
      }
    }
    if (this.isNativeExclusiveMode()) {
      const pauseLoadGeneration = this.loadGeneration
      const lifecycleSuppression = this.beginNativeLifecycleSuppression()
      this.consumeRetainedNativeLoadSuppression()
      this.stopNativeScopePolling()
      return window.nativeAudioAPI.pause().then((snapshot) => {
        if (pauseLoadGeneration !== this.loadGeneration) return
        this.nativeSnapshot = snapshot
        this.adoptNativePlaybackSequence(snapshot)
        this.emit('nativeOutputStatusChange', snapshot.outputStatus)
        this._playbackState = snapshot.playbackState as PlaybackState
        this.emit('stateChange', this._playbackState)
        this.syncNativeScopePolling()
      }).catch((error) => {
        this.emit('error', error instanceof Error ? error : new Error('Failed to pause native playback'))
      }).finally(() => {
        this.finishNativeLifecycleSuppression(lifecycleSuppression)
      })
    }

    if (this.remoteStreamState) {
      if (this.remoteStreamState.completeBuffer && this.remoteStreamState.startsAtContextTime !== undefined
        && this.context && this.context.currentTime < this.remoteStreamState.startsAtContextTime) {
        this.seekCompleteStream(this.remoteStreamState, this.currentTime + this.getAdaptiveUpmixLatencySeconds(), false)
      }
      this.remoteStreamState.playRequested = false
      this.remoteStreamState.paused = this.remoteStreamState.started
      this.reportLocalProgressiveStreamPosition(this.remoteStreamState, true)
      if (!this.remoteStreamState.started) {
        this.resetRemotePlayPromise(new Error('Remote playback was paused before start.'))
      }
      this.remoteStreamNode?.port.postMessage({
        type: 'set-playing',
        playing: false
      })
      this._playbackState = 'paused'
      this.emit('stateChange', this._playbackState)
      this.stopTimeUpdate()
      return
    }

    if (this._playbackState !== 'playing' || !this.context) return

    // Record the pause position now so the seek bar/time stay correct while the audio fades out.
    this.pauseTime = this.context.currentTime - this.startTime
    this.cancelScheduledNext() // Cancel scheduled next track

    this._playbackState = 'paused'
    this.emit('stateChange', this._playbackState)
    this.stopTimeUpdate()

    // Fade out, then tear down the source once it is silent. The source keeps playing during the
    // fade so a quick play() can reverse it gaplessly (see play()'s rapid-resume branch).
    this.rampFadeGain(0, PLAYBACK_FADE_MS)
    this.clearPauseFadeTimer()
    this.pauseFadeTimer = setTimeout(() => {
      this.pauseFadeTimer = null
      if (this._playbackState === 'paused') {
        this.stopSource()
      }
    }, PLAYBACK_FADE_MS + FADE_STOP_EPSILON_MS)
  }

  // Toggle play/pause
  async togglePlay(): Promise<void> {
    if (this._playbackState === 'playing') {
      this.pause()
    } else {
      await this.play()
    }
  }

  // Stop
  stop(): void | Promise<void> {
    this.invalidateLoadOperations()
    this.clearPauseFadeTimer()
    const stopLoadGeneration = this.loadGeneration
    if (this.isNativeExclusiveMode()) {
      const lifecycleSuppression = this.beginNativeLifecycleSuppression()
      this.consumeRetainedNativeLoadSuppression()
      this.nativeNextTrackBuffered = false
      this.currentBufferTrackPath = null
      this.nextBufferTrackPath = null
      this.stopTimeUpdate()
      this.stopNativeScopePolling()
      return window.nativeAudioAPI.stop().then((snapshot) => {
        if (stopLoadGeneration !== this.loadGeneration) return
        this.nativeSnapshot = snapshot
        this.adoptNativePlaybackSequence(snapshot)
        this.emit('nativeOutputStatusChange', snapshot.outputStatus)
        this._playbackState = snapshot.playbackState as PlaybackState
        this.emit('stateChange', this._playbackState)
        this.emit('timeUpdate', 0)
        this.notifyTrackChange()
        this.syncNativeScopePolling()
      }).catch((error) => {
        this.emit('error', error instanceof Error ? error : new Error('Failed to stop native playback'))
      }).finally(() => {
        this.finishNativeLifecycleSuppression(lifecycleSuppression)
      })
    }

    if (this.remoteStreamNode || this.remoteStreamState || this.pendingProgressiveLoadGeneration !== null) {
      this.remoteStreamNode?.port.postMessage({ type: 'clear' })
      void this.clearRemoteStreamState(true)
      this.pauseTime = 0
      this._playbackState = 'stopped'
      this.emit('stateChange', this._playbackState)
      this.emit('timeUpdate', 0)
      this.notifyTrackChange()
      this.stopTimeUpdate()
      return
    }

    if (this.parallaxSinkState) {
      this.stopParallaxSinkPlayback()
      return
    }

    this.stopSource()
    this.cancelScheduledNext()
    this.releaseDecodedBuffers()
    this.pauseTime = 0
    this._playbackState = 'stopped'
    this.emit('stateChange', this._playbackState)
    this.emit('timeUpdate', 0)
    this.stopTimeUpdate()
  }

  // Decoded PCM is large (~10MB/min at 44.1k stereo); once playback has
  // terminally stopped nothing can use it, so drop it instead of letting it
  // sit until the next load. Pause intentionally keeps buffers for instant
  // resume; restart-after-stop goes through the store's full reload path.
  private releaseDecodedBuffers(): void {
    this.audioBuffer = null
    this.currentWaveformRequestId = null
    this.currentBufferTrackPath = null
    this.clearNextBuffer()
  }

  // Seek to time in seconds
  async seek(time: number): Promise<void> {
    this.automaticQuality.cancel()
    this.clearPauseFadeTimer()
    if (this.isNativeExclusiveMode()) {
      await this.seekNativeBitPerfect(time)
      return
    }

    // Decoder replacement temporarily leaves remoteStreamState empty. Retain
    // the seek context across that gap and coalesce pointer moves to the latest
    // target instead of dropping them or starting overlapping decoder loads.
    const progressiveSeek = this.getActiveProgressiveSeek()
    if (progressiveSeek) {
      const targetTime = Math.max(0, Math.min(time, progressiveSeek.durationSeconds || time))
      if (targetTime !== progressiveSeek.targetTime) {
        progressiveSeek.targetTime = targetTime
        progressiveSeek.revision += 1
        if (this.pendingProgressiveLoadGeneration !== null && !progressiveSeek.cancellation) {
          progressiveSeek.cancellation = window.electronAPI.cancelPendingProgressiveStream?.()
            .catch(() => { /* The current load still has generation/target guards. */ }) ?? null
        }
        if (this.remoteStreamState) this.remoteStreamState.playRequested = false
        // A seek waiting for playable PCM must also yield to a newer target.
        this.resetRemotePlayPromise()
      }
      return progressiveSeek.operation ?? Promise.resolve()
    }

    if (this.remoteStreamState) {
      const remoteState = this.remoteStreamState
      const durationSeconds = Math.max(0, remoteState.durationSeconds)
      const clampedAbsoluteTime = Math.max(0, Math.min(time, durationSeconds > 0 ? durationSeconds : time))

      if (remoteState.completeBuffer) {
        this.seekCompleteStream(remoteState, clampedAbsoluteTime, remoteState.playRequested)
        return
      }
      if (remoteState.sourceType === 'local' || remoteState.seekableCache) {
        return this.seekProgressiveStream(remoteState, clampedAbsoluteTime)
      }

      const bufferedEndTime = this.getRemoteBufferedSeconds()
      const seekTime = Math.max(0, Math.min(time, bufferedEndTime))
      remoteState.currentFrame = Math.max(0, Math.floor(seekTime * remoteState.sampleRate))
      this.remoteStreamNode?.port.postMessage({
        type: 'seek',
        frame: remoteState.currentFrame
      })
      this.emit('timeUpdate', seekTime)
      return
    }

    if (!this.audioBuffer || !this.context) return

    const wasPlaying = this._playbackState === 'playing'
    const clampedTime = Math.max(0, Math.min(time, this.audioBuffer.duration))

    // Stop current playback
    this.stopSource()
    this.adaptiveWorkletNode?.port.postMessage({ type: 'reset' })
    this.cancelScheduledNext() // Cancel and reschedule after seek
    this.pauseTime = clampedTime

    if (wasPlaying) {
      // Directly create new source and start (bypass play() state check)
      this.sourceNode = this.context.createBufferSource()
      this.sourceNode.buffer = this.audioBuffer
      this.connectSourceWithRouting(this.sourceNode, this.audioBuffer.numberOfChannels)
      this.connectSourceToAnalysisTap(this.sourceNode, this.audioBuffer.numberOfChannels)

      const seekSource = this.sourceNode
      seekSource.onended = () => this.handleStandardSourceEnded(seekSource)

      this.startTime = this.context.currentTime - clampedTime
      this.sourceNode.start(0, clampedTime)

      // Reschedule gapless transition with new timing
      if (this.nextBuffer) {
        this.scheduleGaplessTransition()
      }
    }

    this.emit('timeUpdate', clampedTime)
  }

  private getActiveProgressiveSeek(): ProgressiveSeekRequest | null {
    return this.progressiveSeek?.loadGeneration === this.loadGeneration ? this.progressiveSeek : null
  }

  getPendingProgressiveSeekTrackPath(): string | null {
    return this.getActiveProgressiveSeek()?.trackPath ?? null
  }

  private seekProgressiveStream(remoteState: RemoteStreamRuntimeState, targetTime: number, quality?: StreamingQualityRequest): Promise<void> {
    const request: ProgressiveSeekRequest = {
      trackPath: remoteState.path,
      loadGeneration: this.loadGeneration,
      durationSeconds: Math.max(0, remoteState.durationSeconds),
      targetTime,
      revision: 0,
      playRequested: this._playbackState === 'playing' || remoteState.playRequested,
      cancellation: null,
      operation: null,
      retainedStream: (remoteState.seekableCache || remoteState.mixedHandoff) && this.remoteStreamNode
        ? { node: this.remoteStreamNode, state: remoteState } : null
    }
    const options = {
      streamingQuality: quality ?? playbackQualityRequest(remoteState.quality),
      replayGainDb: this.currentReplayGainDb,
      loudnessAnalysis: this.currentNormalizationAnalysis
        ? { loudnessLufs: this.currentNormalizationAnalysis.loudnessLufs,
            peakLinear: this.currentNormalizationAnalysis.peakLinear }
        : null
    }
    this.progressiveSeek = request
    request.operation = (async () => {
      let restoring = false
      let replacementError: unknown
      try {
        for (;;) {
          this.assertCurrentLoadOperation(request.loadGeneration)
          const revision = request.revision
          const seekTime = request.targetTime
          try {
            const load = this.loadProgressiveStream(remoteState.track, { ...options, startTimeSeconds: seekTime, preserveNext: true, automaticReplacement: quality !== undefined })
            request.loadGeneration = this.loadGeneration
            await load
            this.assertCurrentLoadOperation(request.loadGeneration)
            if (revision === request.revision) {
              if (request.playRequested) {
                try {
                  await this.play()
                } catch (error) {
                  // Pause may interrupt the wait for the first playable PCM.
                  if (request.playRequested) throw error
                }
                this.assertCurrentLoadOperation(request.loadGeneration)
              } else {
                this._playbackState = 'paused'
                this.emit('stateChange', this._playbackState)
                this.emit('timeUpdate', seekTime)
              }
            }
          } catch (error) {
            this.assertCurrentLoadOperation(request.loadGeneration)
            if (revision === request.revision) {
              if (quality === undefined || restoring || error instanceof SupersededAudioLoadError) throw error
              // Keep the same seek request during rollback: pause/resume and
              // dragging may have changed its intent since replacement began.
              // Preparation holds the previous encoded copy until we settle.
              restoring = true
              replacementError = error
              options.streamingQuality = playbackQualityRequest(remoteState.quality)
              continue
            }
          } finally {
            // Finish cancellation before opening the replacement, so a late
            // cancellation cannot abort the decoder for the latest target.
            await request.cancellation
            request.cancellation = null
          }
          this.assertCurrentLoadOperation(request.loadGeneration)
          if (revision === request.revision) {
            if (restoring) throw replacementError
            return
          }
        }
      } finally {
        if (this.progressiveSeek === request) this.progressiveSeek = null
      }
    })()
    return request.operation
  }

  private async seekNativeBitPerfect(time: number): Promise<void> {
    this.pendingNativeSeekTime = time
    if (this.nativeSeekPromise) {
      await this.nativeSeekPromise
      return
    }

    if (this.nativeEventUnsubscribe === null) {
      await this.initNativeAudio()
    }

    this.nativeSeekPromise = (async () => {
      try {
        while (this.pendingNativeSeekTime !== null) {
          const nextSeekTime = this.pendingNativeSeekTime
          this.pendingNativeSeekTime = null
          this.nativeSnapshot = await window.nativeAudioAPI.seek(nextSeekTime)
          this.adoptNativePlaybackSequence(this.nativeSnapshot)
          this._playbackState = this.nativeSnapshot.playbackState as PlaybackState
          this.emit('timeUpdate', this.nativeSnapshot.currentTime)
          this.notifyTrackChange()
        }
      } finally {
        this.nativeSeekPromise = null
      }
    })()

    await this.nativeSeekPromise
  }

  // Set volume (0-1)
  setVolume(value: number): void {
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    this._volume = Math.max(0, Math.min(1, value))
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }
    if (this.gainNode && !this._isMuted) {
      this.gainNode.gain.value = this._volume
    }
    if (this.speakerTestLevelGainNode) {
      this.speakerTestLevelGainNode.gain.value = (this._isMuted ? 0 : this._volume) * SPEAKER_TEST_LEVEL_GAIN
    }
  }

  // Toggle mute
  toggleMute(): void {
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    this._isMuted = !this._isMuted
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }
    if (this.gainNode) {
      this.gainNode.gain.value = this._isMuted ? 0 : this._volume
    }
    if (this.speakerTestLevelGainNode) {
      this.speakerTestLevelGainNode.gain.value = (this._isMuted ? 0 : this._volume) * SPEAKER_TEST_LEVEL_GAIN
    }
  }

  // Set mute state
  setMuted(muted: boolean): void {
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    this._isMuted = muted
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }
    if (this.gainNode) {
      this.gainNode.gain.value = this._isMuted ? 0 : this._volume
    }
    if (this.speakerTestLevelGainNode) {
      this.speakerTestLevelGainNode.gain.value = (this._isMuted ? 0 : this._volume) * SPEAKER_TEST_LEVEL_GAIN
    }
  }

  // --- EQ Methods ---

  /**
   * Rebuild the entire EQ filter chain.
   * Disconnects old chain then reconnects new one in the same synchronous block,
   * so the audio thread only sees the final connected state (no audible gap).
   */
  updateEQ(bands: EQBand[], preampDb: number, enabled: boolean): void {
    this.requestedEQBands = bands.map((band) => ({ ...band }))
    this.requestedEQPreampDb = preampDb
    this.requestedEQEnabled = enabled

    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }

    const postEQOutputNode = this.getPostEQOutputNode()
    if (!this.context || !this.preampNode || !postEQOutputNode) return

    // Update preamp
    const linearPreamp = enabled ? Math.pow(10, preampDb / 20) : 1.0
    this.preampNode.gain.setValueAtTime(linearPreamp, this.context.currentTime)

    // Tear down old chain: disconnect preamp outputs and all old filters
    try { this.preampNode.disconnect() } catch { /* ignore */ }
    for (const filter of this.eqFilters) {
      try { filter.disconnect() } catch { /* ignore */ }
    }
    this.eqFilters = []

    // Rebuild chain immediately (same synchronous block)
    // Route: preamp -> [EQ filters] -> post-EQ output node
    if (enabled && bands.length > 0) {
      const newFilters: BiquadFilterNode[] = bands.map((band) => {
        const filter = this.context!.createBiquadFilter()
        filter.type = this._mapBandType(band.type)
        filter.frequency.setValueAtTime(band.frequency, this.context!.currentTime)
        filter.Q.setValueAtTime(band.Q, this.context!.currentTime)
        filter.gain.setValueAtTime(band.gain, this.context!.currentTime)
        return filter
      })

      this.preampNode.connect(newFilters[0])
      for (let i = 0; i < newFilters.length - 1; i++) {
        newFilters[i].connect(newFilters[i + 1])
      }
      newFilters[newFilters.length - 1].connect(postEQOutputNode)
      this.eqFilters = newFilters
    } else {
      // Bypass EQ filters but keep the selected post-EQ route active.
      this.preampNode.connect(postEQOutputNode)
    }
  }

  /**
   * Update a single band's parameters without rebuilding the chain.
   * Efficient for real-time slider dragging.
   */
  updateEQBand(index: number, band: EQBand): void {
    if (index >= 0 && index < this.requestedEQBands.length) {
      this.requestedEQBands[index] = { ...band }
    }

    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }
    if (index < 0 || index >= this.eqFilters.length || !this.context) return
    const filter = this.eqFilters[index]
    filter.type = this._mapBandType(band.type)
    filter.frequency.setValueAtTime(band.frequency, this.context.currentTime)
    filter.Q.setValueAtTime(band.Q, this.context.currentTime)
    filter.gain.setValueAtTime(band.gain, this.context.currentTime)
  }

  /**
   * Update only the preamp gain without touching filters.
   */
  updatePreamp(dB: number): void {
    this.requestedEQPreampDb = dB
    if (this.playbackOutputMode === 'bitperfect') {
      return
    }
    if (this.isProcessedExclusiveMode()) {
      this.pushNativeDspConfig()
      return
    }
    if (!this.preampNode) return
    const effectiveDb = this.requestedEQEnabled ? dB : 0
    this.preampNode.gain.value = Math.pow(10, effectiveDb / 20)
  }

  private _mapBandType(type: EQBand['type']): BiquadFilterType {
    switch (type) {
      case 'lowshelf': return 'lowshelf'
      case 'highshelf': return 'highshelf'
      case 'peaking': return 'peaking'
      case 'highpass': return 'highpass'
      case 'lowpass': return 'lowpass'
    }
  }

  private _disconnectEQChain(): void {
    // Disconnect preamp from everything (will be reconnected by caller)
    try { this.preampNode?.disconnect() } catch { /* ignore */ }
    // Disconnect all existing filters
    for (const filter of this.eqFilters) {
      try { filter.disconnect() } catch { /* ignore */ }
    }
    this.eqFilters = []
  }

  // Audio analysis is now handled by AudioWorklet -> Native C++
  // Visualizers should listen to worklet.port messages instead

  // Private helpers
  private stopSource(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.onended = null
        this.sourceNode.stop()
        this.sourceNode.buffer = null
        this.disconnectSourceRouting(this.sourceNode)
        this.sourceNode.disconnect()
      } catch {
        // Ignore errors from already stopped source
      }
      this.sourceNode = null
    }
  }

  private startTimeUpdate(): void {
    this.stopTimeUpdate()

    const update = () => {
      this.emit('timeUpdate', this.currentTime)
      this.animationFrame = requestAnimationFrame(update)
    }

    this.animationFrame = requestAnimationFrame(update)
  }

  private stopTimeUpdate(): void {
    if (this.animationFrame !== null) {
      cancelAnimationFrame(this.animationFrame)
      this.animationFrame = null
    }
  }

  // Cleanup
  dispose(): void {
    this.automaticQuality.cancel()
    this.disposeAdaptiveUpmixer()
    const nativeStop = this.stop()
    if (nativeStop) {
      void nativeStop
        .then(() => this.clearNextBuffer())
        .catch(() => {
          // Teardown is best effort; stop/clear already report their own errors.
        })
    } else {
      this.clearNextBuffer()
    }
    void this.clearRemoteStreamState(true)
    this.stopTimeUpdate()
    this.stopNativeScopePolling()
    if (this.lastNativeVisualizerTapDemand !== null) {
      void window.nativeAudioAPI.setVisualizerTapDemand({
        oscilloscope: false,
        spectrum: false,
        vectorscope: false,
        vumeter: false,
      }).catch(() => {
        // Ignore teardown errors.
      })
      this.lastNativeVisualizerTapDemand = null
    }
    if (this.nativeEventUnsubscribe) {
      this.nativeEventUnsubscribe()
      this.nativeEventUnsubscribe = null
    }
    if (this.remoteStreamChunkUnsubscribe) {
      this.remoteStreamChunkUnsubscribe()
      this.remoteStreamChunkUnsubscribe = null
    }
    if (this.remoteStreamEventUnsubscribe) {
      this.remoteStreamEventUnsubscribe()
      this.remoteStreamEventUnsubscribe = null
    }
    this.nativeSnapshot = null
    this.nativeNextTrackBuffered = false
    this.nativeCurrentPlaybackSequence = null
    this.nativeNextPlaybackSequence = null

    // Clean up EQ chain
    this._disconnectEQChain()
    if (this.preampNode) {
      try { this.preampNode.disconnect() } catch { /* ignore */ }
      this.preampNode = null
    }
    if (this.eqAnalyserNode) {
      try { this.eqAnalyserNode.disconnect() } catch { /* ignore */ }
      this.eqAnalyserNode = null
    }
    if (this.eqDisplayAnalyserNode) {
      try { this.eqDisplayAnalyserNode.disconnect() } catch { /* ignore */ }
      this.eqDisplayAnalyserNode = null
    }
    if (this.eqAnalysisTapSinkNode) {
      try { this.eqAnalysisTapSinkNode.disconnect() } catch { /* ignore */ }
      this.eqAnalysisTapSinkNode = null
    }
    if (this.eqAnalysisDelayNode) {
      try { this.eqAnalysisDelayNode.disconnect() } catch { /* ignore */ }
      this.eqAnalysisDelayNode = null
    }

    if (this.workletNode) {
      this.workletNode.disconnect()
      this.workletNode = null
    }
    this.disconnectRemoteStreamNode()
    this.disconnectParallaxSinkNode()
    this.parallaxSinkState = null
    if (this.analysisTapSinkNode) {
      try { this.analysisTapSinkNode.disconnect() } catch { /* ignore */ }
      this.analysisTapSinkNode = null
    }
    if (this.analysisDelayNode) {
      try { this.analysisDelayNode.disconnect() } catch { /* ignore */ }
      this.analysisDelayNode = null
    }

    this.stopSpeakerTestTone()
    this.disconnectHardwareOutputRouting()
    if (this.programDuckGainNode) {
      try { this.programDuckGainNode.disconnect() } catch { /* ignore */ }
      this.programDuckGainNode = null
    }

    if (this.fadeGainNode) {
      try { this.fadeGainNode.disconnect() } catch { /* ignore */ }
      this.fadeGainNode = null
    }

    if (this.spatialInputNode) {
      try { this.spatialInputNode.disconnect() } catch { /* ignore */ }
      this.spatialInputNode = null
    }
    if (this.spatialWorkletNode) {
      try { this.spatialWorkletNode.disconnect() } catch { /* ignore */ }
      this.spatialWorkletNode = null
    }
    if (this.spatialOutputGainNode) {
      try { this.spatialOutputGainNode.disconnect() } catch { /* ignore */ }
      this.spatialOutputGainNode = null
    }
    this.spatialPrepWorker?.terminate()
    this.spatialPrepWorker = null

    if (this.context) {
      this.context.close()
      this.context = null
    }

    this.gainNode = null
    this.normalizationGainNode = null
    this.analysisNormalizationGainNode = null
    this.analysisDelayMs = 0
    this._normalizationGainDb = 0
    this._normalizationMode = 'off'
    this.normalizationApproximate = false
    this._replayGainEnabled = false
    this.currentReplayGainDb = null
    this.nextReplayGainDb = null
    this.clearNextNormalizationCache()
    this.audioBuffer = null
    this.nextBuffer = null
    this.currentWaveformRequestId = null
    this.nextWaveformRequestId = null
    this.lastPrebufferLoadTimings = null
    this.currentNormalizationAnalysis = null
    this.nextNormalizationAnalysis = null
    this.currentBufferTrackPath = null
    this.nextBufferTrackPath = null
    this.remoteStreamState = null
    this.latestLeftChannel = new Float32Array(0)
    this.latestRightChannel = new Float32Array(0)
    this.latestMonoChannel = new Float32Array(0)
    this.pendingOscilloscopeSamples.clear()
    this.pendingSpectrumSamples.clear()
    this.pendingFullscreenSpectrumSamples.clear()
    this.pendingSpectrumStereoSamples.clear()
    this.pendingSpectrogramSamples.clear()
    this.pendingVectorscopeSamples.clear()
    this.pendingVUMeterSamples.clear()
    this.pendingLUFSMeterSamples.clear()
    this.pendingWaveformSamples.clear()
    this.pendingWaveformStereoSamples.clear()
    this.pendingMiniVisualizerChunks.clear()
    this.eventListeners.clear()
  }
}

// Singleton instance
export const audioEngine = new AudioEngine()
