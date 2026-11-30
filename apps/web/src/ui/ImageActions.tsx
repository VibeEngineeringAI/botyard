import { MediaViewer } from './MediaViewer.tsx';
import { useState } from 'react';
import { useToast } from './feedback.tsx';
import { copyImage, downloadImage } from './imageActions.ts';

export function ImageActions({ src, name }: { src: string; name?: string }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  async function run(copy: boolean) {
    setBusy(true);
    try {
      if (copy) toast.success(await copyImage(src) === 'image' ? 'Image copied.' : 'Image URL copied.');
      else { await downloadImage(src, name); toast.success('Image download started.'); }
    } catch {
      if (!copy && /^https?:/.test(src)) {
        const tab = window.open(src, '_blank');
        if (tab) { tab.opener = null; toast.show('Opened image in a new tab. Use Save image as.'); }
        else toast.error('Could not download the image. Allow popups and try again.');
      } else toast.error(copy ? 'Could not copy the image or its URL.' : 'Could not download the image.');
    } finally { setBusy(false); }
  }
  return <span className="flex flex-wrap gap-1 group-hover/image:opacity-100 group-focus-within/image:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0">
    {['Copy image', 'Download'].map((label, index) => <button key={label} type="button" aria-label={label} title={label} disabled={busy} onClick={(event) => { event.preventDefault(); event.stopPropagation(); void run(index === 0); }} className="touch-target rounded-control border border-line bg-surface px-2 py-1 text-[13px] text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">{label}</button>)}
    <button type="button" aria-label="Open full-size image" title="Open full-size image" onClick={() => setOpen(true)} className="touch-target rounded-control border border-line bg-surface px-2 py-1 text-[13px] text-ink">Open image</button>
    {open && <MediaViewer title={name || 'Image'} onClose={() => setOpen(false)}><img src={src} alt={name || 'Image'} referrerPolicy="no-referrer" className="size-full object-contain" /></MediaViewer>}
  </span>;
}
