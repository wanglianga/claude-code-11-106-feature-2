import { useMemo, useState } from 'react';
import type { WorkbenchStore } from '../state/store';
import { SAMPLE_RATE } from '../audio/types';
import {
  DUCK_MAX_ACTIVE_GAIN,
  DUCK_MIN_GAIN,
  sampleEnvelopeCurve,
  type GainSegment,
} from '../audio/ducking';

const W = 320;
const H = 96;
const PAD = 6;

const MODE_LABEL: Record<'fixed' | 'adaptive', string> = {
  fixed: '固定增益（统一压低，稳定易审核）',
  adaptive: '自适应（按实测强弱，保留不同背景量）',
};

function fmt(x: number): string {
  return (x / SAMPLE_RATE).toFixed(2) + 's';
}

/** 包络曲线：背景为活动区涂层，有效增益以折线画出；过期显示为虚线幽灵 */
function EnvelopeGraph({
  segments,
  nodes,
  bypass,
  stale,
  projectLength,
}: {
  segments: GainSegment[];
  nodes: Array<{ at: number; start: number; end: number; gain: number }>;
  bypass: boolean;
  stale: boolean;
  projectLength: number;
}): JSX.Element {
  const total = Math.max(1, projectLength);
  const curve = useMemo(
    () => sampleEnvelopeCurve({ segments }, total, W),
    [segments, total],
  );
  // 增益映射到 y：1.0 在顶、0 在底（方便看压低）
  const yFor = (g: number) => PAD + (1 - g) * (H - PAD * 2);
  const xFor = (s: number) => (s / total) * W;
  let path = '';
  for (let i = 0; i < curve.length; i += 1) {
    const x = (i / (curve.length - 1 || 1)) * W;
    const y = yFor(curve[i]);
    path += (i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1) + ' ';
  }
  return (
    <svg width={W} height={H} className="duck-graph" aria-label="配乐避让包络">
      <rect x={0} y={0} width={W} height={H} fill="#0d1117" rx={4} />
      {/* 参考线 1.0 / 0.5 / 0.125 */}
      {[1, 0.5, DUCK_MIN_GAIN].map((g) => (
        <line
          key={g}
          x1={0}
          x2={W}
          y1={yFor(g)}
          y2={yFor(g)}
          stroke={g === 1 ? '#33404f' : '#263241'}
          strokeDasharray={g === 1 ? '' : '3 3'}
          strokeWidth={0.6}
        />
      ))}
      <text x={2} y={yFor(1) + 8} fill="#5b6b7f" fontSize={8}>
        1.0
      </text>
      <text x={2} y={yFor(0.5) + 8} fill="#5b6b7f" fontSize={8}>
        0.5
      </text>
      <text x={2} y={yFor(DUCK_MIN_GAIN) + 8} fill="#5b6b7f" fontSize={8}>
        0.125
      </text>
      {/* 活动区涂层 */}
      {nodes.map((n, i) => (
        <rect
          key={i}
          x={xFor(n.start)}
          y={PAD}
          width={Math.max(1, xFor(n.end) - xFor(n.start))}
          height={H - PAD * 2}
          fill="rgba(245,133,24,0.10)"
        />
      ))}
      {/* 包络曲线 */}
      {bypass ? (
        <line x1={0} x2={W} y1={yFor(1)} y2={yFor(1)} stroke="#6b7280" strokeWidth={1.5} />
      ) : (
        <path
          d={path}
          fill="none"
          stroke={stale ? '#e45756' : '#54d6a3'}
          strokeWidth={1.6}
          strokeDasharray={stale ? '4 3' : ''}
        />
      )}
      {bypass && (
        <text x={W / 2} y={H / 2} fill="#cbd5e1" fontSize={11} textAnchor="middle">
          已旁路（输出 1.0）
        </text>
      )}
    </svg>
  );
}

export function DuckingPanel({ store }: { store: WorkbenchStore }): JSX.Element {
  const snap = store.getSnapshot();
  const duck = snap.ducking;
  const doc = snap.doc;
  const length = store.programLengthSamples;
  const [reasonText, setReasonText] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const cfg = duck.config;
  const voiceTrack = doc.tracks.find((t) => t.id === cfg.voiceTrackId);
  const musicTrack = doc.tracks.find((t) => t.id === cfg.musicTrackId);

  const statusText = duck.error
    ? `错误：${duck.error}`
    : duck.computing
      ? '重算中…（当前显示的是保存版本，不能当作新输入的结果）'
      : duck.auto === null
        ? '尚未生成自动包络'
        : duck.stale
          ? '人声/区间已变化：旧的自动结果已失效，等待重算'
          : '自动包络与当前输入一致';

  const rangeFromSelection = () => {
    const r = store.addIntervalFromSelection();
    setMsg(r.ok ? '已把时间线选区加入活动区间' : r.reason ?? '失败');
  };
  const useClips = () => {
    const r = store.useVoiceClipsAsIntervals();
    setMsg(r.ok ? `已用 ${r.count} 个未静音人声片段生成活动区间` : r.reason ?? '失败');
  };

  const nodeAudition = (n: { at: number; end: number; id: string }) => {
    // 试听覆盖该节点及其两侧 0.1s 过渡
    store.auditionDuckingRange(Math.max(0, n.at - 0.1 * SAMPLE_RATE), n.end + 0.1 * SAMPLE_RATE, n.id);
    setMsg(
      store.getSnapshot().ducking.stale || store.getSnapshot().ducking.computing
        ? `正在试听保存版本节点 ${n.id}（非新输入的当前结果）`
        : `试听节点 ${n.id}`,
    );
  };

  return (
    <section className="panel ducking-panel">
      <h2>配乐避让工作区</h2>
      <p className="hint">
        直接指定人声轨、配乐轨与已确认的人声活动区间（不接语音识别）。计算只读“经过片段增益、尚未混入配乐”的人声
        PCM，配乐自身不会触发压低。
      </p>

      <div className="duck-row">
        <label>
          人声轨
          <select
            value={cfg.voiceTrackId ?? ''}
            onChange={(e) => store.setDuckConfig({ voiceTrackId: e.target.value || null })}
          >
            <option value="">选择…</option>
            {doc.tracks.map((t) => (
              <option key={t.id} value={t.id} disabled={t.id === cfg.musicTrackId}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          配乐轨
          <select
            value={cfg.musicTrackId ?? ''}
            onChange={(e) => store.setDuckConfig({ musicTrackId: e.target.value || null })}
          >
            <option value="">选择…</option>
            {doc.tracks.map((t) => (
              <option key={t.id} value={t.id} disabled={t.id === cfg.voiceTrackId}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {voiceTrack && musicTrack && (
        <p className="hint">
          人声轨「{voiceTrack.name}」→ 避让作用在配乐轨「{musicTrack.name}」；
          人声轨片段增益与静音参与计算，配乐轨不参与。
        </p>
      )}

      <div className="duck-row">
        <button onClick={rangeFromSelection} disabled={!snap.selection}>
          + 用当前选区作活动区间
        </button>
        <button onClick={useClips} disabled={!cfg.voiceTrackId}>
          用人声片段生成区间
        </button>
        <button onClick={() => store.clearDuckIntervals()} disabled={cfg.intervals.length === 0}>
          清空区间
        </button>
      </div>

      <ul className="duck-intervals">
        {cfg.intervals.length === 0 && <li className="hint">还没有活动区间。</li>}
        {cfg.intervals.map(([s, e], i) => (
          <li key={i}>
            <span>
              区间 {i + 1}: [{fmt(s)} → {fmt(e)})
            </span>
            <button className="danger" onClick={() => store.removeDuckInterval(i)}>
              删除
            </button>
          </li>
        ))}
      </ul>

      <div className="duck-row">
        <label>
          模式
          <select value={cfg.mode} onChange={(e) => store.setDuckMode(e.target.value as 'fixed' | 'adaptive')}>
            {(Object.keys(MODE_LABEL) as Array<'fixed' | 'adaptive'>).map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="duck-row duck-params">
        <label>
          活动区增益 floor（{DUCK_MIN_GAIN}–{DUCK_MAX_ACTIVE_GAIN}）
          <input
            type="number"
            step={0.005}
            min={DUCK_MIN_GAIN}
            max={DUCK_MAX_ACTIVE_GAIN}
            value={cfg.floor}
            onChange={(e) => store.setDuckConfig({ floor: Number(e.target.value) })}
          />
        </label>
        {cfg.mode === 'adaptive' && (
          <>
            <label>
              ceiling（{DUCK_MIN_GAIN}–{DUCK_MAX_ACTIVE_GAIN}）
              <input
                type="number"
                step={0.005}
                min={DUCK_MIN_GAIN}
                max={DUCK_MAX_ACTIVE_GAIN}
                value={cfg.ceiling}
                onChange={(e) => store.setDuckConfig({ ceiling: Number(e.target.value) })}
              />
            </label>
            <label>
              RMS 低→ceiling
              <input
                type="number"
                step={0.05}
                min={0}
                value={cfg.rmsMin}
                onChange={(e) => store.setDuckConfig({ rmsMin: Number(e.target.value) })}
              />
            </label>
            <label>
              RMS 高→floor
              <input
                type="number"
                step={0.05}
                min={0}
                value={cfg.rmsMax}
                onChange={(e) => store.setDuckConfig({ rmsMax: Number(e.target.value) })}
              />
            </label>
          </>
        )}
      </div>

      <div className="duck-row">
        <button className="primary" onClick={() => void store.computeDuckEnvelope()} disabled={duck.computing}>
          {duck.computing ? '重算中…' : '重算并生成包络'}
        </button>
        <label className="duck-toggle">
          <input type="checkbox" checked={cfg.bypass} onChange={(e) => store.setDuckBypass(e.target.checked)} />
          旁路包络（试听原声）
        </label>
      </div>
      <p className={duck.stale || duck.computing ? 'hint stale' : 'hint ok'}>{statusText}</p>

      <EnvelopeGraph
        segments={duck.effective.segments}
        nodes={duck.effective.nodes}
        bypass={duck.effective.bypass}
        stale={duck.effective.stale}
        projectLength={length}
      />

      {duck.stats && (
        <p className="hint">
          增益范围 {duck.stats.minGain.toFixed(3)}–{duck.stats.maxGain.toFixed(3)}；活动区样本 ≈
          {duck.stats.duckedSamples}；空窗口 {duck.stats.emptyWindows} 个（RMS=0，无除零）；
          非有限窗口 {duck.stats.nonFiniteWindows} 个（必须为 0）。
        </p>
      )}

      <h3>逐节点试听</h3>
      <ul className="duck-nodes">
        {duck.effective.nodes.length === 0 && <li className="hint">暂无自动节点。</li>}
        {duck.effective.nodes.map((n) => (
          <li key={n.id} className={n.source === 'manual' ? 'manual' : ''}>
            <span>
              节点 {n.id}：{fmt(n.start)}–{fmt(n.end)} 增益 {n.gain.toFixed(3)}
              {('rms' in n ? ` RMS ${(n as { rms: number }).rms.toFixed(3)}` : '')}
              {n.source === 'manual' ? '（人工覆盖，保留原自动节点）' : ''}
            </span>
            <button onClick={() => nodeAudition(n)}>{store.auditioning === n.id ? '试听中…' : '试听'}</button>
          </li>
        ))}
      </ul>
      {store.auditioning && (
        <button onClick={() => store.stopAudition()}>停止逐节点试听</button>
      )}

      <h3>人工覆盖</h3>
      <p className="hint">
        覆盖时冻结所选范围内的原自动节点并记录理由；新一轮自动计算不会冲掉已确认覆盖。
      </p>
      <div className="duck-row">
        <input
          type="text"
          placeholder="覆盖理由（必填，便于审核）"
          value={reasonText}
          onChange={(e) => setReasonText(e.target.value)}
        />
        <button
          disabled={!snap.selection || reasonText.trim().length === 0 || !duck.auto}
          onClick={() => {
            if (!snap.selection) return;
            const r = store.addDuckOverride(snap.selection.start, snap.selection.end, reasonText.trim());
            setMsg(r.ok ? '已圈定人工覆盖' : r.reason ?? '失败');
            if (r.ok) setReasonText('');
          }}
        >
          用选区圈定覆盖
        </button>
      </div>
      <ul className="duck-overrides">
        {duck.overrides.length === 0 && <li className="hint">暂无覆盖。</li>}
        {duck.overrides.map((o) => (
          <li key={o.id}>
            <span>
              覆盖 [{fmt(o.start)} → {fmt(o.end)}) 理由：{o.reason}；冻结原自动节点 {o.autoNodes.length} 个
            </span>
            <button className="danger" onClick={() => store.removeDuckOverride(o.id)}>
              解除
            </button>
          </li>
        ))}
      </ul>
      {duck.overrides.length > 0 && (
        <button onClick={() => store.clearDuckOverrides()}>清除全部覆盖</button>
      )}

      {msg && (
        <p className="hint" onClick={() => setMsg(null)}>
          {msg}
        </p>
      )}
    </section>
  );
}
