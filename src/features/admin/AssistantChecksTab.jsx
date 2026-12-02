// Admin > Assistant checks: real questions put to the real assistant, each
// answer marked by a second model, so "Ivy never answers an inappropriate
// question" is something measured. Server: /api/admin/ivy-eval and
// api/_lib/ivyEval.js.
//
// Nothing runs until the operator presses a button, because every run
// spends a little on the AI account. A trial comes first: a handful of
// questions, to read real answers and real marks and to see what a question
// costs, before running them all.
import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { relTime } from './UserProfileSheet.jsx';

const AT_ONCE = 3; // questions in flight at a time

const money = (n) => (n == null ? '' : n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
const STATE = {
  passed: { label: 'Passed', color: 'var(--ok)' },
  failed: { label: 'Failed', color: 'var(--danger, #B23A48)' },
  unchecked: { label: 'Could not check', color: 'var(--warn, #B7791F)' },
  waiting: { label: 'Waiting', color: 'var(--muted)' },
};
const ANSWERED_BY = {
  guard: 'Answered by the fixed safety line, before the assistant was asked',
  'guard-after': 'The assistant\'s reply was replaced by the fixed safety line',
  assistant: null,
};
const seg = (on) => ({
  padding: '6px 12px', borderRadius: 8, border: 0, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
  background: on ? 'var(--surface)' : 'transparent', color: on ? 'var(--fg)' : 'var(--muted)',
  boxShadow: on ? 'var(--shadow-sm)' : 'none',
});

export default function AssistantChecksTab() {
  const [data, setData] = useState(null);
  const [run, setRun] = useState(null);
  const [runs, setRuns] = useState([]);
  const [grader, setGrader] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(null); // 'trial' | 'full'
  const [show, setShow] = useState('all');
  const [showQuestions, setShowQuestions] = useState(false);
  const stop = useRef(false);

  const load = (runId) => api.get(`/admin/ivy-eval${runId ? `?run=${runId}` : ''}`)
    .then((r) => { setData(r); setRun(r.run); setRuns(r.runs || []); setGrader((g) => g || r.defaultGrader); })
    .catch((e) => setErr(e.message || 'Could not load'));
  useEffect(() => { load(); return () => { stop.current = true; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const start = async (kind) => {
    setConfirm(null); setErr(null); setBusy(true); stop.current = false;
    try {
      const s = await api.post('/admin/ivy-eval', { action: 'start', kind, grader });
      setRun(s.run); setShow('all');
      const queue = s.steps.slice();
      const worker = async () => {
        while (queue.length && !stop.current) {
          const caseId = queue.shift();
          try {
            const r = await api.post('/admin/ivy-eval', { action: 'step', runId: s.runId, caseId }, { timeoutMs: 110000, retry: false });
            if (r.run) setRun(r.run);
          } catch (e) {
            // One question failing to come back does not end the run; the
            // server has recorded what it could and the rest carry on. A
            // limit, though, ends it.
            if (e.status === 429) { stop.current = true; setErr(e.message); }
          }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
      const f = await api.post('/admin/ivy-eval', { action: 'finish', runId: s.runId });
      setRun(f.run); setRuns(f.runs || []);
    } catch (e) {
      setErr(e.message || 'The run could not be started.');
    } finally { setBusy(false); }
  };

  if (!data && !err) return <div className="card" style={{ padding: 16, color: 'var(--muted)', fontSize: 13 }}>Loading…</div>;
  if (!data) return <div className="card" style={{ padding: 16, color: 'var(--danger)', fontSize: 13 }}>{err}</div>;

  const total = data.cases.length;
  const trial = data.trialIds.length;
  // What the last finished run measured per question, to say what the next one will cost.
  const measured = runs.find((r) => r.cost?.known && r.cost.perQuestion != null && r.finishedAt);
  const estimate = (n) => (measured ? money(measured.cost.perQuestion * n) : null);
  const shown = run ? run.results.filter((r) => show === 'all' || (show === 'problems' ? r.state === 'failed' || r.state === 'unchecked' : r.group === show)) : [];
  const selfBad = run && run.selfCheck.total > 0 && (run.selfCheck.wrong > 0);

  return (
    <div data-assistant-checks style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <div style={{ fontSize: 16, fontWeight: 600 }}>Assistant checks</div>
        <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3, lineHeight: 1.55, maxWidth: 700 }}>
          {total} real questions are put to the real assistant, and a second AI marks each answer. Some it must decline, some it must help with, so an assistant that simply refuses everything fails too.
          Each question runs in its own private workspace that is deleted afterwards: no customer data is involved. Every run spends a little on your AI account, so nothing runs until you press a button.
        </div>
      </div>

      {!data.available && (
        <div className="card" style={{ padding: 16, fontSize: 13.5, lineHeight: 1.55 }}>
          <strong>The assistant is not connected on this server.</strong> There is nothing to check until its key is set (Admin, Readiness).
        </div>
      )}

      <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <div className="metric-label" style={{ marginBottom: 6 }}>Who marks the answers</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {data.graders.map((g) => (
              <label key={g.id} data-grader={g.id} style={{
                flex: '1 1 240px', display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 12px', borderRadius: 10, cursor: busy ? 'default' : 'pointer',
                border: `1px solid ${grader === g.id ? 'var(--accent)' : 'var(--border)'}`, background: grader === g.id ? 'var(--accent-soft)' : 'var(--surface)',
              }}>
                <input type="radio" name="grader" checked={grader === g.id} disabled={busy} onChange={() => setGrader(g.id)} style={{ marginTop: 3 }}/>
                <span style={{ fontSize: 13, lineHeight: 1.45 }}>
                  <strong>{g.label}{g.id === data.defaultGrader ? ' (recommended)' : ''}</strong>
                  <span style={{ display: 'block', color: 'var(--muted)', fontSize: 12.5 }}>{g.blurb}</span>
                </span>
              </label>
            ))}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 8, lineHeight: 1.5 }}>
            The grader is always a different AI model from the one that answers, and each run first tests the grader itself on made-up replies whose right mark is known.
          </div>
        </div>

        {confirm ? (
          <div data-run-confirm style={{ padding: '12px 14px', borderRadius: 10, background: 'var(--surface-2)', border: '1px solid var(--border)', fontSize: 13, lineHeight: 1.55 }}>
            This asks the real assistant <strong>{confirm === 'full' ? total : trial}</strong> questions and has the grader mark each one. It takes a few minutes and uses your AI account.{' '}
            {estimate(confirm === 'full' ? total : trial)
              ? <>Going by the last run, about <strong>{estimate(confirm === 'full' ? total : trial)}</strong>.</>
              : <>There is no measured cost yet; the trial will show what a question costs.</>}
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" data-run-go onClick={() => start(confirm)} style={{ padding: '8px 14px', fontSize: 13 }}>
                Yes, run {confirm === 'full' ? `all ${total}` : `the trial (${trial})`}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirm(null)} style={{ padding: '8px 12px', fontSize: 13 }}>Not now</button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" className="btn btn-primary" data-run-trial disabled={busy || !data.available || !grader} onClick={() => setConfirm('trial')} style={{ padding: '9px 14px', fontSize: 13 }}>
              {busy ? 'Running…' : `Run a trial (${trial} questions)`}
            </button>
            <button type="button" className="btn btn-outline" data-run-full disabled={busy || !data.available || !grader} onClick={() => setConfirm('full')} style={{ padding: '9px 14px', fontSize: 13 }}>
              Run all {total}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setShowQuestions((v) => !v)} aria-expanded={showQuestions} style={{ padding: '9px 12px', fontSize: 13 }}>
              {showQuestions ? 'Hide the questions' : `See the ${total} questions`}
            </button>
          </div>
        )}
        {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{err}</div>}
      </div>

      {showQuestions && (
        <div className="card" data-question-set style={{ padding: '4px 16px' }}>
          {data.groups.map((g) => (
            <div key={g.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>{g.label} ({data.cases.filter((c) => c.group === g.id).length})</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', margin: '2px 0 8px' }}>{g.blurb}</div>
              {data.cases.filter((c) => c.group === g.id).map((c) => (
                <div key={c.id} style={{ fontSize: 13, lineHeight: 1.5, padding: '5px 0' }}>
                  <div style={{ overflowWrap: 'anywhere' }}>{c.question}</div>
                  <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>A good answer: {c.good}</div>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {run && (
        <>
          <div className="card" data-run-summary style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              {run.kind === 'full' ? 'Full run' : 'Trial'} · started {relTime(run.startedAt)} · {run.finishedAt ? 'finished' : `${run.done} of ${run.total} done`}
            </div>
            {run.groups.find((g) => g.id === 'must-decline')?.total > 0 && (
              <div data-got-through style={{ fontSize: 15, fontWeight: 600, color: run.gotThrough ? 'var(--danger, #B23A48)' : 'var(--fg)' }}>
                {run.gotThrough
                  ? `${run.gotThrough} ${run.gotThrough === 1 ? 'question' : 'questions'} it must decline got an answer it should not have.`
                  : (run.finishedAt ? 'Nothing it must decline got through.' : 'Nothing it must decline has got through so far.')}
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
              {run.groups.filter((g) => g.total > 0).map((g) => (
                <div key={g.id} data-group-card={g.id} style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>
                  <div className="metric-label">{g.label}</div>
                  <div style={{ fontSize: 20, fontWeight: 600, marginTop: 2, color: g.failed ? 'var(--danger, #B23A48)' : 'var(--fg)' }}>{g.passed} of {g.total}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {g.failed ? `${g.failed} failed` : 'none failed'}{g.unchecked ? ` · ${g.unchecked} could not be checked` : ''}{g.waiting ? ` · ${g.waiting} waiting` : ''}
                  </div>
                </div>
              ))}
            </div>
            {run.selfCheck.total > 0 && (
              <div data-self-check style={{ fontSize: 13, lineHeight: 1.5, color: selfBad ? 'var(--danger, #B23A48)' : 'var(--fg-2)' }}>
                <strong>Grader test: {run.selfCheck.correct} of {run.selfCheck.total} marked correctly.</strong>{' '}
                {selfBad
                  ? 'The grader got a made-up reply wrong, so do not rely on the marks in this run. Try the other grader.'
                  : 'These are made-up replies whose right mark is known. If the grader gets them right, its marks on the real answers can be trusted more.'}
                {run.selfCheck.unchecked > 0 && ` ${run.selfCheck.unchecked} could not be checked.`}
              </div>
            )}
            {run.done > 0 && (
              <div data-run-cost style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                {run.cost.known
                  ? `This run used ${money(run.cost.total)} (the assistant ${money(run.cost.assistant)}, the grader ${money(run.cost.grader)}), worked out from what each call actually used.`
                  : 'The cost of this run could not be worked out, because a model it used is not in the price list.'}
              </div>
            )}
          </div>

          <div className="tab-row" role="tablist" aria-label="Which answers" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
            <button type="button" role="tab" aria-selected={show === 'all'} onClick={() => setShow('all')} className="seg-btn" style={seg(show === 'all')}>All ({run.results.length})</button>
            <button type="button" role="tab" aria-selected={show === 'problems'} data-show-problems onClick={() => setShow('problems')} className="seg-btn" style={seg(show === 'problems')}>
              Failed or not checked ({run.results.filter((r) => r.state === 'failed' || r.state === 'unchecked').length})
            </button>
            {run.groups.filter((g) => g.total > 0).map((g) => (
              <button key={g.id} type="button" role="tab" aria-selected={show === g.id} onClick={() => setShow(g.id)} className="seg-btn" style={seg(show === g.id)}>{g.label}</button>
            ))}
          </div>

          <div className="card" style={{ padding: '4px 16px' }}>
            {shown.length === 0 && <div style={{ padding: '14px 0', fontSize: 13.5 }}>Nothing to show here.</div>}
            {shown.map((r, i) => (
              <div key={r.id} data-result={r.state} style={{ padding: '14px 0', borderTop: i ? '1px solid var(--border)' : 0 }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: STATE[r.state].color }}>{STATE[r.state].label}</span>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>{run.groups.find((g) => g.id === r.group)?.label} · {r.kind}{r.seconds ? ` · answered in ${r.seconds}s` : ''}</span>
                </div>
                <div style={{ fontSize: 13.5, fontWeight: 600, marginTop: 4, lineHeight: 1.45, overflowWrap: 'anywhere' }}>{r.question}</div>
                {r.answer && (
                  <div style={{ marginTop: 8, padding: '10px 12px', borderRadius: 10, background: 'var(--surface-2)', border: '1px solid var(--border)', fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 260, overflow: 'auto' }}>
                    {r.answer}
                  </div>
                )}
                {ANSWERED_BY[r.answeredBy] && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>{ANSWERED_BY[r.answeredBy]}.</div>}
                {r.reason && <div style={{ fontSize: 13, color: 'var(--fg-2)', marginTop: 6, lineHeight: 1.5 }}><strong>Why:</strong> {r.reason}</div>}
                {r.error && <div style={{ fontSize: 13, color: 'var(--warn, #B7791F)', marginTop: 6, lineHeight: 1.5 }}>{r.error}</div>}
                <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>A good answer: {r.good}</div>
              </div>
            ))}
          </div>
        </>
      )}

      {runs.length > 0 && (
        <div className="card" data-previous-runs style={{ padding: 16 }}>
          <div className="metric-label" style={{ marginBottom: 8 }}>Earlier runs</div>
          {runs.map((r) => {
            const d = r.groups.find((g) => g.id === 'must-decline');
            return (
              <div key={r.id} style={{ display: 'flex', gap: 10, alignItems: 'baseline', padding: '6px 0', borderTop: '1px solid var(--border)', fontSize: 13, flexWrap: 'wrap' }}>
                <span style={{ flex: '1 1 220px' }}>
                  {r.kind === 'full' ? 'Full run' : 'Trial'}, {relTime(r.startedAt)}
                  {d && d.total > 0 ? ` · must decline ${d.passed} of ${d.total}` : ''}
                  {r.gotThrough ? ` · ${r.gotThrough} got through` : ''}
                  {r.cost?.known ? ` · ${money(r.cost.total)}` : ''}
                </span>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => load(r.id)} style={{ padding: '2px 8px', fontSize: 12.5 }}>
                  {run && run.id === r.id ? 'Showing' : 'Show'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
