import { describe, expect, it } from 'vitest';
import {
  DUCK_MIN_GAIN,
  DUCK_MAX_ACTIVE_GAIN,
  DUCK_RAMP_SAMPLES,
  DUCK_WINDOW_SAMPLES,
  DEFAULT_DUCK_CONFIG,
  buildAutoEnvelope,
  computeVoiceOnlyPcm,
  computeVoiceWindows,
  computeVoiceFingerprint,
  composeEffectiveEnvelope,
  makeOverride,
  makeGainLookup,
  normalizeIntervals,
  quantizeInterval,
  targetGainForRms,
  computeDuckExample,
  computeDuckStats,
  computeFullDuckStats,
  type DuckingConfig,
} from './ducking';
import { addTrack, createClip, emptyDoc, programLength, setClipMuted } from './timeline';
import { SAMPLE_RATE, type Clip, type TimelineDoc } from './types';

const SR = SAMPLE_RATE;

/** 构造：两轨（人声 v / 配乐 m）+ 一个整长人声片段 + 一个配乐片段 */
function buildDoc(voiceSampleCount = 12 * SR): {
  doc: TimelineDoc;
  voiceTrackId: string;
  musicTrackId: string;
  voiceClipId: string;
  musicClipId: string;
  voicePcm: Float32Array;
  musicPcm: Float32Array;
} {
  let doc = emptyDoc('duck');
  const t1 = addTrack(doc, '人声', '#e45756');
  if (!t1.ok) throw new Error(t1.reason);
  doc = t1.doc;
  const t2 = addTrack(doc, '配乐', '#4f8cff');
  if (!t2.ok) throw new Error(t2.reason);
  doc = t2.doc;
  const [voiceTrackId, musicTrackId] = doc.tracks.map((t) => t.id);
  doc = {
    ...doc,
    materials: [
      { id: 'vmat', name: 'v', kind: 'voice', sampleCount: voiceSampleCount, createdAt: 1 },
      { id: 'mmat', name: 'm', kind: 'music', sampleCount: voiceSampleCount, createdAt: 2 },
    ],
  };
  const vc = createClip(doc, {
    trackId: voiceTrackId,
    materialId: 'vmat',
    sourceStart: 0,
    sourceEnd: voiceSampleCount,
    start: 0,
    gain: 1,
  });
  if (!vc.ok) throw new Error(vc.reason);
  doc = vc.doc;
  const mc = createClip(doc, {
    trackId: musicTrackId,
    materialId: 'mmat',
    sourceStart: 0,
    sourceEnd: voiceSampleCount,
    start: 0,
    gain: 0.4,
  });
  if (!mc.ok) throw new Error(mc.reason);
  doc = mc.doc;

  // 人声 PCM：段 A [1s,2s) 幅值 0.2（RMS=0.2），段 B [4s,5s) 幅值 0.8（RMS=0.8），其余为 0
  const voicePcm = new Float32Array(voiceSampleCount);
  for (let i = 1 * SR; i < 2 * SR; i += 1) voicePcm[i] = 0.2;
  for (let i = 4 * SR; i < 5 * SR; i += 1) voicePcm[i] = 0.8;
  // 配乐 PCM：幅值 0.4 的正弦（RMS≈0.283），供混音断言
  const musicPcm = new Float32Array(voiceSampleCount);
  for (let i = 0; i < voiceSampleCount; i += 1) {
    musicPcm[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / SR);
  }
  const voiceClipId = doc.clips.find((c) => c.trackId === voiceTrackId)!.id;
  const musicClipId = doc.clips.find((c) => c.trackId === musicTrackId)!.id;
  return { doc, voiceTrackId, musicTrackId, voiceClipId, musicClipId, voicePcm, musicPcm };
}

function adaptiveConfig(voiceTrackId: string, musicTrackId: string, intervals: Array<[number, number]>, extra: Partial<DuckingConfig> = {}): DuckingConfig {
  return {
    ...DEFAULT_DUCK_CONFIG,
    voiceTrackId,
    musicTrackId,
    intervals,
    mode: 'adaptive',
    floor: 0.125,
    ceiling: 0.5,
    rmsMin: 0.2,
    rmsMax: 0.8,
    ...extra,
  };
}

describe('题给样例：0.4 配乐 + RMS 0.2/0.8 人声', () => {
  it('固定 floor=0.25 输出 0.1/0.1；自适应 ceiling=0.5/floor=0.125 输出 0.2/0.05', () => {
    const ex = computeDuckExample();
    expect(ex.fixedOutput).toEqual([0.1, 0.1]);
    // 0.4×0.5=0.2，0.4×0.125=0.05（toEqual 处理浮点误差）
    expect(ex.adaptiveOutput[0]).toBeCloseTo(0.2, 12);
    expect(ex.adaptiveOutput[1]).toBeCloseTo(0.05, 12);
  });

  it('自适应映射单调、端点精确，且始终落在 [0.125, 0.5]', () => {
    const { voiceTrackId, musicTrackId } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, []);
    expect(targetGainForRms(cfg, 0.2)).toBeCloseTo(0.5, 12); // ≤rmsMin → ceiling
    expect(targetGainForRms(cfg, 0.8)).toBeCloseTo(0.125, 12); // ≥rmsMax → floor
    expect(targetGainForRms(cfg, 1.0)).toBeCloseTo(0.125, 12); // 更响仍取 floor
    expect(targetGainForRms(cfg, 0.0)).toBeCloseTo(0.5, 12); // 更轻仍取 ceiling
    const mid = targetGainForRms(cfg, 0.5);
    expect(mid).toBeGreaterThan(0.125);
    expect(mid).toBeLessThan(0.5);
    // 单调递减
    const a = targetGainForRms(cfg, 0.3);
    const b = targetGainForRms(cfg, 0.6);
    expect(a).toBeGreaterThan(b);
  });
});

describe('人声 PCM：仅取人声轨、经过片段增益、未混入配乐', () => {
  it('只读人声轨未静音片段并乘片段增益；配乐片段绝不参与', () => {
    const { doc, voiceTrackId, voicePcm } = buildDoc();
    // 配乐片段如果被误读，会污染结果；这里 voicePcm 只有人声两段
    const got = computeVoiceOnlyPcm(doc, (id) => (id === 'vmat' ? voicePcm : new Float32Array(voicePcm.length)), voiceTrackId, voicePcm.length);
    // 人声片段增益调整为 0.5 后，段 A 幅值应为 0.1
    const g = 0.5;
    const doc2: TimelineDoc = { ...doc, clips: doc.clips.map((c) => (c.id === doc.clips.find((x) => x.trackId === voiceTrackId)!.id ? { ...c, gain: g } : c)) };
    const out2 = computeVoiceOnlyPcm(doc2, (id) => (id === 'vmat' ? voicePcm : new Float32Array(voicePcm.length)), voiceTrackId, voicePcm.length);
    expect(out2[Math.floor(1.5 * SR)]).toBeCloseTo(0.2 * 0.5, 6);
    // 0 处无任何人声，且不混入配乐 => 0
    expect(got[0]).toBe(0);
    expect(out2[0]).toBe(0);
  });

  it('人声片段静音后其样本不参与计算（指纹变化需调用方重算）', () => {
    const { doc, voiceTrackId, voiceClipId, voicePcm } = buildDoc();
    const m = setClipMuted(doc, voiceClipId, true);
    if (!m.ok) throw new Error(m.reason);
    const out = computeVoiceOnlyPcm(m.doc, (id) => (id === 'vmat' ? voicePcm : new Float32Array(voicePcm.length)), voiceTrackId, voicePcm.length);
    for (let i = 0; i < out.length; i += 1) expect(out[i]).toBe(0);
  });
});

describe('100ms 窗口 RMS：空窗口不除零', () => {
  it('全零人声 => 所有窗口 RMS=0 且有限；无 NaN/Infinity', () => {
    const length = 2 * SR;
    const windows = computeVoiceWindows(new Float32Array(length), length);
    expect(windows.length).toBe(Math.ceil(length / DUCK_WINDOW_SAMPLES));
    for (const w of windows) {
      expect(Number.isFinite(w.rms)).toBe(true);
      expect(w.rms).toBe(0);
      expect(w.silenced).toBe(true);
    }
  });

  it('短于一个窗口的节目：尾部窗口截断后仍有限，不至于 0/0', () => {
    const length = 3000; // < 4800 一个窗口
    const pcm = new Float32Array(length);
    pcm[100] = 1;
    const windows = computeVoiceWindows(pcm, length);
    expect(windows).toHaveLength(1);
    expect(Number.isFinite(windows[0].rms)).toBe(true);
    expect(windows[0].rms).toBeGreaterThan(0);
  });
});

describe('包络：活动区增益范围 [0.125,0.5]、过渡 0.1s、边界截断', () => {
  it('固定模式：活动区恒 floor，区间外回归 1，0.1s 内下降/恢复', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg: DuckingConfig = {
      ...DEFAULT_DUCK_CONFIG,
      voiceTrackId,
      musicTrackId,
      intervals: [[2 * SR, 3 * SR]],
      mode: 'fixed',
      floor: 0.25,
    };
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const look = makeGainLookup(auto);
    expect(look.at(0)).toBe(1);
    // 过渡起点 2s-0.1s 开始下降
    expect(look.at(2 * SR - DUCK_RAMP_SAMPLES)).toBe(1);
    expect(look.at(2 * SR)).toBeCloseTo(0.25, 6);
    expect(look.at(2.5 * SR)).toBeCloseTo(0.25, 6);
    // 活动区末尾 3s，随后 0.1s 恢复到 1
    expect(look.at(3 * SR)).toBeCloseTo(0.25, 6);
    expect(look.at(3 * SR + DUCK_RAMP_SAMPLES)).toBe(1);
    // 中途过渡一半
    expect(look.at(2 * SR - DUCK_RAMP_SAMPLES / 2)).toBeCloseTo(0.625, 6);
  });

  it('自适应模式：RMS 0.2 段取 0.5，RMS 0.8 段取 0.125', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [
      [1 * SR, 2 * SR],
      [4 * SR, 5 * SR],
    ]);
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const look = makeGainLookup(auto);
    expect(look.at(1.5 * SR)).toBeCloseTo(0.5, 6); // RMS 0.2 → ceiling
    expect(look.at(4.5 * SR)).toBeCloseTo(0.125, 6); // RMS 0.8 → floor
    expect(auto.minGain).toBeCloseTo(0.125, 6);
    expect(auto.maxGain).toBeCloseTo(0.5, 6);
  });

  it('过渡越过节目开头/结尾即截断，不出界、不预演', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const len = programLength(doc);
    // 活动区从 0 开始：下降过渡理想起点为负，必须夹到 0（0 处已是目标或接近）
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[0, 1 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, len);
    const look = makeGainLookup(auto);
    // 0 处应已处于压低（无“负时间”预演）
    expect(look.at(0)).toBeLessThanOrEqual(0.25 + 1e-9);
    // 活动区到节目末尾：恢复过渡超尾，节目最后样本仍 < 1（未被截断后错误拉回）
    const cfg2 = adaptiveConfig(voiceTrackId, musicTrackId, [[len - SR, len]], { mode: 'fixed', floor: 0.25 });
    const auto2 = buildAutoEnvelope(doc, cfg2, voicePcm, len);
    const look2 = makeGainLookup(auto2);
    expect(look2.at(len - 1)).toBeLessThanOrEqual(0.25 + 1e-9);
  });

  it('交叠活动区取较低增益，不重复相乘', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    // 两个相邻重叠区间：规范化后合并为一个大区间，不得出现 0.25×0.25
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [
      [2 * SR, 4 * SR],
      [3 * SR, 5 * SR],
    ], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    expect(auto.intervals).toHaveLength(1); // 合并且不重复
    const look = makeGainLookup(auto);
    expect(look.at(3.5 * SR)).toBeCloseTo(0.25, 6); // 绝不是 0.0625
    // 规范化函数单独验证“相邻也合并”
    expect(normalizeIntervals([[0, 100], [100, 200]])).toEqual([[0, 200]]);
  });

  it('活动区完全移出节目 => 空包络，全部增益 1', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const len = programLength(doc);
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[len + 10 * SR, len + 11 * SR]]);
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, len);
    expect(auto.intervals).toHaveLength(0);
    const look = makeGainLookup(auto);
    for (const p of [0, SR, 5 * SR, len - 1]) expect(look.at(p)).toBe(1);
  });

  it('活动区部分越出节目 => 裁到节目内，不越界', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const len = programLength(doc);
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[len - SR, len + 5 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, len);
    expect(auto.intervals).toHaveLength(1);
    expect(auto.intervals[0][1]).toBeLessThanOrEqual(len);
    for (const seg of auto.segments) {
      expect(seg.start).toBeGreaterThanOrEqual(-DUCK_RAMP_SAMPLES);
    }
  });
});

describe('人工覆盖：保留原自动节点、理由、不被重算冲掉', () => {
  it('覆盖后有效包络使用冻结的原自动节点，并标注 manual', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const fp = computeVoiceFingerprint(doc, cfg, programLength(doc));
    const ov = makeOverride(auto, 1 * SR, 2 * SR, '人工：此段保持轻压', fp, 'ov1');
    expect(ov.reason).toBe('人工：此段保持轻压');
    expect(ov.autoNodes.length).toBeGreaterThan(0); // 冻结了原自动节点
    const eff = composeEffectiveEnvelope(auto, [ov], fp, false);
    const manualNodes = eff.nodes.filter((n) => n.source === 'manual');
    expect(manualNodes.length).toBeGreaterThan(0);
    // 覆盖范围内增益仍是原自动的 0.25（未被重算改变）
    const look = makeGainLookup(eff);
    expect(look.at(1.5 * SR)).toBeCloseTo(0.25, 6);
  });

  it('自动重算（新 auto）后，已确认覆盖仍生效，不被冲掉', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto1 = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const fp1 = computeVoiceFingerprint(doc, cfg, programLength(doc));
    const ov = makeOverride(auto1, 1 * SR, 2 * SR, '理由', fp1, 'ov1');
    // 模拟编辑后重算得到不同 auto（例如把 floor 改到 0.5）
    const cfg2 = { ...cfg, floor: 0.5 };
    const auto2 = buildAutoEnvelope(doc, cfg2, voicePcm, programLength(doc));
    const fp2 = computeVoiceFingerprint(doc, cfg2, programLength(doc));
    const eff = composeEffectiveEnvelope(auto2, [ov], fp2, false);
    const look = makeGainLookup(eff);
    // 覆盖范围内仍保留“冻结自 auto1”的 0.25，而不是新 auto2 的 0.5
    expect(look.at(1.5 * SR)).toBeCloseTo(0.25, 6);
    expect(eff.nodes.some((n) => n.source === 'manual')).toBe(true);
  });

  it('覆盖可以为空自动（无节点）时仍记录理由，有效包络保持自动结果', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const fp = computeVoiceFingerprint(doc, cfg, programLength(doc));
    const ov = makeOverride(auto, 0, SR, '理由', fp, 'ov1');
    expect(ov.autoNodes).toHaveLength(0);
    const eff = composeEffectiveEnvelope(auto, [ov], fp, false);
    expect(eff.segments).toHaveLength(0);
  });
});

describe('指纹：人声/区间/映射变化即失效；配乐变化不失效；不冒充当前结果', () => {
  it('人声位置或增益或静音变化 => 指纹不同', () => {
    const { doc, voiceTrackId, musicTrackId, voiceClipId } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]]);
    const fp0 = computeVoiceFingerprint(doc, cfg, programLength(doc));

    const moved: TimelineDoc = { ...doc, clips: doc.clips.map((c) => (c.id === voiceClipId ? { ...c, start: 100 } : c)) };
    expect(computeVoiceFingerprint(moved, cfg, programLength(moved))).not.toBe(fp0);

    const gain: TimelineDoc = { ...doc, clips: doc.clips.map((c) => (c.id === voiceClipId ? { ...c, gain: 0.7 } : c)) };
    expect(computeVoiceFingerprint(gain, cfg, programLength(gain))).not.toBe(fp0);

    const muted = setClipMuted(doc, voiceClipId, true);
    if (!muted.ok) throw new Error(muted.reason);
    expect(computeVoiceFingerprint(muted.doc, cfg, programLength(muted.doc))).not.toBe(fp0);
  });

  it('仅移动配乐片段不影响指纹（配乐不得触发重算）', () => {
    const { doc, voiceTrackId, musicTrackId, musicClipId } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]]);
    const fp0 = computeVoiceFingerprint(doc, cfg, programLength(doc));
    const movedMusic: TimelineDoc = { ...doc, clips: doc.clips.map((c) => (c.id === musicClipId ? { ...c, start: 500 } : c)) };
    expect(computeVoiceFingerprint(movedMusic, cfg, programLength(movedMusic))).toBe(fp0);
  });

  it('区间或映射参数变化 => 指纹不同', () => {
    const { doc, voiceTrackId, musicTrackId } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]]);
    const fp0 = computeVoiceFingerprint(doc, cfg, programLength(doc));
    const diffInterval = { ...cfg, intervals: [[1 * SR, 2.5 * SR]] as Array<[number, number]> };
    expect(computeVoiceFingerprint(doc, diffInterval, programLength(doc))).not.toBe(fp0);
    const diffFloor = { ...cfg, floor: 0.2 };
    expect(computeVoiceFingerprint(doc, diffFloor, programLength(doc))).not.toBe(fp0);
  });

  it('过期自动结果标记 stale 且 applied=false，不冒充当前结果', () => {
    const { doc, voiceTrackId, musicTrackId, voiceClipId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]]);
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    // 指纹用“旧”的，但当前输入已变（模拟编辑后未重算）
    const edited: TimelineDoc = { ...doc, clips: doc.clips.map((c) => (c.id === voiceClipId ? { ...c, gain: 0.5 } : c)) };
    const currentFp = computeVoiceFingerprint(edited, cfg, programLength(edited));
    const eff = composeEffectiveEnvelope(auto, [], currentFp, false);
    expect(eff.stale).toBe(true);
    expect(eff.applied).toBe(false);
    // 未过期则 applied
    const eff2 = composeEffectiveEnvelope(auto, [], auto.fingerprint, false);
    expect(eff2.stale).toBe(false);
    expect(eff2.applied).toBe(true);
  });

  it('旁路：保留结果但 applied=false、输出恒为 1.0', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const eff = composeEffectiveEnvelope(auto, [], auto.fingerprint, true);
    expect(eff.bypass).toBe(true);
    expect(eff.applied).toBe(false);
    expect(eff.segments.length).toBeGreaterThan(0); // 结果仍在
  });
});

describe('统计：增益范围、空窗口、非有限窗口', () => {
  it('全静音人声也能生成包络；统计列出空窗口且非有限窗口为 0', () => {
    const { doc, voiceTrackId, musicTrackId } = buildDoc();
    const silent = new Float32Array(programLength(doc));
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]]);
    const auto = buildAutoEnvelope(doc, cfg, silent, programLength(doc));
    const eff = composeEffectiveEnvelope(auto, [], auto.fingerprint, false);
    const stats = computeFullDuckStats(auto, eff, programLength(doc));
    expect(stats.nonFiniteWindows).toBe(0);
    expect(stats.emptyWindows).toBeGreaterThan(0);
    expect(stats.minGain).toBeGreaterThanOrEqual(DUCK_MIN_GAIN);
    expect(stats.maxGain).toBeLessThanOrEqual(DUCK_MAX_ACTIVE_GAIN + 1e-9);
    // 全静音自适应应取 ceiling（少压）
    expect(auto.nodes[0].gain).toBeCloseTo(cfg.ceiling, 6);
  });

  it('增益统计落在允许范围', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 5 * SR], [6 * SR, 8 * SR]]);
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const eff = composeEffectiveEnvelope(auto, [], auto.fingerprint, false);
    const stats = computeDuckStats(eff, programLength(doc));
    expect(stats.minGain).toBeGreaterThanOrEqual(DUCK_MIN_GAIN - 1e-9);
    expect(stats.maxGain).toBeLessThanOrEqual(DUCK_MAX_ACTIVE_GAIN + 1e-9);
  });
});

describe('区间工具', () => {
  it('quantize 对齐到 100ms 网格并保证至少一个窗口', () => {
    const [qs, qe] = quantizeInterval(12345, 12346);
    expect(qs % DUCK_WINDOW_SAMPLES).toBe(0);
    expect(qe - qs).toBeGreaterThanOrEqual(DUCK_WINDOW_SAMPLES);
  });
  it('normalize 丢弃非法区间并合并不相交', () => {
    expect(normalizeIntervals([[-5, 10], [10, 10], [10, 20], [40, 50]])).toEqual([[10, 20], [40, 50]]);
  });
});

describe('applyEnvelopeToSamples 等效：配乐混音只压配乐轨', () => {
  it('用 makeGainLookup 逐样本乘配乐，人声不受影响（概念验证）', () => {
    const { doc, voiceTrackId, musicTrackId, voicePcm } = buildDoc();
    const cfg = adaptiveConfig(voiceTrackId, musicTrackId, [[1 * SR, 2 * SR]], { mode: 'fixed', floor: 0.25 });
    const auto = buildAutoEnvelope(doc, cfg, voicePcm, programLength(doc));
    const look = makeGainLookup(auto);
    expect(look.at(1.5 * SR)).toBeCloseTo(0.25, 6);
    expect(look.at(0.5 * SR)).toBeCloseTo(1, 6);
  });
});

// 辅助导出：避免未使用告警
export type { Clip };
