/**
 * 时间线引擎：全部为纯函数，输入文档、输出新文档，不触碰 PCM、不持久化。
 *
 * 约定：
 * - 所有位置/长度为整数样本，区间左闭右开 [start, end)
 * - 片段只是素材引用，引擎永远不复制或修改素材 PCM
 * - 同轨/跨轨重叠均允许，混音阶段按增益相加
 * - 每次成功变更同时产出 ClipChange，作为可逆命令的逆操作依据
 */
import {
  Clip,
  MaterialMeta,
  TimelineDoc,
  Track,
  clipLength,
  clipProgramRange,
  isIntSample,
  makeId,
} from './types';

export interface ClipChange {
  /** 变更前存在、变更后消失的片段（含被拆分的原片段） */
  removed: Clip[];
  /** 变更后新出现的片段（含拆分得到的稳定子片段） */
  added: Clip[];
  /** 同一 id 片段的前后值 */
  updated: Array<{ before: Clip; after: Clip }>;
  /** 轨道变更（建轨、锁轨、重命名），保证差值回放不丢轨道状态 */
  tracks: {
    added: Track[];
    removed: Track[];
    updated: Array<{ before: Track; after: Track }>;
  };
}

export type OpResult =
  | { ok: true; doc: TimelineDoc; change: ClipChange }
  | { ok: false; reason: string };

export class OpError extends Error {}

function cloneClip(c: Clip): Clip {
  return { ...c };
}

function fail(reason: string): OpResult {
  return { ok: false, reason };
}

/** 片段源区间合法性：整数、左闭右开非空、不越出素材边界 */
export function validateSourceRange(
  materials: MaterialMeta[],
  materialId: string,
  sourceStart: number,
  sourceEnd: number,
): string | null {
  const m = materials.find((x) => x.id === materialId);
  if (!m) return `素材不存在: ${materialId}`;
  if (!isIntSample(sourceStart) || !isIntSample(sourceEnd)) {
    return '源区间端点必须为非负整数样本';
  }
  if (sourceEnd <= sourceStart) return '源区间必须非空（左闭右开）';
  if (sourceEnd > m.sampleCount) return `源区间越出素材边界（素材共 ${m.sampleCount} 样本）`;
  return null;
}

/**
 * 在一份草稿上执行修改，并按 id diff 出 ClipChange（片段与轨道都覆盖）。
 * 引擎各操作共用此入口，保证逆操作记录完整（含拆分的原片段与两个子片段）。
 */
function commit(prev: TimelineDoc, draft: TimelineDoc): OpResult {
  const beforeMap = new Map(prev.clips.map((c) => [c.id, c]));
  const afterMap = new Map(draft.clips.map((c) => [c.id, c]));
  const removed: Clip[] = [];
  const added: Clip[] = [];
  const updated: ClipChange['updated'] = [];
  for (const [id, c] of beforeMap) {
    const after = afterMap.get(id);
    if (!after) removed.push(cloneClip(c));
    else if (JSON.stringify(c) !== JSON.stringify(after)) {
      updated.push({ before: cloneClip(c), after: cloneClip(after) });
    }
  }
  for (const [id, c] of afterMap) {
    if (!beforeMap.has(id)) added.push(cloneClip(c));
  }

  const trackBefore = new Map(prev.tracks.map((t) => [t.id, t]));
  const trackAfter = new Map(draft.tracks.map((t) => [t.id, t]));
  const trackAdded: Track[] = [];
  const trackRemoved: Track[] = [];
  const trackUpdated: ClipChange['tracks']['updated'] = [];
  for (const [id, t] of trackBefore) {
    const after = trackAfter.get(id);
    if (!after) trackRemoved.push({ ...t });
    else if (JSON.stringify(t) !== JSON.stringify(after)) {
      trackUpdated.push({ before: { ...t }, after: { ...after } });
    }
  }
  for (const [id, t] of trackAfter) {
    if (!trackBefore.has(id)) trackAdded.push({ ...t });
  }

  return {
    ok: true,
    doc: draft,
    change: {
      removed,
      added,
      updated,
      tracks: { added: trackAdded, removed: trackRemoved, updated: trackUpdated },
    },
  };
}

function getClip(doc: TimelineDoc, clipId: string): Clip | undefined {
  return doc.clips.find((c) => c.id === clipId);
}

function isLocked(doc: TimelineDoc, trackId: string): boolean {
  return doc.tracks.find((t) => t.id === trackId)?.locked ?? false;
}

/** 新建轨道 */
export function addTrack(prev: TimelineDoc, name: string, color: string): OpResult {
  const draft: TimelineDoc = {
    ...prev,
    tracks: [...prev.tracks, { id: makeId('track'), name, locked: false, color }],
    clips: prev.clips.map(cloneClip),
  };
  return commit(prev, draft);
}

/** 锁轨开关本身永远允许（锁定不是对轨道的编辑动作） */
export function setTrackLocked(prev: TimelineDoc, trackId: string, locked: boolean): OpResult {
  const draft: TimelineDoc = {
    ...prev,
    tracks: prev.tracks.map((t) => (t.id === trackId ? { ...t, locked } : t)),
    clips: prev.clips.map(cloneClip),
  };
  return commit(prev, draft);
}

export function renameTrack(prev: TimelineDoc, trackId: string, name: string): OpResult {
  const draft: TimelineDoc = {
    ...prev,
    tracks: prev.tracks.map((t) => (t.id === trackId ? { ...t, name } : t)),
    clips: prev.clips.map(cloneClip),
  };
  return commit(prev, draft);
}

/**
 * 新建片段（素材引用）。同一素材可被反复引用，这里只写引用，不复制 PCM。
 */
export function createClip(
  prev: TimelineDoc,
  spec: Omit<Clip, 'id'>,
): OpResult {
  const rangeErr = validateSourceRange(
    prev.materials,
    spec.materialId,
    spec.sourceStart,
    spec.sourceEnd,
  );
  if (rangeErr) return fail(rangeErr);
  if (!isIntSample(spec.start)) return fail('节目起点必须为非负整数样本');
  if (!Number.isFinite(spec.gain) || spec.gain < 0) return fail('增益必须为非负有限数');
  if (!prev.tracks.some((t) => t.id === spec.trackId)) return fail('目标轨道不存在');
  if (isLocked(prev, spec.trackId)) return fail('轨道已锁定，不能在其上新建片段');
  const clip: Clip = { ...spec, id: makeId('clip') };
  return commit(prev, { ...prev, clips: [...prev.clips, clip] });
}

/** 移动片段：只改节目起点，源区间不变。锁轨整次拒绝。 */
export function moveClip(prev: TimelineDoc, clipId: string, newStart: number): OpResult {
  const clip = getClip(prev, clipId);
  if (!clip) return fail('片段不存在');
  if (isLocked(prev, clip.trackId)) return fail('轨道已锁定，移动被拒绝');
  if (!isIntSample(newStart)) return fail('节目起点必须为非负整数样本');
  const draft: TimelineDoc = {
    ...prev,
    clips: prev.clips.map((c) => (c.id === clipId ? { ...c, start: newStart } : c)),
  };
  return commit(prev, draft);
}

/** 调整增益（锁轨拒绝） */
export function setClipGain(prev: TimelineDoc, clipId: string, gain: number): OpResult {
  const clip = getClip(prev, clipId);
  if (!clip) return fail('片段不存在');
  if (isLocked(prev, clip.trackId)) return fail('轨道已锁定，增益调整被拒绝');
  if (!Number.isFinite(gain) || gain < 0) return fail('增益必须为非负有限数');
  const draft: TimelineDoc = {
    ...prev,
    clips: prev.clips.map((c) => (c.id === clipId ? { ...c, gain } : c)),
  };
  return commit(prev, draft);
}

/**
 * 片段静音开关（锁轨拒绝）。
 * 静音只影响是否出声，保留引用与源区间；显式写 true/false，
 * 取消静音时若无必要可删除字段，但这里统一写布尔，diff 稳定。
 */
export function setClipMuted(prev: TimelineDoc, clipId: string, muted: boolean): OpResult {
  const clip = getClip(prev, clipId);
  if (!clip) return fail('片段不存在');
  if (isLocked(prev, clip.trackId)) return fail('轨道已锁定，静音调整被拒绝');
  const draft: TimelineDoc = {
    ...prev,
    clips: prev.clips.map((c) => (c.id === clipId ? { ...c, muted } : c)),
  };
  return commit(prev, draft);
}

/**
 * 裁短/调整片段源区间（节目起点保持不变，头部/尾部裁切由端点决定）。
 * 锁轨拒绝；源区间必须仍在素材内且非空。
 */
export function trimClipSource(
  prev: TimelineDoc,
  clipId: string,
  sourceStart: number,
  sourceEnd: number,
): OpResult {
  const clip = getClip(prev, clipId);
  if (!clip) return fail('片段不存在');
  if (isLocked(prev, clip.trackId)) return fail('轨道已锁定，裁切被拒绝');
  const rangeErr = validateSourceRange(prev.materials, clip.materialId, sourceStart, sourceEnd);
  if (rangeErr) return fail(rangeErr);
  const draft: TimelineDoc = {
    ...prev,
    clips: prev.clips.map((c) =>
      c.id === clipId ? { ...c, sourceStart, sourceEnd } : c,
    ),
  };
  return commit(prev, draft);
}

/**
 * 在节目位置 atProgramSample 处拆分片段，得到两个稳定身份的子片段：
 * - 子片段 A 继承原片段起点，源区间截到拆分点
 * - 子片段 B 从拆分点开始，源区间接剩余部分
 * 原片段进入 removed，两个子片段进入 added，逆操作可完整复原三者关系。
 */
export function splitClip(prev: TimelineDoc, clipId: string, atProgramSample: number): OpResult {
  const clip = getClip(prev, clipId);
  if (!clip) return fail('片段不存在');
  if (isLocked(prev, clip.trackId)) return fail('轨道已锁定，拆分被拒绝');
  const [pStart, pEnd] = clipProgramRange(clip);
  if (!isIntSample(atProgramSample) || atProgramSample <= pStart || atProgramSample >= pEnd) {
    return fail('拆分点必须落在片段内部（整数样本）');
  }
  const offset = atProgramSample - pStart;
  const splitSource = clip.sourceStart + offset;
  const first: Clip = {
    ...clip,
    id: makeId('clip'),
    sourceEnd: splitSource,
  };
  const second: Clip = {
    ...clip,
    id: makeId('clip'),
    sourceStart: splitSource,
    start: atProgramSample,
  };
  const rest = prev.clips.filter((c) => c.id !== clipId);
  return commit(prev, { ...prev, clips: [...rest, first, second] });
}

export type DeleteMode = 'blank' | 'ripple';

/**
 * 删除节目区间 [rangeStart, rangeEnd) 内的声音。
 *
 * blank（留白）：
 *   仅裁掉/移除落在区间内的片段部分，其余素材的节目时码保持不动；
 *   完全包含在区间内的片段移除；跨越边界的片段被切开，切口处留下等长空白。
 *
 * ripple（联动收拢）：
 *   先做与 blank 相同的切口处理，再把 linkedTracks 上所有“位于删除起点之后”
 *   的片段整体前移 (rangeEnd-rangeStart) 个样本，节目总长缩短；
 *   不在联动集合中的轨道保持原时码。
 *
 * 任一处触及锁定轨道（裁切、移除或前移），整次拒绝并返回原因，
 * 调用方据此保留选区，文档保持原样。
 */
export function deleteRange(
  prev: TimelineDoc,
  rangeStart: number,
  rangeEnd: number,
  mode: DeleteMode,
  linkedTracks: string[],
): OpResult {
  if (!isIntSample(rangeStart) || !isIntSample(rangeEnd) || rangeEnd <= rangeStart) {
    return fail('删除区间必须为非空整数样本区间（左闭右开）');
  }
  const delta = rangeEnd - rangeStart;
  const linked = new Set(linkedTracks);

  // 预检：任何被触及的片段所在轨道锁定 => 整次拒绝
  for (const clip of prev.clips) {
    const [cStart, cEnd] = clipProgramRange(clip);
    if (cEnd <= rangeStart || cStart >= rangeEnd) {
      // 区间外：ripple 模式下，联动轨上位于删除起点之后的片段会被前移
      if (mode === 'ripple' && linked.has(clip.trackId) && cStart >= rangeStart) {
        if (isLocked(prev, clip.trackId)) {
          return fail(`联动轨道上存在锁定片段（${clip.id}），收拢被整次拒绝`);
        }
      }
      continue;
    }
    if (isLocked(prev, clip.trackId)) {
      return fail(`删除触及锁定轨道上的片段（${clip.id}），操作被整次拒绝`);
    }
  }

  const nextClips: Clip[] = [];
  for (const clip of prev.clips) {
    const [cStart, cEnd] = clipProgramRange(clip);
    // 完全在删除区之外
    if (cEnd <= rangeStart || cStart >= rangeEnd) {
      nextClips.push(cloneClip(clip));
      continue;
    }
    const headLen = Math.max(0, rangeStart - cStart);
    const tailLen = Math.max(0, cEnd - rangeEnd);

    if (headLen === 0 && tailLen === 0) {
      // 完全落入删除区 => 移除（不重播其源样本）
      continue;
    }
    if (headLen > 0) {
      // 头部保留：节目起点不动，源终点截到删除起点
      nextClips.push({
        ...clip,
        sourceEnd: clip.sourceStart + headLen,
      });
    }
    if (tailLen > 0) {
      // 尾部保留：留在原时码处（blank），其起点即 rangeEnd；
      // 源起点跳过被删部分，保证不会重播已删源样本
      const tailSourceStart = clip.sourceStart + (rangeEnd - cStart);
      nextClips.push({
        ...clip,
        id: headLen > 0 ? makeId('clip') : clip.id,
        sourceStart: tailSourceStart,
        start: rangeEnd,
      });
    }
  }

  let clips = nextClips;
  if (mode === 'ripple') {
    clips = nextClips.map((clip) => {
      if (linked.has(clip.trackId) && clip.start >= rangeStart) {
        return { ...clip, start: clip.start - delta };
      }
      return clip;
    });
  }

  return commit(prev, { ...prev, clips });
}

/** 节目总长度（样本）：所有片段输出终点的最大值，无片段则为 0 */
export function programLength(doc: TimelineDoc): number {
  let len = 0;
  for (const c of doc.clips) {
    const end = c.start + clipLength(c);
    if (end > len) len = end;
  }
  return len;
}

/**
 * 片段源区间检查：返回每个片段相对素材的越界/空区间问题。
 * 用于打开工程与导出前的完整性校验。
 */
export function checkClipIntegrity(doc: TimelineDoc): string[] {
  const problems: string[] = [];
  const matCount = new Map(doc.materials.map((m) => [m.id, m.sampleCount]));
  for (const c of doc.clips) {
    const total = matCount.get(c.materialId);
    if (total === undefined) {
      problems.push(`片段 ${c.id} 引用了不存在的素材 ${c.materialId}`);
      continue;
    }
    const err = validateSourceRange(doc.materials, c.materialId, c.sourceStart, c.sourceEnd);
    if (err) problems.push(`片段 ${c.id}: ${err}`);
    if (!isIntSample(c.start)) problems.push(`片段 ${c.id}: 节目起点非法`);
    if (!Number.isFinite(c.gain) || c.gain < 0) problems.push(`片段 ${c.id}: 增益非法`);
    void total;
  }
  const trackIds = new Set(doc.tracks.map((t) => t.id));
  for (const c of doc.clips) {
    if (!trackIds.has(c.trackId)) problems.push(`片段 ${c.id} 引用了不存在的轨道 ${c.trackId}`);
  }
  return problems;
}

/** 逆放一个 ClipChange：added 移除、removed 还原、updated 恢复前值（片段与轨道同理） */
export function invertChange(change: ClipChange): ClipChange {
  return {
    removed: change.added.map(cloneClip),
    added: change.removed.map(cloneClip),
    updated: change.updated.map(({ before, after }) => ({
      before: cloneClip(after),
      after: cloneClip(before),
    })),
    tracks: {
      added: change.tracks.removed.map((t) => ({ ...t })),
      removed: change.tracks.added.map((t) => ({ ...t })),
      updated: change.tracks.updated.map(({ before, after }) => ({
        before: { ...after },
        after: { ...before },
      })),
    },
  };
}

/** 正向应用一个 ClipChange（回放命令时使用），片段与轨道分别按 id 套用 */
export function applyChange(prev: TimelineDoc, change: ClipChange): TimelineDoc {
  const removeIds = new Set(change.removed.map((c) => c.id));
  const addedMap = new Map(change.added.map((c) => [c.id, c]));
  const updateMap = new Map(change.updated.map((u) => [u.after.id, u.after]));
  const clips: Clip[] = [];
  for (const c of prev.clips) {
    if (removeIds.has(c.id)) continue;
    clips.push(cloneClip(updateMap.get(c.id) ?? c));
  }
  for (const [id, c] of addedMap) {
    if (!clips.some((x) => x.id === id)) clips.push(cloneClip(c));
  }

  const trackRemove = new Set(change.tracks.removed.map((t) => t.id));
  const trackAdded = new Map(change.tracks.added.map((t) => [t.id, t]));
  const trackUpdate = new Map(change.tracks.updated.map((u) => [u.after.id, u.after]));
  const tracks: Track[] = [];
  for (const t of prev.tracks) {
    if (trackRemove.has(t.id)) continue;
    tracks.push({ ...(trackUpdate.get(t.id) ?? t) });
  }
  for (const [id, t] of trackAdded) {
    if (!tracks.some((x) => x.id === id)) tracks.push({ ...t });
  }

  return { ...prev, clips, tracks };
}

export function emptyDoc(programName: string): TimelineDoc {
  return { tracks: [], clips: [], materials: [], programName };
}

export type { Track };
