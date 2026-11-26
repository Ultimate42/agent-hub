// Réduit une photo avant l'envoi (JPEG redimensionné) : plus rapide au téléphone, plus léger sur le disque du serveur.
// Une seule fonction pour la messagerie (app.js, 2048 px) et la photo d'un exercice (ex-photo.js, 1600 px).
// Une image illisible, ou que la réduction n'allège pas, repart telle quelle.

/**
 * @param {File} file
 * @param {{ maxSide?: number, quality?: number, always?: boolean }} [opts] always : toute image (pas seulement JPEG, WebP ou gros PNG) et sans seuil de poids
 * @returns {Promise<File>} le fichier réduit (JPEG), ou `file` s'il n'y avait rien à gagner
 */
export async function shrinkImage(file, { maxSide = 2048, quality = 0.85, always = false } = {}) {
  const shrinkable = ['image/jpeg', 'image/webp'].includes(file.type) || (file.type === 'image/png' && file.size > 1.5e6);
  if (!window.createImageBitmap) return file;
  if (!always && (!shrinkable || file.size < 300 * 1024)) return file;
  if (always && !/^image\//.test(file.type || '')) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // le JPEG n'a pas de transparence : un PNG ou un WebP transparent ne devient pas noir
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
    if (!blob || (blob.size >= file.size && (!always || scale === 1))) return file;
    return new File([blob], (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  }
}
