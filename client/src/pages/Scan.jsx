import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, ErrorBox, formatTime } from '../components/Ui.jsx';
import { InteractionList, InteractionDisclaimer } from '../components/Interactions.jsx';

// Kept in step with MIN_STOCK in server/src/lib/stock.js, which is authoritative.
const MIN_STOCK = 4;

// Phone photos are 3-12 MB, well past what the vision model accepts, and the
// upload is slow over mobile data. Resizing in the browser costs nothing and
// keeps enough resolution to read handwriting.
const MAX_EDGE = 1400;
const JPEG_QUALITY = 0.85;

async function shrinkForUpload(file) {
  // HEIC and anything else the canvas cannot decode goes through untouched so
  // the server can return a clear message about it.
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }

  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  // If re-encoding somehow made it bigger, keep the original.
  return blob && blob.size < file.size ? blob : file;
}

export default function Scan() {
  const { patientId, refresh } = usePatient();
  const navigate = useNavigate();
  const fileRef = useRef(null);

  const [status, setStatus] = useState(null);
  const enabled = status?.enabled ?? null;
  const [preview, setPreview] = useState(null);
  const [proposal, setProposal] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [interactions, setInteractions] = useState(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    api('/prescription/status')
      .then(setStatus)
      .catch(() => setStatus({ enabled: false, provider: null }));
  }, []);

  useEffect(() => () => preview && URL.revokeObjectURL(preview), [preview]);

  async function upload(file) {
    if (!file) return;
    setError(null);
    setProposal(null);
    setPreview((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(file); });
    setBusy(true);
    try {
      const prepared = await shrinkForUpload(file);
      const body = new FormData();
      body.append('image', prepared, 'prescription.jpg');
      const { proposal } = await api('/prescription/scan', { method: 'POST', raw: true, body, patientId });
      setProposal(proposal);
      setSelected(new Set(proposal.medicines.map((_, i) => i)));
      checkProposal(proposal.medicines);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  /*
   * Check what was read off the prescription against what the patient already
   * takes — the scanned sheet is only half the picture, and a new prescription
   * clashing with an existing medicine is exactly the case worth catching.
   *
   * Sent one at a time as candidates so the server sees each against the saved
   * list; the whole set goes in one call because the check is rate-limited.
   */
  async function checkProposal(medicines) {
    if (!medicines?.length) return;
    setChecking(true);
    try {
      setInteractions(await api('/medicines/interactions', {
        method: 'POST', patientId,
        body: { extra: medicines.map((m) => ({ name: m.name, dosage: m.dosage, form: m.form, schedules: m.schedules })) },
      }));
    } catch (err) {
      setInteractions({ error: err.message });
    } finally {
      setChecking(false);
    }
  }

  /** Let the patient correct the unit count the AI worked out, or supply one. */
  function setUnits(index, value) {
    setProposal((p) => ({
      ...p,
      medicines: p.medicines.map((m, i) => (
        i === index ? { ...m, stockCount: value === '' ? null : Number(value) } : m
      )),
    }));
  }

  async function confirm() {
    const medicines = proposal.medicines.filter((_, i) => selected.has(i));
    if (medicines.length === 0) {
      setError('Select at least one medicine to add.');
      return;
    }

    const missing = medicines.filter((m) => m.stockCount === null || m.stockCount === undefined);
    if (missing.length > 0) {
      setError(
        `Enter how many units you were given for ${missing.map((m) => m.name).join(', ')}. `
        + 'It is what lets MedRemind warn you to see your doctor before they run out.',
      );
      return;
    }

    const tooFew = medicines.filter((m) => Number(m.stockCount) < MIN_STOCK);
    if (tooFew.length > 0) {
      setError(
        `Enter at least ${MIN_STOCK} units for ${tooFew.map((m) => m.name).join(', ')}.`,
      );
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await api('/prescription/confirm', { method: 'POST', patientId, body: { medicines } });
      refresh();
      navigate('/medicines');
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  function toggle(index) {
    setSelected((s) => {
      const next = new Set(s);
      next.has(index) ? next.delete(index) : next.add(index);
      return next;
    });
  }

  if (enabled === false) {
    return (
      <>
        <header className="page-head"><h1>Scan prescription</h1></header>
        <Card>
          <h3>Not set up yet</h3>
          <p className="muted">
            Reading prescriptions needs an AI model that can see images. Get a free key at{' '}
            <code>console.groq.com/keys</code>, put it in <code>server/.env</code> as{' '}
            <code>GROQ_API_KEY</code>, and restart the server.
          </p>
          <p className="muted">Everything else in the app works without it — you can add medicines by hand.</p>
          <button type="button" className="primary" onClick={() => navigate('/medicines/new')}>
            Add a medicine manually
          </button>
        </Card>
      </>
    );
  }

  return (
    <>
      <header className="page-head">
        <h1>Scan prescription</h1>
      </header>

      <ErrorBox error={error} />

      {!proposal && (
        <Card>
          <p className="muted">
            Photograph the whole prescription in good light. The app reads it and suggests
            a schedule — you review and edit everything before it is saved.
          </p>

          {preview && <img className="scan-preview" src={preview} alt="Prescription you uploaded" />}

          <input
            ref={fileRef} type="file" accept="image/*" capture="environment" hidden
            onChange={(e) => upload(e.target.files?.[0])}
          />
          <button type="button" className="primary" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? 'Reading prescription…' : preview ? 'Choose a different photo' : 'Take or choose a photo'}
          </button>

          <p className="hint">
            Always check the result against the paper. This is a typing aid, not medical advice.
            {status?.provider === 'groq' && ' Handwriting is hard to read — check the doses carefully.'}
          </p>
        </Card>
      )}

      {proposal && (
        <>
          {proposal.warnings.length > 0 && (
            <div className="alert warn">
              <strong>Please double-check:</strong>
              <ul>{proposal.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </div>
          )}
          {proposal.notes && <div className="alert info">{proposal.notes}</div>}

          <p className="muted section-note">
            {proposal.medicines.length} medicine{proposal.medicines.length === 1 ? '' : 's'} found.
            Untick anything that is wrong, then add them.
          </p>

          {/*
            * Before the list, and before anything is saved. A clash between a
            * new prescription and something already being taken is the case
            * most worth catching, and the only useful moment to catch it is
            * while there is still a decision to make.
            */}
          {(checking || interactions) && (
            <section className="interactions-panel">
              <h2 className="section-title">Taking these together</h2>
              <InteractionList
                result={interactions} busy={checking}
                onRecheck={() => checkProposal(proposal.medicines)}
              />
              {interactions?.disclaimer && <InteractionDisclaimer text={interactions.disclaimer} />}
            </section>
          )}

          {proposal.medicines.map((m, i) => (
            <Card key={i} className={selected.has(i) ? 'proposal on' : 'proposal'}>
              <label className="checkbox proposal-head">
                <input type="checkbox" checked={selected.has(i)} onChange={() => toggle(i)} />
                <span>
                  <strong>{m.name}</strong>
                  {m.dosage && <> · {m.dosage}</>}
                  <span className={`pill confidence-${m.confidence}`}>{m.confidence} confidence</span>
                </span>
              </label>
              <p className="muted">
                {[m.form, m.instructions].filter(Boolean).join(' · ')}
                {m.endDate ? ` · until ${m.endDate}` : ' · ongoing'}
              </p>
              <ul className="schedule-chips">
                {m.schedules.map((s, j) => <li key={j}><strong>{formatTime(s.time)}</strong></li>)}
              </ul>

              {/*
                * Worked out from the course length where the prescription
                * stated one, and left empty where it did not — always shown
                * either way, because the number is a count of what is actually
                * in the packet and only the patient can confirm that.
                */}
              <label className="units-given">
                How many did you get?
                <input
                  type="number" min={MIN_STOCK} step="1"
                  value={m.stockCount ?? ''}
                  onChange={(e) => setUnits(i, e.target.value)}
                  placeholder="e.g. 30"
                />
              </label>
              <p className="hint">
                {m.stockCount && m.durationDays
                  ? `Worked out from ${m.durationDays} days at ${m.schedules.length} a day — correct it if the packet says otherwise.`
                  : 'Needed so you can be told to see your doctor before these run out.'}
              </p>
            </Card>
          ))}

          <div className="form-actions">
            <button type="button" className="ghost" onClick={() => { setProposal(null); setError(null); }}>
              Scan again
            </button>
            <button type="button" className="primary" disabled={busy} onClick={confirm}>
              {busy ? 'Adding…' : `Add ${selected.size} medicine${selected.size === 1 ? '' : 's'}`}
            </button>
          </div>
        </>
      )}
    </>
  );
}
