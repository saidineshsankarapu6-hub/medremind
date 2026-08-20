import { useState } from 'react';
import { api } from '../api.js';
import { PillImage } from './Pill.jsx';

/*
 * Attaching a photograph of the tablet.
 *
 * Two things make this awkward, and both are handled here rather than left to
 * the person filling in the form:
 *
 *   A photo can only be attached to a medicine that exists, because the server
 *   keys it by medicine id. On a new medicine there is nothing to attach to
 *   yet, so the field explains that instead of failing when they try.
 *
 *   A phone camera photograph is several megabytes of detail that will be
 *   displayed at the size of a postage stamp and sent inside a notification.
 *   It is shrunk in the browser before it is uploaded, which makes the
 *   difference between a slow upload on mobile data and an instant one.
 */

const MAX_EDGE = 600;
const JPEG_QUALITY = 0.82;

async function shrink(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    // A format the canvas cannot decode — HEIC, usually. Send it as it is and
    // let the server decide, rather than refusing a photo we might handle.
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

  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', JPEG_QUALITY));
  return blob && blob.size < file.size ? blob : file;
}

export function PhotoField({ medicineId, patientId, photoToken, appearance, name, onChange }) {
  const [busy, setBusy] = useState(null);
  // A photo chosen before the medicine exists, waiting for it to be created.
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);

  async function upload(file) {
    if (!file) return;
    setBusy('photo');
    setError(null);
    try {
      const body = new FormData();
      body.append('photo', await shrink(file), 'medicine.jpg');
      const res = await api(`/medicines/${medicineId}/photo`, {
        method: 'POST', raw: true, body, patientId,
      });
      onChange({ photoToken: res.photoToken });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy('photo');
    try {
      await api(`/medicines/${medicineId}/photo`, { method: 'DELETE', patientId });
      onChange({ photoToken: null });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  /*
   * Ask the AI what this medicine usually looks like. A description, drawn as
   * a diagram — see components/Pill.jsx for why a generated photograph would
   * be the more dangerous of the two.
   */
  async function describe() {
    setBusy('describe');
    setError(null);
    try {
      const res = await api(`/medicines/${medicineId}/appearance`, { method: 'POST', patientId });
      onChange({ appearance: res.medicine.appearance });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  /*
   * On a medicine that does not exist yet.
   *
   * The photo cannot be uploaded before there is something to attach it to,
   * but telling somebody to save and come back is how a feature goes unused:
   * they are on this screen now, with the strip in their hand, and they will
   * not return. So the file is held here and the form uploads it the moment
   * the medicine is created.
   */
  if (!medicineId) {
    return (
      <div className="photo-field">
        <div className="photo-current">
          {pending ? (
            <div className="pill-image is-photo" style={{ width: 84, height: 84 }}>
              <img src={pending.url} alt="The photo you chose" />
            </div>
          ) : (
            <PillImage medicine={{ name }} size={84} />
          )}

          <div className="photo-actions">
            <label className="ghost button small photo-pick">
              {pending ? 'Choose another' : 'Take a photo'}
              <input
                type="file" accept="image/*" capture="environment" hidden
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const prepared = await shrink(file);
                  // Revoke the previous preview so a run of retakes does not
                  // leak object URLs.
                  if (pending?.url) URL.revokeObjectURL(pending.url);
                  const next = { file: prepared, url: URL.createObjectURL(prepared) };
                  setPending(next);
                  onChange({ photoFile: prepared });
                }}
              />
            </label>

            {pending && (
              <button
                type="button" className="ghost small danger"
                onClick={() => {
                  URL.revokeObjectURL(pending.url);
                  setPending(null);
                  onChange({ photoFile: null });
                }}
              >
                Remove
              </button>
            )}
          </div>
        </div>

        {pending && <p className="hint">This will be saved with the medicine.</p>}
      </div>
    );
  }

  const shown = { photoToken, appearance, name };

  return (
    <div className="photo-field">
      {error && <div className="alert warn">{error.message}</div>}

      <div className="photo-current">
        <PillImage medicine={shown} size={84} />
        <div className="photo-actions">
          <label className="ghost button small photo-pick">
            {photoToken ? 'Change photo' : 'Take a photo'}
            {/*
              * `capture` opens the camera straight away on a phone, which is
              * where this will be used: the strip is in your hand and the
              * gallery is a detour.
              */}
            <input
              type="file" accept="image/*" capture="environment" hidden
              disabled={busy === 'photo'}
              onChange={(e) => upload(e.target.files?.[0])}
            />
          </label>

          {photoToken && (
            <button type="button" className="ghost small danger" disabled={busy === 'photo'} onClick={remove}>
              Remove
            </button>
          )}

          {!photoToken && (
            <button type="button" className="ghost small" disabled={busy === 'describe'} onClick={describe}>
              {busy === 'describe' ? 'Working it out…' : appearance ? 'Ask again' : 'Let the app draw it'}
            </button>
          )}
        </div>
      </div>

      {photoToken ? (
        <p className="hint">
          Your own photo. This is the one that will be shown with the reminder.
        </p>
      ) : appearance ? (
        <>
          <p className="pill-simple">{appearance.simple}</p>
          <p className="hint">{appearance.caveat}</p>
        </>
      ) : (
        <p className="hint">
          A photo of your own strip is best — it is the only picture that is
          certainly of your medicine.
        </p>
      )}
    </div>
  );
}
