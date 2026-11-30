import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyImage, imageFilename } from './imageActions.ts';
afterEach(() => vi.unstubAllGlobals());
describe('image filenames', () => {
  it('uses MIME extensions and removes unsafe filename characters', () => {
    expect(imageFilename('../plot.jpeg', 'image/png')).toBe('-plot.png');
    expect(imageFilename('photo.png', 'image/jpeg')).toBe('photo.jpg');
    expect(imageFilename(undefined, 'image/webp', 123)).toBe('Bot-123.webp');
    expect(imageFilename('drawing', 'image/svg+xml')).toBe('drawing.svg');
  });
});
describe('image clipboard fallback', () => {
  it('copies the URL when image clipboard is unavailable', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await copyImage('https://example.com/image.png')).toBe('url');
    expect(writeText).toHaveBeenCalledWith('https://example.com/image.png');
  });
  it('reports rejection when both clipboard methods fail', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    await expect(copyImage('blob:example')).rejects.toThrow('denied');
  });
  it('writes PNG image data and falls back after write rejection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(['png'], { type: 'image/png' }) }));
    vi.stubGlobal('ClipboardItem', class { data: unknown; constructor(data: unknown) { this.data = data; } });
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { write, writeText } });
    expect(await copyImage('data:image/png;base64,AA==')).toBe('image');
    expect(writeText).not.toHaveBeenCalled();
    write.mockRejectedValue(new Error('denied'));
    expect(await copyImage('data:image/png;base64,AA==')).toBe('url');
  });
});
