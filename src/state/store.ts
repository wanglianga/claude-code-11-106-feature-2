/**
 * 工作台状态控制器：把时间线引擎、历史、IndexedDB、异步任务代次与播放串起来。
 *
 * 关键纪律：
 * - 每次成功编辑 bump 代次令牌：旧的解码/波形/渲染任务回写时若代次不符一律丢弃；
 *   结构性编辑同时停止播放，旧声音不会替换当前时间线的声音。
 * - 被引擎拒绝的操作不改状态、不清选区，只把原因回给界面。
 * - 自动保存带 revision 乐观锁；冲突后置冲突态，等待编辑选择“载入远端/另存为”。
 * - 素材是不可变资产，不进撤销栈；seek 后把已知素材元数据并回文档。
 */
import {
  Clip,
  Material,
  MaterialMeta,
  TimelineDoc,
  Track,
  makeId,
} from '../audio/types';
import {
  DEFAULT_DUCK_CONFIG,
  DuckingConfig,
  AutoEnvelope,
  EffectiveEnvelope,
  OverrideRange,
  DuckStats,
  buildAutoEnvelope,
  computeVoiceOnlyPcm,
  computeVoiceFingerprint,
  composeEffectiveEnvelope,
  computeFullDuckStats,
  makeGainLookup,
  makeOverride,
  validateDuckingConfig,
  duckProgramLength,
  intervalsFromVoiceClips,
} from '../audio/ducking';
import {
  DeleteMode,
  OpResult,
  addTrack,
  checkClipIntegrity,
  createClip,
  deleteRange,
  emptyDoc,
  moveClip,
  programLength,
  renameTrack,
  setClipGain,
  setClipMuted,
  setTrackLocked,
  splitClip,
  trimClipSource,
} from '../audio/timeline';
import {
  EditorHistory,
  HistoryLog,
  HistoryMetrics,
  OpSpec,
} from '../audio/history';
import {
  ConflictError,
  ProjectRecord,
  ProjectSummary,
  createProject,
  deleteProject as dbDeleteProject,
  getSyncChannel,
  listProjects,
  loadHistory,
  loadMaterials,
  loadProject,
  putMaterials,
  saveAsNewProject,
  saveHistory,
  saveProject,
} from '../db/indexeddb';
import { TaskToken, buildExportSnapshot, renderProgram } from '../audio/render';
import { encodeWav16 } from '../audio/wav';
import { PlaybackEngine } from '../audio/playback';

export interface ExportOutcome {
  blob: Blob;
  peak: number;
  peakAt: number;
  lengthSamples: number;
  snapshot: ReturnType<typeof buildExportSnapshot>;
}

export class OverrangeError extends Error {
  constructor(
    public peak: number,
    public peakAt: number,
  ) {
    super(`峰值 ${peak.toFixed(4)}（样本 ${peakAt}）超出 ±1 范围，请调整增益后再导出`);
    this.name = 'OverrangeError';
  }
}

export interface Selection {
  start: number;
  end: number;
  mode: DeleteMode;
  linkedTrackIds: string[];
}

export interface ConflictState {
  expected: number;
  actual: number;
  remote: ProjectRecord | null;
}

/** 配乐避让的对外快照（界面/验收可读，但不可变） */
export interface DuckingSnapshot {
  config: DuckingConfig;
  auto: AutoEnvelope | null;
  effective: EffectiveEnvelope;
  overrides: OverrideRange[];
  /** 自动结果与当前输入指纹是否一致 */
  stale: boolean;
  /** 当前是否正在重算（此时 auto 可能是旧版本，不得冒充当前结果） */
  computing: boolean;
  /** 最近一次重算失败原因 */
  error: string | null;
  /** 最近一次统计 */
  stats: DuckStats | null;
}

export interface StoreSnapshot {
  projectId: string | null;
  projectName: string;
  doc: TimelineDoc;
  revision: number;
  dirty: boolean;
  selection: Selection | null;
  conflict: ConflictState | null;
  playing: boolean;
  headSample: number;
  selectedClipId: string | null;
  lastMessage: string | null;
  saving: boolean;
  ducking: DuckingSnapshot;
}

const AUTOSAVE_DELAY = 800;

/** 随工程持久化的配乐避让状态（配置 + 自动结果 + 覆盖） */
export interface PersistedDuckingState {
  config: DuckingConfig;
  auto: AutoEnvelope | null;
  overrides: OverrideRange[];
}

function makeEmptyDuckSnapshot(): DuckingSnapshot {
  return {
    config: { ...DEFAULT_DUCK_CONFIG },
    auto: null,
    effective: { segments: [], nodes: [], bypass: false, stale: false, applied: false },
    overrides: [],
    stale: false,
    computing: false,
    error: null,
    stats: null,
  };
}

export class WorkbenchStore {
  private history: EditorHistory | null = null;
  private materials = new Map<string, Material>();
  private projectId: string | null = null;
  private revision = 0;
  private dirty = false;
  private saving = false;
  private selection: Selection | null = null;
  private conflict: ConflictState | null = null;
  private generation = 0;
  private headSample = 0;
  private playing = false;
  private selectedClipId: string | null = null;
  private lastMessage: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private cachedSnapshot: StoreSnapshot | null = null;
  private waveformCache = new Map<string, Float32Array>();
  /** 在途异步任务令牌：结构变更时全部取消，旧任务回写即作废 */
  private activeTokens = new Set<TaskToken>();
  /** 测试/验证记录：最近一次 seek 的恢复步骤 */
  lastRestoreSteps: { checkpointStep: number; replayed: number[] } | null = null;

  // ---------- 配乐避让状态（不进撤销栈，随工程持久化） ----------
  private duckConfig: DuckingConfig = { ...DEFAULT_DUCK_CONFIG };
  private duckAuto: AutoEnvelope | null = null;
  private duckOverrides: OverrideRange[] = [];
  private duckComputing = false;
  private duckError: string | null = null;
  /** 每次结构变更同步计算的当前人声指纹；auto.fingerprint 与之不符即过期 */
  private duckCurrentFingerprint = '';
  /** 自动重算串行化：同一时刻只跑一次，避免竞态覆盖 */
  private duckRuns = new Promise<void>((resolve) => resolve());
  /** 试听会话（逐节点/局部试听） */
  private auditioningNodeId: string | null = null;
  /** 测试/验收：最近一次重算生成的包络（即便已被更新的重算取代） */
  lastComputedAuto: AutoEnvelope | null = null;
  /**
   * 缓存的避让快照：仅在避让相关状态变化时重建。
   * 播放头每帧都会 getSnapshot，绝不能在此路径上重算指纹/统计或深拷贝包络。
   */
  private duckSnap: DuckingSnapshot = makeEmptyDuckSnapshot();
  /** 避让快照是否需要在下次 emit 时重建（避免播放头每帧都重算） */
  private duckSnapDirty = false;

  constructor(private playback: { stop: () => void; setHeadListener: (fn: null | ((s: number, p: boolean) => void)) => void }) {
    this.playback.setHeadListener((sample, playing) => {
      this.headSample = sample;
      this.playing = playing;
      this.emit();
    });
    getSyncChannel()?.addEventListener('message', (ev: MessageEvent) => {
      const msg = ev.data as { type: string; projectId?: string; revision?: number };
      if (msg.projectId && msg.projectId === this.projectId && msg.type === 'project-saved') {
        if (msg.revision !== undefined && msg.revision !== this.revision) {
          this.lastMessage = `检测到其他标签已保存（修订号 ${msg.revision}），下次保存将走冲突处理`;
          this.emit();
        }
      }
    });
  }

  // ---------- 订阅 ----------
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    // 仅当避让相关状态确实变化时才重建避让快照（播放头每帧 emit 不触发重算）
    if (this.duckSnapDirty) {
      this.refreshDuckSnapshot();
      this.duckSnapDirty = false;
    }
    this.cachedSnapshot = null; // 状态已变，使缓存快照失效后再通知
    for (const fn of this.listeners) fn();
  }

  /** 标记避让快照需要重建；下次 emit 时真正重建（合并同一轮多次变更） */
  private markDuckDirty(): void {
    this.duckSnapDirty = true;
  }

  getSnapshot(): StoreSnapshot {
    // useSyncExternalStore 要求无变化时返回同一引用，避免重渲染循环
    if (this.cachedSnapshot) return this.cachedSnapshot;
    this.cachedSnapshot = {
      projectId: this.projectId,
      projectName: this.history ? this.history.doc.programName : '',
      doc: this.history ? this.history.doc : emptyDoc(''),
      revision: this.revision,
      dirty: this.dirty,
      selection: this.selection ? structuredClone(this.selection) : null,
      conflict: this.conflict,
      playing: this.playing,
      headSample: this.headSample,
      selectedClipId: this.selectedClipId,
      lastMessage: this.lastMessage,
      saving: this.saving,
      ducking: this.duckSnap,
    };
    return this.cachedSnapshot;
  }

  /**
   * 重建避让对外快照。仅在避让相关状态变化（配置/自动结果/覆盖/编辑/开关/重算状态）时调用，
   * 绝不放在每帧 getSnapshot 的热路径上。
   * 这里会同步“当前人声指纹”，让过期判定（stale）在编辑后即时生效。
   */
  private refreshDuckSnapshot(): void {
    if (!this.history) {
      this.duckCurrentFingerprint = '';
      this.duckSnap = makeEmptyDuckSnapshot();
      return;
    }
    const length = programLength(this.history.doc);
    this.duckCurrentFingerprint = computeVoiceFingerprint(this.history.doc, this.duckConfig, length);
    const effective = composeEffectiveEnvelope(
      this.duckAuto,
      this.duckOverrides,
      this.duckCurrentFingerprint,
      this.duckConfig.bypass,
    );
    const stats = this.duckAuto ? computeFullDuckStats(this.duckAuto, effective, length) : null;
    this.duckSnap = {
      config: structuredClone(this.duckConfig),
      auto: this.duckAuto ? structuredClone(this.duckAuto) : null,
      effective,
      overrides: structuredClone(this.duckOverrides),
      stale: effective.stale,
      computing: this.duckComputing,
      error: this.duckError,
      stats,
    };
  }

  setSelectedClip(id: string | null): void {
    this.selectedClipId = id;
    this.emit();
  }

  // ---------- 代次令牌 ----------
  /** 每次结构变更调用：作废旧异步任务并停止旧播放 */
  private bumpGeneration(): void {
    this.generation += 1;
    for (const t of this.activeTokens) t.cancel();
    this.activeTokens.clear();
    this.playback.stop();
    this.playing = false;
  }

  /** 生成一个会在下次变更时自动作废的令牌 */
  issueToken(): { token: TaskToken; generation: number } {
    const gen = this.generation;
    const token = new TaskToken();
    this.activeTokens.add(token);
    return { token, generation: gen };
  }

  isStale(generation: number): boolean {
    return generation !== this.generation;
  }

  // ---------- 工程 ----------
  async listProjects(): Promise<ProjectSummary[]> {
    return listProjects();
  }

  async createNewProject(name: string): Promise<string> {
    const id = makeId('proj');
    const doc = emptyDoc(name);
    const record: ProjectRecord = { id, name, doc, revision: 1, updatedAt: Date.now() };
    await createProject(record);
    await this.openProject(id);
    return id;
  }

  async openProject(projectId: string): Promise<void> {
    const record = await loadProject(projectId);
    if (!record) throw new Error(`工程不存在: ${projectId}`);
    const log = await loadHistory(projectId);
    const mats = await loadMaterials(projectId);
    this.bumpGeneration();
    this.history = log ? EditorHistory.fromLog(log) : new EditorHistory(record.doc);
    this.materials = mats;
    this.projectId = record.id;
    this.revision = record.revision;
    this.dirty = false;
    this.conflict = null;
    this.selection = null;
    this.headSample = 0;
    this.selectedClipId = null;
    this.waveformCache.clear();
    this.restoreDucking(record.ducking);
    this.duckComputing = false;
    this.duckError = null;
    this.reconcileMaterials();
    this.markDuckDirty();
    this.emit();
  }

  async closeProject(): Promise<void> {
    if (this.dirty) await this.flushSave();
    this.bumpGeneration();
    this.history = null;
    this.materials.clear();
    this.projectId = null;
    this.revision = 0;
    this.dirty = false;
    this.selection = null;
    this.conflict = null;
    this.headSample = 0;
    this.selectedClipId = null;
    this.waveformCache.clear();
    this.restoreDucking(null);
    this.duckComputing = false;
    this.duckError = null;
    this.markDuckDirty();
    this.emit();
  }

  async removeProject(projectId: string): Promise<void> {
    await dbDeleteProject(projectId);
    if (projectId === this.projectId) await this.closeProject();
  }

  // ---------- 素材 ----------
  getMaterial(id: string): Material | undefined {
    return this.materials.get(id);
  }

  listMaterials(): Material[] {
    return [...this.materials.values()];
  }

  pcmOf = (materialId: string): Float32Array => {
    const m = this.materials.get(materialId);
    if (!m) throw new Error(`素材 PCM 缺失: ${materialId}`);
    return m.pcm;
  };

  /** 新增不可变素材（生成或导入）。素材不进撤销栈，立即落库。 */
  async addMaterial(material: Material): Promise<void> {
    if (!this.projectId) throw new Error('请先新建或打开工程');
    this.materials.set(material.id, material);
    this.ensureHistory().doc.materials.push(this.stripPcm(material));
    this.reconcileMaterials();
    await putMaterials(this.projectId, [material]);
    this.dirty = true;
    this.bumpGeneration();
    this.scheduleSave();
    this.emit();
  }

  private stripPcm(m: Material): MaterialMeta {
    return {
      id: m.id,
      name: m.name,
      kind: m.kind,
      sampleCount: m.sampleCount,
      createdAt: m.createdAt,
    };
  }

  /** 把已知素材元数据并入文档（seek/重放后旧快照可能缺少新素材） */
  private reconcileMaterials(): void {
    if (!this.history) return;
    const doc = this.history.doc;
    const known = new Map(doc.materials.map((m) => [m.id, m]));
    for (const m of this.materials.values()) {
      if (!known.has(m.id)) doc.materials.push(this.stripPcm(m));
    }
  }

  // ---------- 选区 ----------
  setSelection(sel: Selection | null): void {
    this.selection = sel;
    this.emit();
  }

  // ---------- 编辑动作（全部走历史，拒绝则原样保留选区） ----------
  private ensureHistory(): EditorHistory {
    if (!this.history) throw new Error('没有打开的工程');
    return this.history;
  }

  private run(label: string, spec: OpSpec): OpResult {
    const h = this.ensureHistory();
    const result = h.execute(label, spec);
    if (!result.ok) {
      this.lastMessage = `已拒绝：${result.reason}（选区保留）`;
      this.emit();
      return result;
    }
    this.reconcileMaterials();
    this.bumpGeneration();
    this.onDocChangedForDucking();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
    return result;
  }

  addTrack(name: string, color: string): OpResult {
    return this.run('新建轨道', { type: 'addTrack', name, color });
  }

  setTrackLocked(track: Track, locked: boolean): OpResult {
    return this.run(locked ? '锁定轨道' : '解锁轨道', { type: 'lock', trackId: track.id, locked });
  }

  renameTrack(trackId: string, name: string): OpResult {
    return this.run('重命名轨道', { type: 'renameTrack', trackId, name });
  }

  createClip(spec: Omit<Clip, 'id'>): OpResult {
    return this.run('新建片段', { type: 'create', spec });
  }

  moveClip(clipId: string, newStart: number): OpResult {
    return this.run('移动片段', { type: 'move', clipId, newStart });
  }

  setClipGain(clipId: string, gain: number): OpResult {
    return this.run('调整增益', { type: 'gain', clipId, gain });
  }

  setClipMuted(clipId: string, muted: boolean): OpResult {
    return this.run(muted ? '静音片段' : '取消静音', { type: 'mute', clipId, muted });
  }

  trimClipSource(clipId: string, sourceStart: number, sourceEnd: number): OpResult {
    return this.run('裁短片段', { type: 'trim', clipId, sourceStart, sourceEnd });
  }

  splitClip(clipId: string, at: number): OpResult {
    return this.run('拆分片段', { type: 'split', clipId, at });
  }

  deleteSelection(): OpResult {
    if (!this.selection) return { ok: false, reason: '没有选区' };
    const s = this.selection;
    return this.run(s.mode === 'blank' ? '留白删除' : '联动收拢', {
      type: 'delete',
      rangeStart: s.start,
      rangeEnd: s.end,
      mode: s.mode,
      linkedTracks: s.linkedTrackIds,
    });
  }

  // ---------- 配乐避让 ----------

  /** 当前输入的人声指纹（与自动包络的 fingerprint 比对即知是否过期） */
  currentDuckFingerprint(): string {
    if (!this.history) return '';
    return computeVoiceFingerprint(this.history.doc, this.duckConfig, programLength(this.history.doc));
  }

  /**
   * 有效包络（自动 + 覆盖 + 旁路）。仅当未过期且未旁路时 applied=true。
   * 渲染/试听/导出都以它为准，绝不使用过期结果。
   */
  effectiveEnvelope(): EffectiveEnvelope {
    return composeEffectiveEnvelope(
      this.duckAuto,
      this.duckOverrides,
      this.currentDuckFingerprint(),
      this.duckConfig.bypass,
    );
  }

  /** 供 render/playback 使用的配乐避让参数（无效/过期/旁路时返回 null） */
  private duckApplyForCurrent(): { musicTrackId: string; gainAt: (p: number) => number } | null {
    const eff = this.effectiveEnvelope();
    if (!eff.applied || this.duckConfig.musicTrackId === null) return null;
    const lookup = makeGainLookup(eff);
    return { musicTrackId: this.duckConfig.musicTrackId, gainAt: (p) => lookup.at(p) };
  }

  /** 更新配置（不进入撤销栈），使自动结果立即过期并（可选）触发重算 */
  setDuckConfig(patch: Partial<DuckingConfig>, opts: { recompute?: boolean } = {}): void {
    this.duckConfig = { ...this.duckConfig, ...patch, intervals: patch.intervals
      ? patch.intervals.map(([s, e]) => [s, e] as [number, number])
      : this.duckConfig.intervals };
    this.duckError = null;
    this.markDuckDirty();
    this.dirty = true;
    this.scheduleSave();
    this.emit(); // 指纹已变 => 自动结果立即过期，界面显示“待重算”
    if (opts.recompute ?? true) this.scheduleDuckRecompute();
  }

  setDuckMode(mode: DuckingConfig['mode']): void {
    this.setDuckConfig({ mode });
  }

  setDuckBypass(bypass: boolean): void {
    this.duckConfig = { ...this.duckConfig, bypass };
    this.markDuckDirty();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  setDuckIntervals(intervals: Array<[number, number]>): void {
    this.setDuckConfig({ intervals });
  }

  /** 用当前时间线选区作为一条已确认活动区间 */
  addIntervalFromSelection(): { ok: boolean; reason?: string } {
    if (!this.selection) return { ok: false, reason: '先在时间线标尺上拖出选区' };
    const { start, end } = this.selection;
    if (end <= start) return { ok: false, reason: '选区为空' };
    this.setDuckConfig({ intervals: [...this.duckConfig.intervals, [start, end]] });
    return { ok: true };
  }

  removeDuckInterval(index: number): void {
    const next = this.duckConfig.intervals.filter((_, i) => i !== index);
    this.setDuckConfig({ intervals: next });
  }

  clearDuckIntervals(): void {
    this.setDuckConfig({ intervals: [] });
  }

  /** 用“人声轨上所有未静音片段”快速生成候选活动区间（编辑仍可再增删） */
  useVoiceClipsAsIntervals(): { ok: boolean; count: number; reason?: string } {
    if (!this.history || this.duckConfig.voiceTrackId === null) {
      return { ok: false, count: 0, reason: '请先指定人声轨' };
    }
    const intervals = intervalsFromVoiceClips(this.history.doc, this.duckConfig.voiceTrackId);
    this.setDuckConfig({ intervals });
    return { ok: true, count: intervals.length };
  }

  /**
   * 实际重算：读取经过片段增益、尚未混入配乐的人声 PCM（仅人声轨、未静音），
   * 生成/绘制/保存自动包络。串行化并带代次保护：任何一次新编辑都会让旧在途结果作废。
   */
  async computeDuckEnvelope(): Promise<void> {
    if (!this.history) return;
    const configErr = validateDuckingConfig(this.duckConfig);
    if (configErr) {
      this.duckError = configErr;
      this.markDuckDirty();
      this.emit();
      return;
    }
    if (!this.history.doc.materials.length) return;
    const doc = structuredClone(this.history.doc);
    const length = duckProgramLength(doc);
    const config = structuredClone(this.duckConfig);
    const fingerprintAtStart = computeVoiceFingerprint(doc, config, length);
    const pcmOf = (id: string): Float32Array => this.pcmOf(id);
    const voicePcm = computeVoiceOnlyPcm(doc, pcmOf, config.voiceTrackId, length);

    const generation = this.generation;
    this.duckComputing = true;
    this.markDuckDirty();
    this.emit();

    // 串行化：等待前一次结束再计算，避免竞态
    const run = this.duckRuns.then(async () => {
      if (this.isStale(generation)) return; // 期间发生编辑，放弃（旧结果不冒充当前）
      // 让出一次事件循环，使“重算中”状态可见
      await new Promise((r) => setTimeout(r, 0));
      if (this.isStale(generation)) return;
      try {
        const auto = buildAutoEnvelope(doc, config, voicePcm, length);
        if (this.isStale(generation) || !this.history) return;
        // 仅当指纹仍与当前输入一致时才写回（双保险）
        const nowFp = this.currentDuckFingerprint();
        if (nowFp !== fingerprintAtStart) return;
        this.duckAuto = auto;
        this.lastComputedAuto = auto;
        this.duckError = null;
        this.markDuckDirty();
      } catch (e) {
        this.duckError = (e as Error).message;
        this.markDuckDirty();
      }
    });
    this.duckRuns = run;
    await run;
    // 仅当本次仍是当前代次时才清除“计算中”，避免旧任务误清
    if (generation === this.generation) {
      this.duckComputing = false;
      this.markDuckDirty();
      this.emit();
    }
  }

  /** 防抖自动重算（编辑后调用）；显式按钮仍调 computeDuckEnvelope */
  private duckRecomputeTimer: ReturnType<typeof setTimeout> | null = null;
  scheduleDuckRecompute(): void {
    if (this.duckRecomputeTimer) clearTimeout(this.duckRecomputeTimer);
    this.duckRecomputeTimer = setTimeout(() => {
      this.duckRecomputeTimer = null;
      void this.computeDuckEnvelope();
    }, 60);
  }

  /** 结构变更后：自动结果立刻过期（指纹已变），并触发防抖重算 */
  private onDocChangedForDucking(): void {
    if (!this.history) return;
    // 标记避让快照重建 => 下次 emit 时按新指纹判定 stale（旧结果立即“过期”）
    this.markDuckDirty();
    if (this.duckAuto) this.scheduleDuckRecompute();
  }

  /**
   * 圈定人工覆盖：冻结当前（自动或既有有效）包络在该范围内的原节点，写明理由。
   * 覆盖只叠加、不参与重算，故“新一轮自动计算不得冲掉已确认覆盖”。
   */
  addDuckOverride(start: number, end: number, reason: string): { ok: boolean; reason?: string } {
    if (end <= start) return { ok: false, reason: '覆盖范围为空' };
    const source = this.duckAuto;
    if (!source) return { ok: false, reason: '尚无可冻结的自动包络，请先完成一次重算' };
    const fp = this.currentDuckFingerprint();
    const id = makeId('ovr');
    const ov = makeOverride(source, start, end, reason, fp, id);
    // 覆盖之间也按范围互斥：删掉被新覆盖完整包含的旧覆盖，避免重复叠加
    this.duckOverrides = this.duckOverrides.filter((o) => !(o.start >= ov.start && o.end <= ov.end));
    this.duckOverrides.push(ov);
    this.markDuckDirty();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
    return { ok: true };
  }

  removeDuckOverride(id: string): void {
    this.duckOverrides = this.duckOverrides.filter((o) => o.id !== id);
    this.markDuckDirty();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  clearDuckOverrides(): void {
    this.duckOverrides = [];
    this.markDuckDirty();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  /** 自动结果与覆盖的持久化快照（随工程保存） */
  duckPersistState(): PersistedDuckingState {
    return {
      config: structuredClone(this.duckConfig),
      auto: this.duckAuto ? structuredClone(this.duckAuto) : null,
      overrides: structuredClone(this.duckOverrides),
    };
  }

  private restoreDucking(state: PersistedDuckingState | null | undefined): void {
    if (!state) {
      this.duckConfig = { ...DEFAULT_DUCK_CONFIG };
      this.duckAuto = null;
      this.duckOverrides = [];
      return;
    }
    this.duckConfig = { ...DEFAULT_DUCK_CONFIG, ...state.config };
    this.duckAuto = state.auto ?? null;
    this.duckOverrides = state.overrides ?? [];
  }

  // ---------- 逐节点试听 ----------

  /** 当前正在试听的节点（null 表示无） */
  get auditioning(): string | null {
    return this.auditioningNodeId;
  }

  /**
   * 仅试听配乐轨（含包络），从 start 到 end；用于“逐节点试听”。
   * 使用保存版包络（即便正处于重算/过期）——界面须明确标注“保存版本”，
   * 不得把它当作新输入的当前结果。
   */
  auditionDuckingRange(start: number, end: number, nodeId: string | null): void {
    if (!this.history) return;
    const doc = this.history.doc;
    const length = programLength(doc);
    const from = Math.max(0, Math.min(start, length));
    const until = Math.max(from, Math.min(end, length));
    if (until <= from) {
      this.lastMessage = '试听范围为空';
      this.emit();
      return;
    }
    const eff = this.effectiveEnvelope();
    const musicTrackId = this.duckConfig.musicTrackId;
    const duck =
      musicTrackId !== null && eff.segments.length > 0
        ? { musicTrackId, gainAt: (p: number) => makeGainLookup(eff).at(p) }
        : null;
    (this.playback as PlaybackEngine).play(doc, this.pcmOf, from, length, {
      duck,
      until,
    });
    this.auditioningNodeId = nodeId;
    this.playing = true;
    this.headSample = from;
    this.emit();
  }

  /** 停止试听 */
  stopAudition(): void {
    this.auditioningNodeId = null;
    this.stopPlay();
  }

  // ---------- 编辑历史钩子：任何结构变更后令自动结果先失效 ----------


  undo(): void {
    const h = this.ensureHistory();
    if (!h.canUndo) return;
    h.undo();
    this.reconcileMaterials();
    this.bumpGeneration();
    this.onDocChangedForDucking();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  redo(): void {
    const h = this.ensureHistory();
    if (!h.canRedo) return;
    h.redo();
    this.reconcileMaterials();
    this.bumpGeneration();
    this.onDocChangedForDucking();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  /** 恢复到第 step 步：记录实际检查点与重放命令序号 */
  seekToStep(step: number): void {
    const h = this.ensureHistory();
    const detail = h.seekTo(step);
    this.lastRestoreSteps = { checkpointStep: detail.checkpointStep, replayed: detail.replayed };
    this.reconcileMaterials();
    this.bumpGeneration();
    this.onDocChangedForDucking();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  historyMetrics(initialClipCount: number): HistoryMetrics {
    return this.ensureHistory().metrics(initialClipCount);
  }

  historyLog(): HistoryLog {
    return this.ensureHistory().toLog();
  }

  get stepInfo(): { cursor: number; total: number; canUndo: boolean; canRedo: boolean } {
    const h = this.history;
    if (!h) return { cursor: 0, total: 0, canUndo: false, canRedo: false };
    return { cursor: h.cursorStep, total: h.appliedCount, canUndo: h.canUndo, canRedo: h.canRedo };
  }

  // ---------- 播放头 ----------
  setHead(sample: number): void {
    this.headSample = Math.max(0, Math.round(sample));
    this.playback.stop();
    this.playing = false;
    this.emit();
  }

  get head(): number {
    return this.headSample;
  }

  get programLengthSamples(): number {
    return this.history ? programLength(this.history.doc) : 0;
  }

  integrityProblems(): string[] {
    return this.history ? checkClipIntegrity(this.history.doc) : [];
  }

  // ---------- 播放（按引用调度，不预混） ----------
  togglePlay(): void {
    if (!this.history) return;
    if (this.playing) {
      this.playback.stop();
      this.playing = false;
      this.auditioningNodeId = null;
      this.emit();
      return;
    }
    const doc = this.history.doc;
    const length = programLength(doc);
    if (length === 0) {
      this.lastMessage = '节目为空，没有可播放的片段';
      this.emit();
      return;
    }
    const from = Math.min(this.headSample, length);
    // 试听同样应用有效（未过期、未旁路）的避让包络，绝不使用过期结果
    (this.playback as PlaybackEngine).play(doc, this.pcmOf, from, length, {
      duck: this.duckApplyForCurrent(),
    });
    this.auditioningNodeId = null;
    this.playing = true;
    this.emit();
  }

  stopPlay(): void {
    this.playback.stop();
    this.playing = false;
    this.auditioningNodeId = null;
    this.emit();
  }

  /**
   * 导出 WAV：先固定导出快照（引用与编辑状态 + 避让包络），再实际解析引用渲染。
   * 配乐避让仅在有效且未旁路时应用；过期/旁路则不压。
   * 超幅 => OverrangeError，拒绝导出，绝不截顶。
   * 导出启动后文档再变化，也只影响下一次导出（本次基于快照）。
   */
  exportWav(): ExportOutcome {
    if (!this.history) throw new Error('没有打开的工程');
    const problems = checkClipIntegrity(this.history.doc);
    if (problems.length > 0) throw new Error(`完整性校验失败：${problems.join('；')}`);
    const duck = this.duckApplyForCurrent();
    const duckInfo = duck
      ? { musicTrackId: duck.musicTrackId, applied: true }
      : this.duckConfig.musicTrackId !== null
        ? { musicTrackId: this.duckConfig.musicTrackId, applied: false }
        : null;
    const snapshot = buildExportSnapshot(this.history.doc, duckInfo);
    const rendered = renderProgram(snapshot.doc, this.pcmOf, {
      duck,
    });
    if (rendered.overrange) throw new OverrangeError(rendered.peak, rendered.peakAt);
    const buffer = encodeWav16(rendered.pcm);
    return {
      blob: new Blob([buffer], { type: 'audio/wav' }),
      peak: rendered.peak,
      peakAt: rendered.peakAt,
      lengthSamples: rendered.lengthSamples,
      snapshot,
    };
  }

  // ---------- 波形（异步、代次保护） ----------
  async getWaveform(materialId: string): Promise<Float32Array | null> {
    const cached = this.waveformCache.get(materialId);
    if (cached) return cached;
    const m = this.materials.get(materialId);
    if (!m) return null;
    const { token, generation } = this.issueToken();
    const { computeWaveformPeaks } = await import('../audio/render');
    const peaks = await computeWaveformPeaks(m.pcm, 240, token);
    if (this.isStale(generation)) return null; // 旧任务，丢弃
    this.waveformCache.set(materialId, peaks);
    this.emit();
    return peaks;
  }

  // ---------- 保存 ----------
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (!this.projectId || this.conflict) return; // 冲突未解决前不自动覆盖
    this.saveTimer = setTimeout(() => {
      void this.flushSave();
    }, AUTOSAVE_DELAY);
  }

  async flushSave(): Promise<void> {
    if (!this.projectId || !this.history || !this.dirty || this.saving) return;
    this.saving = true;
    this.emit();
    const record: ProjectRecord = {
      id: this.projectId,
      name: this.history.doc.programName,
      doc: structuredClone(this.history.doc),
      revision: this.revision,
      updatedAt: Date.now(),
      ducking: this.duckPersistState(),
    };
    try {
      const saved = await saveProject(record, this.revision);
      await saveHistory(this.projectId, this.history.toLog());
      this.revision = saved.revision;
      this.dirty = false;
      this.lastMessage = `已自动保存（修订号 ${this.revision}）`;
    } catch (e) {
      if (e instanceof ConflictError) {
        const remote = await loadProject(this.projectId);
        this.conflict = { expected: e.expectedRevision, actual: e.actualRevision, remote };
        this.lastMessage = '保存冲突：工程已在其他标签修改';
      } else {
        this.lastMessage = `保存失败：${(e as Error).message}`;
      }
    } finally {
      this.saving = false;
      this.emit();
    }
  }

  /** 冲突解决：放弃本地，载入远端版本 */
  async resolveConflictReload(): Promise<void> {
    if (!this.projectId || !this.conflict) return;
    await this.openProject(this.projectId);
    this.lastMessage = '已载入其他标签保存的版本';
    this.emit();
  }

  /** 冲突解决：本地版本另存为新工程 */
  async resolveConflictSaveAs(newName: string): Promise<void> {
    if (!this.history) return;
    const newId = makeId('proj');
    const rec = await saveAsNewProject(
      newId,
      newName,
      this.history.doc,
      this.listMaterials(),
      this.history.toLog(),
      this.duckPersistState(),
    );
    this.projectId = rec.id;
    this.revision = rec.revision;
    this.conflict = null;
    this.dirty = false;
    this.lastMessage = `已另存为新工程「${newName}」`;
    this.emit();
  }

  clearMessage(): void {
    this.lastMessage = null;
    this.emit();
  }
}

// 引擎动作再导出，供无 store 的测试/脚本直接使用
export {
  addTrack,
  createClip,
  deleteRange,
  moveClip,
  setClipGain,
  setClipMuted,
  setTrackLocked,
  splitClip,
  trimClipSource,
  renameTrack,
};
