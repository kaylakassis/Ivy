// Logos are stored as PNG, JPG or WebP, never as SVG.
//
// An SVG is a small program as much as a picture: it can carry script. As a
// logo inside a page it is harmless (browsers run nothing in an image), but
// the stored file also has its own public address, and opened there the
// script runs. So an SVG the owner picks is drawn once, here in their
// browser, and the drawing is what gets uploaded. Drawing it runs none of
// its script and loads nothing it points to. The server no longer accepts
// SVG for logos at all (api/account/branding-logo-token.js).
export const LOGO_SVG_ERROR = 'That SVG could not be read. Please upload your logo as a PNG or JPG instead.';
const LONG_SIDE = 1024;   // sharp at any size a logo is shown, small as a file
const FALLBACK_SIDE = 512; // an SVG that states no size of its own

export function isSvgFile(file) {
  return !!file && (String(file.type || '').toLowerCase() === 'image/svg+xml' || /\.svgz?$/i.test(String(file.name || '')));
}

// The size to draw at: the picture's own proportions, longest side 1024.
export function drawSize(naturalWidth, naturalHeight) {
  const w = Number(naturalWidth) > 0 ? Number(naturalWidth) : FALLBACK_SIDE;
  const h = Number(naturalHeight) > 0 ? Number(naturalHeight) : FALLBACK_SIDE;
  const scale = LONG_SIDE / Math.max(w, h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

export function pngName(name) {
  const base = String(name || 'logo').replace(/\.svgz?$/i, '') || 'logo';
  return `${base}.png`;
}

const browser = {
  load: (file) => new Promise((resolve, reject) => {
    // Some systems hand over an .svg with no type, and a browser will not
    // draw a file it has not been told is an SVG.
    const url = URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not an image')); };
    img.src = url;
  }),
  draw: (img, { width, height }) => new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(img, 0, 0, width, height);
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no image data'))), 'image/png');
  }),
  file: (blob, name) => new File([blob], name, { type: 'image/png' }),
};

// The file to upload for a logo the owner picked: the file itself, or for
// an SVG a PNG drawing of it. Throws LOGO_SVG_ERROR when an SVG cannot be
// drawn (broken file, or a browser that will not export it).
export async function prepareLogoFile(file, deps = browser) {
  if (!isSvgFile(file)) return file;
  try {
    const img = await deps.load(file);
    const blob = await deps.draw(img, drawSize(img.naturalWidth, img.naturalHeight));
    if (!blob || !blob.size) throw new Error('empty');
    return deps.file(blob, pngName(file.name));
  } catch {
    throw new Error(LOGO_SVG_ERROR);
  }
}
