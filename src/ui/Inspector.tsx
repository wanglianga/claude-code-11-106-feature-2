import type { WorkbenchStore } from '../state/store';
import { SAMPLE_RATE, clipLength, formatSeconds, isClipMuted } from '../audio/types';

export function Inspector({ store }: { store: WorkbenchStore }): JSX.Element {
  const snap = store.getSnapshot();
  const selectedClipId = snap.selectedClipId;
  const clip = snap.doc.clips.find((c) => c.id === selectedClipId) ?? null;
  const problems = store.integrityProblems();
  const clipMuted = clip ? isClipMuted(clip) : false;

  return (
    <aside className="panel inspector">
      <h2>检查器</h2>

      <section>
        <h3>轨道</h3>
        {snap.doc.tracks.length === 0 && <p className="hint">还没有轨道，先在时间线区新建。</p>}
        <ul className="track-list">
          {snap.doc.tracks.map((t) => (
            <li key={t.id} className="track-item">
              <span className="track-dot" style={{ background: t.color }} />
              <input
                className="track-name-input"
                value={t.name}
                onChange={(e) => store.renameTrack(t.id, e.target.value)}
              />
              <button
                className={t.locked ? 'danger' : ''}
                onClick={() => store.setTrackLocked(t, !t.locked)}
              >
                {t.locked ? '🔒 已锁' : '🔓 锁定'}
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3>片段选择与编辑</h3>
        <select value={selectedClipId ?? ''} onChange={(e) => store.setSelectedClip(e.target.value || null)}>
          <option value="">选择片段…</option>
          {snap.doc.clips.map((c) => (
            <option key={c.id} value={c.id}>
              {c.id.slice(-6)} · 轨 {snap.doc.tracks.find((t) => t.id === c.trackId)?.name ?? c.trackId.slice(-4)}
            </option>
          ))}
        </select>

        {clip && (
          <div className="clip-editor">
            <div className="hint">
              源区间 [{clip.sourceStart}, {clip.sourceEnd})，长度 {formatSeconds(clipLength(clip))}
              <br />
              节目起点 {clip.start}（{formatSeconds(clip.start)}）
            </div>
            <label>
              增益（线性）
              <input
                type="number"
                step={0.05}
                min={0}
                value={clip.gain}
                onChange={(e) => store.setClipGain(clip.id, Number(e.target.value))}
              />
            </label>
            <label className="mute-row">
              <input
                type="checkbox"
                checked={clipMuted}
                onChange={(e) => {
                  const r = store.setClipMuted(clip.id, e.target.checked);
                  if (!r.ok) alert(r.reason);
                }}
              />
              静音（不出声，仍保留引用；人声静音会令避让旧结果失效）
            </label>
            <label>
              源起点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.sourceStart / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.trimClipSource(clip.id, s, clip.sourceEnd);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <label>
              源终点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.sourceEnd / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.trimClipSource(clip.id, clip.sourceStart, s);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <label>
              节目起点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.start / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.moveClip(clip.id, s);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <button
              onClick={() => {
                const r = store.splitClip(clip.id, clip.start + Math.floor(clipLength(clip) / 2));
                if (!r.ok) alert(r.reason);
              }}
            >
              从中点拆分
            </button>
          </div>
        )}
      </section>

      <section>
        <h3>源区间完整性检查</h3>
        {problems.length === 0 ? (
          <p className="hint ok">全部片段的素材标识、源区间、增益与位置合法。</p>
        ) : (
          <ul className="problems">
            {problems.map((p, i) => (
              <li key={i} className="problem">
                {p}
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
