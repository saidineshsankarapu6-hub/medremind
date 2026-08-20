import { Router } from 'express';
import * as store from '../lib/store.js';

const router = Router();

/*
 * A tablet photograph, fetched by an unguessable token rather than behind the
 * usual sign-in.
 *
 * This is deliberate and narrow. A push notification shows this image, and the
 * browser fetches a notification's image itself, with none of our headers and
 * no chance to authenticate — so a token in the URL is the only way the picture
 * can appear on a locked phone screen, which is the moment it is most needed.
 *
 * The token is 24 random bytes, tied to one photo, and revoked the moment the
 * photo is replaced or removed. It reveals a picture of a tablet and nothing
 * else: no name, no dose, no patient, nothing that says who takes it.
 */
router.get('/:token', async (req, res) => {
  const token = String(req.params.token ?? '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return res.status(404).end();

  const photo = await store.getPhotoByToken(token).catch(() => null);
  if (!photo) return res.status(404).end();

  const buffer = Buffer.from(photo.data, 'base64');
  res.set('Content-Type', photo.contentType || 'image/jpeg');
  res.set('Content-Length', String(buffer.length));
  /*
   * Cached hard: the token changes whenever the photo does, so a stale copy is
   * impossible and a notification arriving every five minutes should not
   * re-download the same picture each time.
   */
  res.set('Cache-Control', 'private, max-age=604800, immutable');
  res.send(buffer);
});

export default router;
