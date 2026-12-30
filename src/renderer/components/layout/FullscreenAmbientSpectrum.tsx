import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { audioEngine } from '../../audio/AudioEngine'
import { ambientSpectrum } from '../../audio/native/index'
import { createMonoChunkMerger } from '../../audio/visualizerSampleQueue'
import { FrameScheduler } from '../../audio/visualizers/frameScheduler'
import { useAudioSettingsStore } from '../../stores/audioSettingsStore'
import { usePlayerStore } from '../../stores/playerStore'
import { useVisualizerSettingsStore } from '../../stores/visualizerSettingsStore'
import { useUIStore } from '../../stores/uiStore'
import { measureCanvasResizeState } from '../../utils/canvasSizing'
import { colorWithAlpha } from '../visualizers/ambientSpectrumMath'
import {
  isSameFullscreenAmbientCanvasSize,
  resolveFullscreenAmbientCanvasSize,
  type FullscreenAmbientCanvasSize
} from '../../utils/fullscreenAmbientCanvas'

export interface FullscreenAmbientSpectrumProps {
  className?: string
  opacityIntent?: 'subtle' | 'soft'
}

const CONSUMER_ID = 'fullscreen-ambient-spectrum'

function subscribeToVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function drawCurve(ctx: CanvasRenderingContext2D, levels: Float32Array, height: number): void {
  ctx.beginPath()
  ctx.moveTo(0, (1 - levels[0]) * height)
  for (let x = 1; x < levels.length; x++) {
    ctx.lineTo(x, (1 - levels[x]) * height)
  }
}

export default function FullscreenAmbientSpectrum({
  className = '',
  opacityIntent = 'subtle'
}: FullscreenAmbientSpectrumProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paintRef = useRef<(() => void) | null>(null)
  const hasSamples = useRef(false)

  const lineColor = useVisualizerSettingsStore((s) => s.lineColor)
  const isRunning = useVisualizerSettingsStore((s) => s.isRunning)
  const uiScalePercent = useUIStore((s) => s.uiScalePercent)
  const isFullscreen = useUIStore((s) => s.isFullscreen)
  const visible = useSyncExternalStore(subscribeToVisibility, () => document.visibilityState !== 'hidden')
  const isPlaying = usePlayerStore((s) => s.playbackState === 'playing')
  const mode = useAudioSettingsStore((s) => s.playbackOutputMode)
  const bypassAnalysis = useAudioSettingsStore((s) => s.disableStandardAnalysisGraphDev)
  const active = visible && isFullscreen && isRunning && isPlaying && !(mode === 'standard' && bypassAnalysis)

  // Resizing and recoloring can repaint the latest frame without advancing DSP.
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !container || !ctx) return

    const accent = window.getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || lineColor
    const soft = opacityIntent === 'soft'
    let size: FullscreenAmbientCanvasSize | null = null
    const resize = () => {
      const measured = measureCanvasResizeState(container)
      const next = resolveFullscreenAmbientCanvasSize(measured.cssWidth, measured.cssHeight, measured.dpr)
      if (size && isSameFullscreenAmbientCanvasSize(size, next)) return
      size = next
      const { cssWidth: width, cssHeight: height } = next
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      if (canvas.width !== next.pixelWidth) canvas.width = next.pixelWidth
      if (canvas.height !== next.pixelHeight) canvas.height = next.pixelHeight
      ctx.setTransform(next.dpr, 0, 0, next.dpr, 0, 0)

      const gradient = ctx.createLinearGradient(0, height, 0, 0)
      gradient.addColorStop(0, colorWithAlpha(lineColor, 0, accent))
      gradient.addColorStop(0.45, colorWithAlpha(lineColor, soft ? 0.08 : 0.05, accent))
      gradient.addColorStop(1, colorWithAlpha(lineColor, soft ? 0.17 : 0.12, accent))
      ctx.fillStyle = gradient
      ctx.strokeStyle = colorWithAlpha(lineColor, soft ? 0.56 : 0.46, accent)
      ctx.lineWidth = 1.8
      ctx.lineJoin = 'round'
      ctx.lineCap = 'round'

      paintRef.current = () => {
        ctx.clearRect(0, 0, width, height)
        if (!hasSamples.current || !ambientSpectrum || width < 2 || width > 65536) return
        const levels = ambientSpectrum.getFrame(width)
        drawCurve(ctx, levels, height)
        ctx.lineTo(width, height)
        ctx.lineTo(0, height)
        ctx.closePath()
        ctx.fill()
        drawCurve(ctx, levels, height)
        ctx.stroke()
      }
      paintRef.current()
    }

    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(container)
    window.addEventListener('resize', resize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', resize)
      paintRef.current = null
    }
  }, [lineColor, opacityIntent, uiScalePercent])

  useLayoutEffect(() => {
    const analyzer = ambientSpectrum
    if (!active || !analyzer || !paintRef.current) return
    const merge = createMonoChunkMerger()
    const reset = () => {
      analyzer.reset()
      hasSamples.current = false
      paintRef.current?.()
    }

    audioEngine.setVisualizerConsumerDemand(CONSUMER_ID, { fullscreenSpectrum: true })
    const offTrack = audioEngine.onTrackChange(reset)
    const offFrame = new FrameScheduler().subscribe(() => {
      const chunks = audioEngine.flushPendingFullscreenSpectrumSamples()
      if (!chunks.length) return
      const sampleRate = audioEngine.getSampleRate()
      if (!Number.isFinite(sampleRate) || sampleRate <= 40) {
        if (hasSamples.current) reset()
        return
      }
      analyzer.pushSamples(merge(chunks), sampleRate)
      hasSamples.current = true
      paintRef.current?.()
    })
    return () => {
      offFrame()
      offTrack()
      audioEngine.clearVisualizerConsumerDemand(CONSUMER_ID)
      reset()
    }
  }, [active, mode])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    return () => {
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [])

  return (
    <div
      ref={containerRef}
      className={`fullscreen-ambient-spectrum ${className}`.trim()}
      data-opacity-intent={opacityIntent}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="fullscreen-ambient-canvas" />
    </div>
  )
}
