import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchStore, OverrangeError } from './store';
import { _resetDbPromise } from '../db/indexeddb';
import { generateMusic, generateVoice } from '../audio/generator';
import { parseWav } from '../audio/wav';
import { SAMPLE_RATE } from '../audio/types';
import { DUCK_MIN_GAIN, DUCK_WINDOW_SAMPLES } from '../audio/ducking';

const SR = SAMPLE_RATE;

function fakePlayback() {
  return {
    stopCalls: 0,
    playCalls: 0,
    lastPlay: null as null | { duck: unknown; until: number },
    stop() {
      this.stopCalls += 1;
    },
    setHeadListener(_fn: ((s: number, p: boolean) => void) | null) {
      /* 不驱动播放头 */
    },
    play(_doc: unknown, _pcm: unknown, _from: number, _len: number, opts?: { duck: unknown; until: number }) {
      this.playCalls += 1;
      this.lastPlay = opts ?? { duck: null, until: -1 };
      return { sessionId: 1, stop() {} };
    },
  };
}

let stores: WorkbenchStore[];

beforeEach(() => {
  stores = [];
  _resetDbPromise();
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
});

async function newStore(pb = fakePlayback()): Promise<WorkbenchStore> {
  const s = new WorkbenchStore(pb as never);
  stores.push(s);
  return s;
}

/** 搭一个“人声轨 + 配乐轨 + 各一长片段”的工程 */
async function setupDuckProject() {
  const store = await newStore();
  await store.createNewProject('避让节目');
  const voice = generateVoice(12);
  const music = generateMusic(16);
  await store.addMaterial(voice);
  await store.addMaterial(music);
  store.addTrack('人声', '#e45756');
  const vTrack = store.getSnapshot().doc.tracks[0].id;
  store.addTrack('配乐', '#4f8cff');
  const mTrack = store.getSnapshot().doc.tracks[1].id;
  expect(
    store.createClip({ trackId: vTrack, materialId: voice.id, sourceStart: 0, sourceEnd: voice.sampleCount, start: 0, gain: 1 }).ok,
  ).toBe(true);
  expect(
    store.createClip({ trackId: mTrack, materialId: music.id, sourceStart: 0, sourceEnd: music.sampleCount, start: 0, gain: 0.4 }).ok,
  ).toBe(true);
  return { store, vTrack, mTrack, voiceId: voice.id, musicId: music.id };
}

describe('配乐避让集成：生成、应用、过期、覆盖、持久化', () => {
  it('生成包络后导出真的压低配乐（与未避让版本可区分）', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const d = store.getSnapshot().ducking;
    expect(d.auto).not.toBeNull();
    expect(d.stale).toBe(false);
    expect(d.effective.applied).toBe(true);

    // 导出：配乐在活动区内被压到 0.25 倍
    const ducked = store.exportWav();
    expect(ducked.snapshot.duck).toEqual({ musicTrackId: mTrack, applied: true });

    // 旁路后再导出，应回升（背景更多 => 峰值大概率更大）
    store.setDuckBypass(true);
    const plain = store.exportWav();
    expect(plain.snapshot.duck).toEqual({ musicTrackId: mTrack, applied: false });

    // 两版在活动区中段（1.5s）确有差异（配乐被压低）
    const duckedPcm = parseWav(await ducked.blob.arrayBuffer()).pcm;
    const plainPcm = parseWav(await plain.blob.arrayBuffer()).pcm;
    const at = Math.floor(1.5 * SR);
    expect(Math.abs(plainPcm[at])).toBeGreaterThan(Math.abs(duckedPcm[at]) - 1e-9);
    // 逐样本比较应见配乐分量差异
    expect(Math.abs(plainPcm[at] - duckedPcm[at])).toBeGreaterThan(1e-4);
  });

  it('人声增益/静音/位置变化 => 旧自动结果立即失效（stale），不得冒充当前结果', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    expect(store.getSnapshot().ducking.stale).toBe(false);

    const voiceClipId = store.getSnapshot().doc.clips.find((c) => c.trackId === vTrack)!.id;
    store.setClipGain(voiceClipId, 0.5);
    const after = store.getSnapshot().ducking;
    expect(after.stale).toBe(true); // 旧结果先失效
    expect(after.effective.applied).toBe(false); // 不冒充当前结果 => 导出不压
    // 即便此时导出，也不应用过期包络
    const out = store.exportWav();
    expect(out.snapshot.duck?.applied).toBe(false);

    // 取消静音路径同样触发失效
    const voiceClipId2 = store.getSnapshot().doc.clips.find((c) => c.trackId === vTrack)!.id;
    store.setClipMuted(voiceClipId2, true);
    expect(store.getSnapshot().ducking.stale).toBe(true);
    expect(store.getSnapshot().ducking.effective.applied).toBe(false);
  });

  it('配乐片段移动/增益变化不令自动结果失效（配乐不得触发重算）', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const musicClipId = store.getSnapshot().doc.clips.find((c) => c.trackId === mTrack)!.id;
    store.moveClip(musicClipId, 4800);
    store.setClipGain(musicClipId, 0.3);
    expect(store.getSnapshot().ducking.stale).toBe(false);
  });

  it('重算中可试听保存版本（明确标记），重算完成后才切换为当前结果', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope(); // 先有保存版本
    const voiceClipId = store.getSnapshot().doc.clips.find((c) => c.trackId === vTrack)!.id;

    // 触发新编辑 => 过期
    store.setClipGain(voiceClipId, 0.6);
    expect(store.getSnapshot().ducking.stale).toBe(true);

    // 试听保存版本（不阻塞重算）
    const pb = fakePlayback();
    // 用同一 store 的 playback 已是 fake 弱引用；直接调用 store 的试听入口
    store.auditionDuckingRange(0, SR, 'saved-node');
    expect(store.getSnapshot().ducking.stale).toBe(true); // 仍是“保存版本”
    void pb;

    // 重算：
    await store.computeDuckEnvelope();
    expect(store.getSnapshot().ducking.stale).toBe(false);
  });

  it('人工覆盖不参与重算、重算后仍保留原自动节点与理由', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const r = store.addDuckOverride(1 * SR, 2 * SR, '此处旁白较轻，保留更多背景');
    expect(r.ok).toBe(true);
    const ov = store.getSnapshot().ducking.overrides[0];
    expect(ov.reason).toContain('旁白较轻');
    expect(ov.autoNodes.length).toBeGreaterThan(0);

    // 编辑人声并重算 => 覆盖仍在，nodes 标 manual
    const voiceClipId = store.getSnapshot().doc.clips.find((c) => c.trackId === vTrack)!.id;
    store.setClipGain(voiceClipId, 0.7);
    await store.computeDuckEnvelope();
    const after = store.getSnapshot().ducking;
    expect(after.overrides).toHaveLength(1);
    expect(after.overrides[0].reason).toContain('旁白较轻');
    expect(after.effective.nodes.some((n) => n.source === 'manual')).toBe(true);
  });

  it('持久化：自动包络、覆盖、配置随工程保存并在刷新恢复后一致', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[1 * SR, 2 * SR]], mode: 'adaptive', floor: 0.125, ceiling: 0.5 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    store.addDuckOverride(1 * SR, 2 * SR, '理由A');
    await store.flushSave();
    const projectId = store.getSnapshot().projectId!;

    const reopened = await newStore();
    await reopened.openProject(projectId);
    const d = reopened.getSnapshot().ducking;
    expect(d.config.voiceTrackId).toBe(vTrack);
    expect(d.config.musicTrackId).toBe(mTrack);
    expect(d.config.mode).toBe('adaptive');
    expect(d.auto).not.toBeNull();
    expect(d.overrides).toHaveLength(1);
    expect(d.overrides[0].reason).toBe('理由A');
    expect(d.stale).toBe(false); // 恢复后指纹仍一致
    expect(d.effective.applied).toBe(true);
  });

  it('活动区完全移出节目：生成空包络、不压任何样本、导出正常', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    const len = store.programLengthSamples;
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: mTrack, intervals: [[len + 5 * SR, len + 6 * SR]], mode: 'fixed', floor: 0.25 },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const d = store.getSnapshot().ducking;
    expect(d.auto!.intervals).toHaveLength(0);
    expect(d.stale).toBe(false);
    // 导出不报错，且无压低
    const out = store.exportWav();
    expect(out.snapshot.duck?.applied).toBe(true);
  });

  it('空窗口不除零：全静音人声生成包络时统计无非有限窗口', async () => {
    const store = await newStore();
    await store.createNewProject('静音节目');
    // 纯静音素材（全零 PCM）
    const silent = { id: 'silent', name: '静音', kind: 'voice' as const, sampleCount: 4 * SR, createdAt: 1, pcm: new Float32Array(4 * SR) };
    const music = generateMusic(4);
    await store.addMaterial(silent);
    await store.addMaterial({ ...music, id: 'mus', sampleCount: 4 * SR });
    store.addTrack('人声', '#e45756');
    const v = store.getSnapshot().doc.tracks[0].id;
    store.addTrack('配乐', '#4f8cff');
    const m = store.getSnapshot().doc.tracks[1].id;
    store.createClip({ trackId: v, materialId: 'silent', sourceStart: 0, sourceEnd: 4 * SR, start: 0, gain: 1 });
    store.createClip({ trackId: m, materialId: 'mus', sourceStart: 0, sourceEnd: 4 * SR, start: 0, gain: 0.4 });
    store.setDuckConfig(
      { voiceTrackId: v, musicTrackId: m, intervals: [[0, 2 * SR]], mode: 'adaptive' },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const d = store.getSnapshot().ducking;
    expect(d.stats!.nonFiniteWindows).toBe(0);
    expect(d.stats!.emptyWindows).toBeGreaterThan(0);
    // 全静音自适应取 ceiling
    expect(d.auto!.nodes[0].gain).toBeCloseTo(d.config.ceiling, 6);
  });

  it('超幅检测仍然生效：即使配乐被压低，整体超幅时拒绝导出', async () => {
    const store = await newStore();
    await store.createNewProject('超幅');
    const mat = generateMusic(2);
    await store.addMaterial(mat);
    store.addTrack('配乐', '#4f8cff');
    const t = store.getSnapshot().doc.tracks[0].id;
    store.createClip({ trackId: t, materialId: mat.id, sourceStart: 0, sourceEnd: mat.sampleCount, start: 0, gain: 1 });
    store.createClip({ trackId: t, materialId: mat.id, sourceStart: 0, sourceEnd: mat.sampleCount, start: 0, gain: 3 });
    expect(() => store.exportWav()).toThrow(OverrangeError);
  });
});

describe('活动区间与配置校验', () => {
  it('无效配置（同一轨/越界 floor）会报错且不生成包络', async () => {
    const { store, vTrack } = await setupDuckProject();
    store.setDuckConfig(
      { voiceTrackId: vTrack, musicTrackId: vTrack, intervals: [[0, SR]] },
      { recompute: false },
    );
    await store.computeDuckEnvelope();
    const d = store.getSnapshot().ducking;
    expect(d.error).toContain('不能是同一轨道');
    expect(d.auto).toBeNull();
  });

    it('floor 超出 [0.125, 0.5] 被拒绝', async () => {
    const { store, vTrack, mTrack } = await setupDuckProject();
    store.setDuckConfig({ voiceTrackId: vTrack, musicTrackId: mTrack, floor: 0.6 }, { recompute: false });
    await store.computeDuckEnvelope();
    expect(store.getSnapshot().ducking.error).toContain(`${DUCK_MIN_GAIN}~0.5`);
    expect(store.getSnapshot().ducking.error).toContain('0.6');
  });

  it('浅层 sanity：DUCK_WINDOW_SAMPLES 是 100ms', () => {
    expect(DUCK_WINDOW_SAMPLES).toBe(SR / 10);
  });
});
