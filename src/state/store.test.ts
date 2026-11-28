import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchStore, OverrangeError } from './store';
import { ConflictError, _resetDbPromise } from '../db/indexeddb';
import { generatePulseMaterial } from '../audio/generator';
import { parseWav } from '../audio/wav';
import { renderProgram } from '../audio/render';
import { SAMPLE_RATE } from '../audio/types';

const SR = SAMPLE_RATE;

function fakePlayback() {
  return {
    stopCalls: 0,
    stop() {
      this.stopCalls += 1;
    },
    setHeadListener(_fn: ((s: number, p: boolean) => void) | null) {
      /* 测试不驱动播放头回调 */
    },
  };
}

let stores: WorkbenchStore[];

beforeEach(() => {
  stores = [];
  _resetDbPromise();
  // 每个用例使用全新的内存 IDBFactory，保证库内无残留
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
});

async function newStore(): Promise<WorkbenchStore> {
  const s = new WorkbenchStore(fakePlayback());
  stores.push(s);
  return s;
}

describe('保存、多标签冲突与刷新恢复', () => {
  it('乐观锁：另一标签先保存时本标签保存冲突，编辑与选区保留', async () => {
    const storeA = await newStore();
    const id = await storeA.createNewProject('冲突节目');

    const storeB = await newStore();
    await storeB.openProject(id);
    expect(storeB.getSnapshot().revision).toBe(1);

    // A 标签先改并保存 => revision 2
    expect(storeA.addTrack('A轨', '#4f8cff').ok).toBe(true);
    await storeA.flushSave();
    expect(storeA.getSnapshot().revision).toBe(2);

    // B 标签基于旧 revision 保存 => 冲突
    storeB.setSelection({
      start: 100,
      end: 200,
      mode: 'blank',
      linkedTrackIds: [],
    });
    expect(storeB.addTrack('B轨', '#35b779').ok).toBe(true);
    await storeB.flushSave();
    const snapB = storeB.getSnapshot();
    expect(snapB.conflict).not.toBeNull();
    expect(snapB.conflict?.actual).toBe(2);
    expect(snapB.conflict?.expected).toBe(1);
    // 本地编辑与选区都还在
    expect(snapB.doc.tracks.some((t) => t.name === 'B轨')).toBe(true);
    expect(snapB.selection).not.toBeNull();
    expect(snapB.dirty).toBe(true);

    // 解决方式一：载入远端（A 的版本）
    await storeB.resolveConflictReload();
    const reloaded = storeB.getSnapshot();
    expect(reloaded.conflict).toBeNull();
    expect(reloaded.revision).toBe(2);
    expect(reloaded.doc.tracks.some((t) => t.name === 'A轨')).toBe(true);
    expect(reloaded.doc.tracks.some((t) => t.name === 'B轨')).toBe(false);
  });

  it('冲突解决方式二：本地版本另存为新工程，两个工程各自独立', async () => {
    const storeA = await newStore();
    const idA = await storeA.createNewProject('原节目');
    const storeB = await newStore();
    await storeB.openProject(idA);
    storeA.addTrack('远端轨', '#fff');
    await storeA.flushSave();
    storeB.addTrack('本地轨', '#000');
    await storeB.flushSave();
    expect(storeB.getSnapshot().conflict).not.toBeNull();

    await storeB.resolveConflictSaveAs('我的本地副本');
    const snap = storeB.getSnapshot();
    expect(snap.conflict).toBeNull();
    expect(snap.revision).toBe(1);
    expect(snap.doc.tracks.some((t) => t.name === '本地轨')).toBe(true);

    const projects = await storeA.listProjects();
    expect(projects.map((p) => p.name).sort()).toEqual(['原节目', '我的本地副本']);
  });

  it('刷新恢复：新标签打开工程后，素材 PCM、片段引用与撤销历史逐项一致', async () => {
    const store = await newStore();
    await store.createNewProject('刷新节目');
    const mat = generatePulseMaterial(1000, 50, '脉冲素材');
    await store.addMaterial(mat);
    expect(store.addTrack('主轨', '#4f8cff').ok).toBe(true);
    const trackId = store.getSnapshot().doc.tracks[0].id;
    const r1 = store.createClip({
      trackId,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 1000,
      start: 0,
      gain: 0.8,
    });
    expect(r1.ok).toBe(true);
    const clipId = store.getSnapshot().doc.clips[0].id;
    expect(store.moveClip(clipId, 256).ok).toBe(true);
    await store.flushSave();
    const expected = structuredClone(store.getSnapshot().doc.clips);

    // 模拟刷新：全新 store 重新打开
    const reopened = await newStore();
    await reopened.openProject(store.getSnapshot().projectId!);
    const snap = reopened.getSnapshot();
    expect(snap.revision).toBe(store.getSnapshot().revision);
    const restoredMat = reopened.getMaterial(mat.id);
    expect(restoredMat).toBeDefined();
    expect(restoredMat!.pcm.length).toBe(1000);
    expect(Array.from(restoredMat!.pcm)).toEqual(Array.from(mat.pcm));
    expect(snap.doc.clips).toEqual(expected);
    // 历史随工程持久化：可以撤销移动
    expect(reopened.stepInfo.canUndo).toBe(true);
    reopened.undo();
    expect(reopened.getSnapshot().doc.clips.find((c) => c.id === clipId)!.start).toBe(0);
  });

  it('再次编辑作废旧异步任务：旧令牌被取消，代次判定为过期', async () => {
    const store = await newStore();
    await store.createNewProject('代次节目');
    const { token, generation } = store.issueToken();
    expect(token.isCancelled).toBe(false);
    expect(store.isStale(generation)).toBe(false);
    store.addTrack('轨', '#4f8cff');
    expect(token.isCancelled).toBe(true);
    expect(store.isStale(generation)).toBe(true);
  });

  it('导出 WAV 后再导入，声音与当前编辑相符；超幅时拒绝导出', async () => {
    const store = await newStore();
    await store.createNewProject('导出节目');
    const mat = generatePulseMaterial(1000, 100, '脉冲');
    await store.addMaterial(mat);
    store.addTrack('轨', '#4f8cff');
    const trackId = store.getSnapshot().doc.tracks[0].id;
    // 同源两个片段：第二个偏移 300 样本、增益 0.5
    expect(
      store.createClip({ trackId, materialId: mat.id, sourceStart: 0, sourceEnd: 1000, start: 0, gain: 1 }).ok,
    ).toBe(true);
    expect(
      store.createClip({ trackId, materialId: mat.id, sourceStart: 0, sourceEnd: 700, start: 300, gain: 0.5 }).ok,
    ).toBe(true);

    // 先构造一个超幅版本验证拒绝
    const overId = store.getSnapshot().doc.clips[1].id;
    expect(store.setClipGain(overId, 1).ok).toBe(true); // 重叠处 0.9+0.9=1.8
    expect(() => store.exportWav()).toThrow(OverrangeError);
    // 调整到合法范围：0.9*(1+0.1)=0.99 ≤ 1
    expect(store.setClipGain(overId, 0.1).ok).toBe(true);

    const outcome = store.exportWav();
    expect(outcome.peak).toBeLessThanOrEqual(1);
    expect(outcome.snapshot.clipCount).toBe(2);

    // 导出后继续编辑不影响已产出的 blob（快照固定）
    store.setClipGain(overId, 0.05);

    const buffer = await outcome.blob.arrayBuffer();
    const parsed = parseWav(buffer);
    expect(parsed.sampleRate).toBe(SR);
    expect(parsed.channels).toBe(1);
    expect(parsed.bitsPerSample).toBe(16);

    // 与按引用渲染的期望信号逐样本对比（量化容差 1/32768）
    const expected = renderProgram(outcome.snapshot.doc, store.pcmOf);
    expect(parsed.pcm.length).toBe(expected.pcm.length);
    for (let i = 0; i < expected.pcm.length; i += 1) {
      expect(Math.abs(parsed.pcm[i] - expected.pcm[i])).toBeLessThanOrEqual(1 / 32768 + 1e-12);
    }
    // 抽查重叠相加：300 处两个脉冲重合，值 = 0.9*1 + 0.9*0.1 = 0.99
    expect(outcome.peak).toBeCloseTo(0.99, 5);
  });

  it('底层保存接口在 revision 不符时抛 ConflictError', async () => {
    const store = await newStore();
    const id = await store.createNewProject('底层冲突');
    store.addTrack('轨', '#4f8cff');
    await store.flushSave();
    const record = {
      id,
      name: '底层冲突',
      doc: store.getSnapshot().doc,
      revision: 1, // 故意用过旧 revision
      updatedAt: Date.now(),
    };
    const { saveProject } = await import('../db/indexeddb');
    await expect(saveProject(record, 1)).rejects.toBeInstanceOf(ConflictError);
  });
});
