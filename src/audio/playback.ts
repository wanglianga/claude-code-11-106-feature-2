/**
 * Web Audio 播放：实际解析片段引用调度声音，不预混。
 *
 * 每个素材对应一个 48kHz 单声道 AudioBuffer；每个片段用
 * BufferSource(offset=源起点, duration=片段时长) + GainNode(片段增益)
 * 调度到播放头越过 clip.start 的时刻，重叠片段自然相加。
 *
 * 播放会话带代次 id：工程切换、再次编辑或手动停止时旧会话立即作废，
 * 已调度的源节点全部断开，旧声音绝不会替换当前时间线对应的声音。
 */
import { Clip, SAMPLE_RATE, TimelineDoc, clipLength, isClipMuted } from './types';
import { DuckApply, PcmLookup } from './render';

export interface PlaybackHandle {
  stop: () => void;
  readonly sessionId: number;
}

export interface PlayOptions {
  /** 配乐避让（可选）；仅作用于配乐轨片段 */
  duck?: DuckApply | null;
  /** 只试听到该节目样本为止（逐节点试听/局部试听用），缺省到节目末 */
  until?: number;
}

let sessionSeq = 0;

export class PlaybackEngine {
  private ctx: AudioContext | null = null;
  private active: { sessionId: number; sources: AudioScheduledSourceNode[] } | null = null;
  private rafId = 0;
  private onHead: ((sample: number, playing: boolean) => void) | null = null;

  setHeadListener(fn: ((sample: number, playing: boolean) => void) | null): void {
    this.onHead = fn;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor: typeof AudioContext =
        window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor({ sampleRate: SAMPLE_RATE });
    }
    return this.ctx;
  }

  get isPlaying(): boolean {
    return this.active !== null;
  }

  /**
   * 从 fromSample 开始播放整个节目（lengthSamples 处自然结束）。
   * pcmOf 必须返回当前工程的素材 PCM；调用方保证 doc/pcm 属于同一代次快照。
   * duck 若给出，仅对配乐轨片段按包络逐样本调度；静音片段一律不出声。
   */
  play(
    doc: TimelineDoc,
    pcmOf: PcmLookup,
    fromSample: number,
    lengthSamples: number,
    options: PlayOptions = {},
  ): PlaybackHandle {
    this.stopInternal();
    const ctx = this.ensureContext();
    void ctx.resume();
    const sessionId = (sessionSeq += 1);
    const sources: AudioScheduledSourceNode[] = [];
    const startCtxTime = ctx.currentTime + 0.05;
    const fromSeconds = fromSample / SAMPLE_RATE;
    const duck = options.duck ?? null;
    const endLimit = Math.max(fromSample, Math.min(lengthSamples, options.until ?? lengthSamples));

    // 为本次会话涉及的素材建 AudioBuffer
    const bufferCache = new Map<string, AudioBuffer>();
    const bufferOf = (materialId: string): AudioBuffer => {
      let buf = bufferCache.get(materialId);
      if (!buf) {
        const pcm = pcmOf(materialId);
        buf = ctx.createBuffer(1, pcm.length, SAMPLE_RATE);
        buf.getChannelData(0).set(pcm);
        bufferCache.set(materialId, buf);
      }
      return buf;
    };

    for (const clip of doc.clips) {
      if (isClipMuted(clip)) continue; // 静音片段不出声
      const clipEnd = clip.start + clipLength(clip);
      if (clipEnd <= fromSample || clip.start >= endLimit) continue;
      const len = clipLength(clip);
      const skip = Math.max(0, fromSample - clip.start);
      const playedLen = Math.min(len - skip, endLimit - (clip.start + skip));
      if (playedLen <= 0) continue;
      const playAtProgram = clip.start + skip; // 本次播放的第一个节目样本

      const src = ctx.createBufferSource();
      src.buffer = bufferOf(clip.materialId);
      const gain = ctx.createGain();
      const scheduled = Math.max(startCtxTime, startCtxTime + (clip.start - fromSample) / SAMPLE_RATE);
      const playDur = playedLen / SAMPLE_RATE;

      if (duck !== null && clip.trackId === duck.musicTrackId) {
        // 配乐避让：把包络打成逐 ~10ms 的增益曲线，乘在片段增益之上
        const curve = buildDuckCurve(duck, playAtProgram, playedLen, clip.gain);
        if (playDur > 0.02 && typeof gain.gain.setValueCurveAtTime === 'function') {
          gain.gain.setValueCurveAtTime(curve, scheduled, playDur);
        } else {
          gain.gain.value = curve[Math.floor(curve.length / 2)] ?? clip.gain;
        }
      } else {
        gain.gain.value = clip.gain;
      }

      src.connect(gain).connect(ctx.destination);
      src.start(scheduled, (clip.sourceStart + skip) / SAMPLE_RATE, playDur);
      sources.push(src);
    }

    const session = { sessionId, sources };
    this.active = session;

    const totalDuration = (endLimit - fromSample) / SAMPLE_RATE;
    const stopAt = startCtxTime + totalDuration + 0.1;
    const tick = () => {
      if (this.active?.sessionId !== sessionId) return;
      const elapsed = Math.max(0, ctx.currentTime - startCtxTime + fromSeconds);
      const sample = Math.min(endLimit, Math.round(elapsed * SAMPLE_RATE));
      this.onHead?.(sample, true);
      if (ctx.currentTime >= stopAt) {
        this.stopInternal();
        this.onHead?.(Math.min(endLimit, Math.round((fromSeconds + totalDuration) * SAMPLE_RATE)), false);
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);

    return {
      sessionId,
      stop: () => {
        if (this.active?.sessionId === sessionId) this.stopInternal();
      },
    };
  }

  /** 仅移动播放头（暂停态定位） */
  seek(sample: number): void {
    this.stopInternal();
    this.onHead?.(sample, false);
  }

  private stopInternal(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this.active) {
      for (const s of this.active.sources) {
        try {
          s.onended = null;
          s.stop();
        } catch {
          /* 已停止的节点忽略 */
        }
        try {
          s.disconnect();
        } catch {
          /* ignore */
        }
      }
      this.active = null;
    }
  }

  stop(): void {
    this.stopInternal();
  }

  /** 工程切换：彻底停掉播放并关闭上下文，杜绝旧任务出声 */
  async dispose(): Promise<void> {
    this.stopInternal();
    if (this.ctx) {
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

export function clipAudibleRange(clip: Clip, fromSample: number): [number, number] | null {
  const end = clip.start + clipLength(clip);
  if (end <= fromSample) return null;
  return [Math.max(clip.start, fromSample), end];
}

/**
 * 把配乐避让包络打成 Web Audio GainNode 可用的曲线。
 * 以约 10ms 一格采样（480 样本），返回长度 >= 2 的 Float32Array（setValueCurveAtTime 要求）。
 * 每一格的增益 = 该节目位置包络值 × 片段增益；曲线首尾与包络片段端点对齐。
 */
export function buildDuckCurve(duck: DuckApply, programStart: number, playedLen: number, clipGain: number): Float32Array {
  const STEP = 480; // 10ms
  const steps = Math.max(2, Math.ceil(playedLen / STEP) + 1);
  const curve = new Float32Array(steps);
  for (let i = 0; i < steps; i += 1) {
    const pos = programStart + Math.min(playedLen - 1, i * STEP);
    curve[i] = duck.gainAt(pos) * clipGain;
  }
  // 曲线在片段尾端应回到最后一个真实样本附近，避免长片段尾部多压 10ms 以内
  curve[steps - 1] = duck.gainAt(programStart + playedLen - 1) * clipGain;
  return curve;
}
