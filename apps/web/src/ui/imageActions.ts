export function imageFilename(name: string | undefined, mime: string, timestamp = Date.now()): string {
  const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/x-icon': 'ico' };
  const extension = extensions[mime.split(';')[0]!.toLowerCase()] ?? 'bin';
  const base = (name || `Bot-${timestamp}`).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 160) || `Bot-${timestamp}`;
  return `${base}.${extension}`;
}

export async function fetchImage(src: string): Promise<Blob> {
  const response = await fetch(src, { referrerPolicy: 'no-referrer' });
  if (!response.ok) throw new Error('Image could not be fetched.');
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error('The response is not an image.');
  return blob;
}

async function png(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image conversion unavailable.');
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Image conversion failed.')), 'image/png'));
  } finally { URL.revokeObjectURL(url); }
}

export async function copyImage(src: string): Promise<'image' | 'url'> {
  try {
    // Promise data keeps clipboard.write within the initiating user gesture (Safari).
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('Image clipboard unavailable.');
    const data = fetchImage(src).then(png);
    void data.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': data })]);
    return 'image';
  } catch {
    await navigator.clipboard.writeText(src);
    return 'url';
  }
}

export async function downloadImage(src: string, name?: string): Promise<void> {
  const blob = await fetchImage(src);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = imageFilename(name, blob.type);
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
