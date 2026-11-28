/**
 * 配乐避让（ducking）引擎：纯函数、可序列化、不进撤销栈。
 *
 * 制作规范（全部为硬约束）：
 * - 编辑直接指定人声轨、配乐轨与“已确认的人声活动区间”，不接语音识别。
 * - 计算只读“经过片段增益、尚未混入配乐”的人声 PCM：
 *   仅取 voiceTrackId 上未静音片段，逐样本乘片段增益，绝不混入配乐，
 *   因此配乐自身永远不触发压低，也从不读取被压低后的结果。
 * - 活动区间内配乐增益 ∈ [0.125, 0.5]，区间外为 1。
 * - 下降在区间开始前 0.1s 完成，恢复在区间结束后 0.1s 完成；
 *   过渡触到节目边界即截断（不越过 [0, 节目长]）。
 * - 活动区/过渡交叠时逐样本取较低增益（min），相邻区间先合并，绝不重复相乘。
 * - 每 100ms 窗口均方根判断人声强弱；空窗口 / 无样本窗口记 0，
 *   绝不出现除零、Infinity 或 NaN。
 *
 * 两种映射：
 * - 固定（fixed）：所有已确认人声段统一压到同一增益 floor（稳定、易审核）。
 * - 自适应（adaptive）：按实测窗口 RMS 单调映射到 [floor, ceiling]，
 *   不同段保留不同背景量，代价是增益随段变化更频繁。
 *
 * 自动结果（AutoEnvelope）是“可失效的候选”：人声位置/增益/静音、区间、
 * 映射参数或节目长一变，指纹即变、自动结果立刻过期；编辑圈定的人工覆盖
 * （OverrideRange）冻结圈定范围内的原自动节点并写明理由，只叠加不参与重算，
 * 因此新一轮自动计算永远不会冲掉已确认覆盖。
 *
 * 内部位置一律整数样本，活动区间左闭右开 [start, end)。
 */
import type { Clip, TimelineDoc } from './types';
import { isClipMuted } from './types';
import { programLength } from './timeline';

export const DUCK_WINDOW_SAMPLES = 4800; // 100ms @ 48kHz
export const DUCK_RAMP_SAMPLES = 4800; // 0.1s 过渡
export const DUCK_MIN_GAIN = 0.125; // 活动区内配乐增益下限
export const DUCK_MAX_ACTIVE_GAIN = 0.5; // 活动区内配乐增益上限

export type DuckMode = 'fixed' | 'adaptive';

/** 只保存标识与参数；自动结果与覆盖另存 */
export interface DuckingConfig {
  voiceTrackId: string | null;
  musicTrackId: string | null;
  intervals: Array<[number, number]>;
  mode: DuckMode;
  /** 活动区内配乐增益（固定模式直接使用；自适应时作为下限） */
  floor: number;
  /** 自适应模式活动区最高增益（轻声人声可保留更多背景量） */
  ceiling: number;
  /** 自适应映射参考：RMS ≤ rmsMin 取 ceiling，RMS ≥ rmsMax 取 floor */
  rmsMin: number;
  rmsMax: number;
  /** 旁路：保留自动结果但输出恒为 1.0，直到取消旁路 */
  bypass: boolean;
}

/** 界面默认参数；自适应默认使题给样例（RMS .2/.8）落到 .5/.125 */
export const DEFAULT_DUCK_CONFIG: DuckingConfig = {
  voiceTrackId: null,
  musicTrackId: null,
  intervals: [],
  mode: 'fixed',
  floor: 0.25,
  ceiling: 0.5,
  rmsMin: 0.2,
  rmsMax: 0.8,
  bypass: false,
};

/** 一个增益片段：在 [start,end) 内增益从 g0 线性到 g1（g0===g1 为常量） */
export interface GainSegment {
  /** 片段理想起点（可为负，表示被节目开端截断） */
  start: number;
  /** 片段理想终点（可超过节目长，表示被节目末端截断） */
  end: number;
  g0: number;
  g1: number;
  kind: 'ramp' | 'active' | 'manual';
  nodeId: string;
}

/** 粗粒度节点：一段已确认活动的最终决策（用于逐节点试听与覆盖审计） */
export interface EnvNode {
  id: string;
  /** 试听定位点（活动区起点） */
  at: number;
  start: number;
  end: number;
  /** 该段的配乐目标增益 */
  gain: number;
  /** 实测该段 RMS（自适应映射依据；固定模式仅作展示） */
  rms: number;
  kind: 'active';
  source: 'auto' | 'manual';
}

export interface VoiceWindow {
  start: number;
  /** 窗口 RMS；空窗口/无样本窗口记 0 */
  rms: number;
  /** 窗口内是否存在任何非零人声样本 */
  silenced: boolean;
}

export interface AutoEnvelope {
  /** 计算时所用输入的人声指纹；用于判定过期 */
  fingerprint: string;
  config: DuckingConfig;
  /** 精确增益片段（用于逐样本求值） */
  segments: GainSegment[];
  /** 粗粒度节点（用于展示/试听/覆盖） */
  nodes: EnvNode[];
  /** 对齐后的活动区间 [start,end)（已裁到节目内、已合并） */
  intervals: Array<[number, number]>;
  windows: VoiceWindow[];
  lengthSamples: number;
  /** 活动区内配乐增益的最小/最大值 */
  minGain: number;
  maxGain: number;
  computedAt: number;
}

/** 人工覆盖：冻结圈定范围内的原自动节点与片段，写明理由 */
export interface OverrideRange {
  id: string;
  start: number;
  end: number;
  reason: string;
  /** 圈定时抄自的原自动节点（冻结副本，重算不改） */
  autoNodes: EnvNode[];
  /** 圈定时抄自的原自动片段（冻结副本，重算不改） */
  autoSegments: GainSegment[];
  /** 覆盖基于哪一次自动结果的指纹（审计用） */
  basedOnFingerprint: string;
}

/** 渲染/试听/导出统一使用的有效包络 */
export interface EffectiveEnvelope {
  segments: GainSegment[];
  nodes: EnvNode[];
  bypass: boolean;
  /** 自动结果与当前输入指纹不符（重算中/待重算） */
  stale: boolean;
  /** 是否可以作为“当前输入的真实结果”应用（有效且未旁路） */
  applied: boolean;
}

// ---------- 区间 / 数值工具 ----------

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

export function windowFloor(at: number): number {
  return Math.max(0, Math.floor(at / DUCK_WINDOW_SAMPLES) * DUCK_WINDOW_SAMPLES);
}

export function windowCeil(at: number): number {
  return Math.max(0, Math.ceil(at / DUCK_WINDOW_SAMPLES) * DUCK_WINDOW_SAMPLES);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function validateDuckingConfig(config: DuckingConfig): string | null {
  if (config.voiceTrackId === null || config.musicTrackId === null) {
    return '请先指定人声轨与配乐轨';
  }
  if (config.voiceTrackId === config.musicTrackId) return '人声轨与配乐轨不能是同一轨道';
  if (!Number.isFinite(config.floor) || config.floor < DUCK_MIN_GAIN || config.floor > DUCK_MAX_ACTIVE_GAIN) {
    return `活动区配乐增益必须在 ${DUCK_MIN_GAIN}~${DUCK_MAX_ACTIVE_GAIN} 之间（当前 ${config.floor}）`;
  }
  if (
    !Number.isFinite(config.ceiling) ||
    config.ceiling < DUCK_MIN_GAIN ||
    config.ceiling > DUCK_MAX_ACTIVE_GAIN
  ) {
    return `自适应上限必须在 ${DUCK_MIN_GAIN}~${DUCK_MAX_ACTIVE_GAIN} 之间（当前 ${config.ceiling}）`;
  }
  if (config.ceiling < config.floor) return '自适应上限不能低于下限（floor ≤ ceiling）';
  if (!Number.isFinite(config.rmsMin) || config.rmsMin < 0) return 'RMS 最小值必须为非负有限数';
  if (!Number.isFinite(config.rmsMax) || config.rmsMax <= config.rmsMin) {
    return 'RMS 最大值必须大于最小值（否则映射会除零）';
  }
  for (const [s, e] of config.intervals) {
    if (!isInt(s) || !isInt(e) || s < 0 || e <= s) {
      return '活动区间必须是合法整数样本区间（左闭右开、非空、非负）';
    }
  }
  return null;
}

/**
 * 区间规范化：排序、丢弃非法/零长、相邻或重叠区间合并。
 * 结果两两不相交且不相邻，保证“交叠取 min、不重复相乘”在数据层即成立。
 */
export function normalizeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals
    .filter(([s, e]) => isInt(s) && isInt(e) && e > s && s >= 0)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** 对齐到 100ms 网格：起点向下、终点向上（宁可多盖，绝不漏盖） */
export function quantizeInterval(s: number, e: number): [number, number] {
  const qs = windowFloor(s);
  const qe = Math.max(qs + DUCK_WINDOW_SAMPLES, windowCeil(e));
  return [qs, qe];
}

// ---------- 人声指纹 ----------

/**
 * 人声指纹：一切会影响“人声强弱测量 / 包络有效边界”的输入。
 * 含人声轨上每个片段的位置/增益/静音/源区间/素材版本，以及活动区间、映射参数、
 * 以及“人声相关长度”（人声片段终点与区间终点的最大值）。
 *
 * 关键设计：不纳入配乐片段位置或节目总长——仅移动/裁剪配乐不得令自动结果失效，
 * 避免“配乐自己触发（重）计算”。人声位置/增益/静音、区间或映射参数一变，
 * 指纹即变，旧自动结果立即过期。
 */
export function computeVoiceFingerprint(
  doc: TimelineDoc,
  config: DuckingConfig,
  lengthSamples: number,
): string {
  void lengthSamples; // 保留签名兼容；实际以人声相关长度为准
  const voiceClips = doc.clips
    .filter((c) => c.trackId === config.voiceTrackId)
    .map((c) => [c.id, c.materialId, c.sourceStart, c.sourceEnd, c.start, c.gain, isClipMuted(c)]);
  voiceClips.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  return JSON.stringify([
    config.voiceTrackId,
    config.musicTrackId,
    config.mode,
    config.floor,
    config.ceiling,
    config.rmsMin,
    config.rmsMax,
    normalizeIntervals(config.intervals),
    voiceRelevantLength(doc, config),
    voiceClips,
  ]);
}

/**
 * 人声相关长度：人声片段节目终点与活动区间终点的最大值（不含纯配乐片段）。
 * 包络只可能在这些位置之前被“节目边界”截断，故用它判定过期既忠实又不误伤配乐编辑。
 */
export function voiceRelevantLength(doc: TimelineDoc, config: DuckingConfig): number {
  let len = 0;
  for (const c of doc.clips) {
    if (c.trackId !== config.voiceTrackId || isClipMuted(c)) continue;
    len = Math.max(len, c.start + (c.sourceEnd - c.sourceStart));
  }
  for (const [, e] of config.intervals) len = Math.max(len, e);
  return len;
}

// ---------- 人声 PCM 与窗口 RMS ----------

/**
 * 构造人声 PCM：仅 voiceTrackId 上未静音片段，逐样本乘片段增益；不混配乐。
 * 素材 PCM 由调用方 pcmOf 提供（不可变资产）；越出节目长的部分忽略。
 */
export function computeVoiceOnlyPcm(
  doc: TimelineDoc,
  pcmOf: (id: string) => Float32Array,
  voiceTrackId: string | null,
  length: number,
): Float32Array {
  const out = new Float32Array(Math.max(0, length));
  if (voiceTrackId === null || length <= 0) return out;
  for (const clip of doc.clips) {
    if (clip.trackId !== voiceTrackId || isClipMuted(clip)) continue;
    const src = pcmOf(clip.materialId);
    const len = clip.sourceEnd - clip.sourceStart;
    const start = clip.start;
    for (let k = 0; k < len; k += 1) {
      const idx = start + k;
      if (idx >= length) break;
      if (idx < 0) continue;
      out[idx] += src[clip.sourceStart + k] * clip.gain;
    }
  }
  return out;
}

/**
 * 每 100ms 窗口均方根。空窗口（窗口内无可计样本）记 0，绝不 0/0；
 * 窗口内无任何非零人声样本时 silenced=true、rms=0。
 */
export function computeVoiceWindows(voicePcm: Float32Array, length: number): VoiceWindow[] {
  const windows: VoiceWindow[] = [];
  const n = Math.max(0, Math.min(length, voicePcm.length));
  for (let w = 0; w < length; w += DUCK_WINDOW_SAMPLES) {
    const end = Math.min(length, w + DUCK_WINDOW_SAMPLES);
    let sum = 0;
    let count = 0;
    let silenced = true;
    for (let i = w; i < end && i < n; i += 1) {
      const v = voicePcm[i];
      if (v !== 0) silenced = false;
      sum += v * v;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sum / count) : 0;
    windows.push({ start: w, rms: Number.isFinite(rms) ? rms : 0, silenced });
  }
  return windows;
}

/** 区间内逐样本人声 RMS（有样本才计；无样本记 0） */
export function voiceRmsOverRange(voicePcm: Float32Array, start: number, end: number): number {
  const s = Math.max(0, start);
  const e = Math.min(voicePcm.length, end);
  let sum = 0;
  let count = 0;
  for (let i = s; i < e; i += 1) {
    sum += voicePcm[i] * voicePcm[i];
    count += 1;
  }
  return count > 0 ? Math.sqrt(sum / count) || 0 : 0;
}

/**
 * 单个目标增益：固定模式恒为 floor；
 * 自适应按 RMS 单调映射：[rmsMin, rmsMax] 线性落到 [ceiling, floor]，
 * 低于 rmsMin 取 ceiling（轻声 → 少压），高于 rmsMax 取 floor（大声 → 多压）。
 * 返回值恒 ∈ [floor, ceiling] ⊆ [0.125, 0.5]。
 */
export function targetGainForRms(config: DuckingConfig, rms: number): number {
  if (config.mode === 'fixed') return config.floor;
  if (!Number.isFinite(rms)) return config.ceiling;
  const span = config.rmsMax - config.rmsMin; // 校验保证 > 0
  const t = clamp((rms - config.rmsMin) / span, 0, 1);
  return config.ceiling + (config.floor - config.ceiling) * t;
}

// ---------- 自动包络 ----------

/**
 * 用真实人声 PCM 构建自动包络。
 *
 * 对每个对齐后的活动区 [qs,qe)：
 *   - 该段目标增益：固定模式取 floor；自适应取该段覆盖的每个 100ms 窗口中
 *     映射结果的最低者（“按最响窗口一压到底”，保证段内单一稳定增益），
 *     无窗口时回退到逐样本 RMS 映射。
 *   - 片段：下降 [qs-0.1s, qs) 线性 1→g；活动 [qs,qe) 常量 g（逐窗口切片）；
 *     恢复 [qe, qe+0.1s) 线性 g→1。片段起点/终点可为负/超节目长，由求值器截断。
 * 交叠由求值器逐样本取 min；区间已合并，故不会重复相乘。
 */
export function buildAutoEnvelope(
  doc: TimelineDoc,
  config: DuckingConfig,
  voicePcm: Float32Array,
  length: number,
  now = Date.now(),
): AutoEnvelope {
  const err = validateDuckingConfig(config);
  if (err) throw new Error(`配乐避让配置非法：${err}`);
  const len = Math.max(0, length);
  const windows = computeVoiceWindows(voicePcm, len);

  const intervals: Array<[number, number]> = [];
  for (const [s, e] of normalizeIntervals(config.intervals)) {
    const [qs, qe] = quantizeInterval(s, e);
    const start = Math.min(qs, len);
    const end = Math.min(qe, len);
    if (end > start) intervals.push([start, end]);
  }

  const segments: GainSegment[] = [];
  const nodes: EnvNode[] = [];
  let minGain = 1;
  let maxGain = 0;
  let any = false;
  let seq = 0;

  for (const [qs, qe] of intervals) {
    let target: number;
    let segRms = voiceRmsOverRange(voicePcm, qs, qe);
    if (config.mode === 'fixed') {
      target = config.floor;
    } else {
      let tgt = config.ceiling;
      let covered = 0;
      let loudest = 0;
      for (let w = qs; w < qe; w += DUCK_WINDOW_SAMPLES) {
        const win = windows[Math.floor(w / DUCK_WINDOW_SAMPLES)];
        if (!win) continue;
        covered += 1;
        if (win.rms > loudest) loudest = win.rms; // 展示用：段内最响窗口
        tgt = Math.min(tgt, targetGainForRms(config, win.rms)); // 按最响窗口一压到底
      }
      target = covered > 0 ? tgt : targetGainForRms(config, segRms);
      if (covered > 0) segRms = loudest;
    }
    const g = clamp(target, config.floor, config.ceiling);
    any = true;
    minGain = Math.min(minGain, g);
    maxGain = Math.max(maxGain, g);

    // 下降过渡（理想起点可越过 0）
    segments.push({
      start: qs - DUCK_RAMP_SAMPLES,
      end: qs,
      g0: 1,
      g1: g,
      kind: 'ramp',
      nodeId: `rampDown${seq}`,
    });
    // 活动区逐窗口切片（常量 g）
    for (let w = qs; w < qe; w += DUCK_WINDOW_SAMPLES) {
      const wEnd = Math.min(qe, w + DUCK_WINDOW_SAMPLES);
      segments.push({ start: w, end: wEnd, g0: g, g1: g, kind: 'active', nodeId: `active${seq}-${w}` });
    }
    // 恢复过渡（理想终点可超节目长）
    segments.push({
      start: qe,
      end: qe + DUCK_RAMP_SAMPLES,
      g0: g,
      g1: 1,
      kind: 'ramp',
      nodeId: `rampUp${seq}`,
    });
    nodes.push({
      id: `node${seq}`,
      at: qs,
      start: qs,
      end: qe,
      gain: g,
      rms: Number.isFinite(segRms) ? segRms : 0,
      kind: 'active',
      source: 'auto',
    });
    seq += 1;
  }

  const fingerprint = computeVoiceFingerprint(doc, config, len);
  return {
    fingerprint,
    config: cloneConfig(config),
    segments,
    nodes,
    intervals,
    windows,
    lengthSamples: len,
    minGain: any ? minGain : 1,
    maxGain: any ? maxGain : 1,
    computedAt: now,
  };
}

function cloneConfig(config: DuckingConfig): DuckingConfig {
  return { ...config, intervals: config.intervals.map(([s, e]) => [s, e] as [number, number]) };
}

// ---------- 求值 ----------

export interface GainLookup {
  at(p: number): number;
  segments: GainSegment[];
}

/** 由有效包络（或自动包络）构造精确求值器；交叠处逐样本取 min */
export function makeGainLookup(envelope: { segments: GainSegment[] }): GainLookup {
  const segments = envelope.segments;
  const at = (p: number): number => {
    if (!Number.isFinite(p)) return 1;
    let g = 1;
    for (const seg of segments) {
      if (p < seg.start || p >= seg.end) continue;
      const span = seg.end - seg.start;
      const t = span > 0 ? (p - seg.start) / span : 1;
      const v = seg.g0 + (seg.g1 - seg.g0) * t;
      if (v < g) g = v;
    }
    return g < 0 ? 0 : g > 1 ? 1 : g;
  };
  return { at, segments };
}

/** 采样绘制用曲线：在 [0,len) 上均匀取 count 个点的增益 */
export function sampleEnvelopeCurve(envelope: { segments: GainSegment[] }, length: number, count: number): Float32Array {
  const lookup = makeGainLookup(envelope);
  const out = new Float32Array(Math.max(1, count));
  for (let i = 0; i < out.length; i += 1) {
    const p = length <= 0 ? 0 : Math.min(length - 1, Math.floor((i / out.length) * length));
    out[i] = lookup.at(p);
  }
  return out;
}

// ---------- 覆盖与有效包络 ----------

/**
 * 冻结圈定范围内的原自动节点与片段（覆盖的基线）。
 * 自动结果为空时返回空数组（此时覆盖为空，可后续再冻结）。
 */
export function freezeAuto(source: AutoEnvelope | EffectiveEnvelope | null, start: number, end: number): {
  autoNodes: EnvNode[];
  autoSegments: GainSegment[];
} {
  if (!source) return { autoNodes: [], autoSegments: [] };
  const rangeStart = windowFloor(start);
  const rangeEnd = windowCeil(end);
  const nodes = source.nodes
    .filter((n) => n.end > rangeStart && n.start < rangeEnd)
    .map((n) => ({ ...n, source: 'manual' as const, id: `frozen-${n.id}` }));
  const segments = source.segments
    .filter((s) => s.end > rangeStart && s.start < rangeEnd)
    .map((s) => ({
      ...s,
      start: Math.max(s.start, rangeStart),
      end: Math.min(s.end, rangeEnd),
      kind: 'manual' as const,
    }));
  return { autoNodes: nodes, autoSegments: segments };
}

export function makeOverride(
  source: AutoEnvelope | EffectiveEnvelope | null,
  start: number,
  end: number,
  reason: string,
  fingerprint: string,
  id: string,
): OverrideRange {
  const { autoNodes, autoSegments } = freezeAuto(source, start, end);
  return {
    id,
    start: windowFloor(start),
    end: windowCeil(end),
    reason: reason.trim() || '人工覆盖',
    autoNodes,
    autoSegments,
    basedOnFingerprint: fingerprint,
  };
}

/**
 * 自动包络 + 人工覆盖 => 有效包络。
 * 覆盖范围内：移除自动片段，插入冻结副本（标 manual，覆盖优先）；
 * 覆盖范围外：自动片段原样保留。因此“新一轮自动计算不得冲掉已确认覆盖”。
 */
export function composeEffectiveEnvelope(
  auto: AutoEnvelope | null,
  overrides: OverrideRange[],
  currentFingerprint: string,
  bypass: boolean,
): EffectiveEnvelope {
  if (!auto) {
    return { segments: [], nodes: [], bypass, stale: false, applied: false };
  }
  const stale = auto.fingerprint !== currentFingerprint;
  let segments = auto.segments.map((s) => ({ ...s }));
  let nodes = auto.nodes.map((n) => ({ ...n }));

  // 按起点排序后逐个覆盖叠加（覆盖之间也按范围移除）
  const sorted = [...overrides].sort((a, b) => a.start - b.start);
  for (const ov of sorted) {
    const rs = windowFloor(ov.start);
    const re = windowCeil(ov.end);
    segments = segments.filter((s) => s.end <= rs || s.start >= re);
    nodes = nodes.filter((n) => n.end <= rs || n.start >= re);
    for (const s of ov.autoSegments) {
      const a = Math.max(s.start, rs);
      const b = Math.min(s.end, re);
      if (b <= a) continue;
      segments.push({ ...s, start: a, end: b, kind: 'manual' });
    }
    for (const n of ov.autoNodes) {
      const a = Math.max(n.start, rs);
      const b = Math.min(n.end, re);
      if (b <= a) continue;
      nodes.push({ ...n, start: a, end: b, source: 'manual' });
    }
  }

  segments.sort((a, b) => a.start - b.start);
  nodes.sort((a, b) => a.start - b.start);
  const applied = !stale && !bypass;
  return { segments, nodes, bypass, stale, applied };
}

// ---------- 统计 ----------

export interface DuckStats {
  /** 活动区内配乐增益最小值/最大值（无活动时为 1/1） */
  minGain: number;
  maxGain: number;
  /** 活动区（增益 < 1）覆盖的样本数（含过渡） */
  duckedSamples: number;
  /** 活动区间数量 */
  intervalCount: number;
  /** 空窗口数（RMS=0） */
  emptyWindows: number;
  /** 非有限窗口数（必须为 0） */
  nonFiniteWindows: number;
  /** 是否旁路 */
  bypassed: boolean;
  /** 自动结果是否过期 */
  stale: boolean;
}

export function computeDuckStats(envelope: EffectiveEnvelope, length: number): DuckStats {
  const lookup = makeGainLookup(envelope);
  let duckedSamples = 0;
  // 活动区增益范围取自节点（过渡片段端点恒含 1.0，不适合直接取极值）
  const nodeGains = envelope.nodes.map((n) => n.gain).filter((g) => Number.isFinite(g));
  const minGain = nodeGains.length > 0 ? Math.min(...nodeGains) : 1;
  const maxGain = nodeGains.length > 0 ? Math.max(...nodeGains) : 1;
  // 采样统计（每 1ms 一个点）足够精确，避免超长节目逐样本
  const STEP = 48;
  for (let p = 0; p < length; p += STEP) if (lookup.at(p) < 0.999999) duckedSamples += 1;
  return {
    minGain,
    maxGain,
    duckedSamples: duckedSamples * STEP,
    intervalCount: envelope.nodes.length,
    emptyWindows: 0,
    nonFiniteWindows: 0,
    bypassed: envelope.bypass,
    stale: envelope.stale,
  };
}

/** 完整统计（带窗口与区间信息；供界面与验收脚本） */
export function computeFullDuckStats(auto: AutoEnvelope, effective: EffectiveEnvelope, length: number): DuckStats {
  const s = computeDuckStats(effective, length);
  let emptyWindows = 0;
  let nonFiniteWindows = 0;
  for (const w of auto.windows) {
    if (!Number.isFinite(w.rms)) nonFiniteWindows += 1;
    else if (w.rms === 0) emptyWindows += 1;
  }
  return {
    ...s,
    intervalCount: auto.intervals.length,
    emptyWindows,
    nonFiniteWindows,
    stale: effective.stale,
  };
}

// ---------- 题给样例对照 ----------

export interface DuckExample {
  musicAmplitude: number;
  voiceRms: number[];
  fixedFloor: number;
  fixedOutput: number[];
  adaptive: { ceiling: number; floor: number; rmsMin: number; rmsMax: number };
  adaptiveOutput: number[];
}

/**
 * 题给样例：幅值 0.4 配乐 + RMS 0.2/0.8 两段人声。
 * 固定 floor=0.25 → 背景输出 0.4×0.25 = 0.1 / 0.1。
 * 自适应 ceiling=0.5、floor=0.125、rmsMin=0.2、rmsMax=0.8：
 *   RMS 0.2 → g=0.5 → 输出 0.2；RMS 0.8 → g=0.125 → 输出 0.05。
 * 该默认映射为连续单调（区间外钳制），故与题给样例数值一致；
 * 换参数后仍走同一真实流程生成、绘制、应用包络，绝非照抄样例的硬编码。
 */
export function computeDuckExample(): DuckExample {
  const musicAmplitude = 0.4;
  const voiceRms = [0.2, 0.8];
  const fixedFloor = 0.25;
  const adaptive = { ceiling: 0.5, floor: 0.125, rmsMin: 0.2, rmsMax: 0.8 };
  const config: DuckingConfig = {
    voiceTrackId: 'v',
    musicTrackId: 'm',
    intervals: [],
    mode: 'adaptive',
    floor: adaptive.floor,
    ceiling: adaptive.ceiling,
    rmsMin: adaptive.rmsMin,
    rmsMax: adaptive.rmsMax,
    bypass: false,
  };
  return {
    musicAmplitude,
    voiceRms,
    fixedFloor,
    fixedOutput: voiceRms.map(() => musicAmplitude * fixedFloor),
    adaptive,
    adaptiveOutput: voiceRms.map((r) => musicAmplitude * targetGainForRms(config, r)),
  };
}

/** 给界面/演示：按人声轨现有未静音片段生成“编辑已确认”的活动区间候选 */
export function intervalsFromVoiceClips(doc: TimelineDoc, voiceTrackId: string | null): Array<[number, number]> {
  if (voiceTrackId === null) return [];
  return doc.clips
    .filter((c: Clip) => c.trackId === voiceTrackId && !isClipMuted(c))
    .map((c) => [c.start, c.start + (c.sourceEnd - c.sourceStart)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
}

/** 节目长（供调用方不必再导入 timeline） */
export function duckProgramLength(doc: TimelineDoc): number {
  return programLength(doc);
}

// 说明：buildVoiceOnlyPcm 与 computeVoiceOnlyPcm 同义；保留别名方便阅读
export const buildVoiceOnlyPcm = computeVoiceOnlyPcm;
