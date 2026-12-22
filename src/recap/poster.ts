// Draws the predicted Recap as a picture to save or share. Everything happens in
// the browser: only names and ranks are drawn, and nothing is uploaded.
import type { Recap } from './useRecap';

export const POSTER_WIDTH = 1080;
export const POSTER_HEIGHT = 1350;
const ROWS = 5;
const MARGIN = 80;
const FONT = '"Figtree Variable", system-ui, sans-serif';

export interface PosterModel {
  title: string;
  numberOne: string;
  artists: string[];
  songs: { name: string; by: string }[];
}

export function posterModel(recap: Recap, year: number): PosterModel {
  return {
    title: `My ${year} recap, predicted`,
    numberOne: recap.artists[0]?.item.name ?? 'Nobody yet',
    artists: recap.artists.slice(0, ROWS).map((p) => p.item.name),
    songs: recap.tracks.slice(0, ROWS).map((p) => ({ name: p.item.name, by: p.item.artists[0]?.name ?? '' })),
  };
}

/** Shortens text with an ellipsis until it fits, without splitting emoji or accented letters. */
export function fitText(text: string, maxWidth: number, measure: (text: string) => number): string {
  if (measure(text) <= maxWidth) return text;
  const letters = Array.from(text);
  while (letters.length > 0 && measure(`${letters.join('').trimEnd()}…`) > maxWidth) letters.pop();
  return `${letters.join('').trimEnd()}…`;
}

export function drawPoster(ctx: CanvasRenderingContext2D, model: PosterModel): void {
  const measure = (text: string) => ctx.measureText(text).width;
  const write = (text: string, x: number, y: number, font: string, color: string, width: number) => {
    ctx.font = `${font} ${FONT}`;
    ctx.fillStyle = color;
    ctx.fillText(fitText(text, width, measure), x, y);
  };
  const full = POSTER_WIDTH - 2 * MARGIN;

  ctx.fillStyle = '#17132b';
  ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  // Sound-wave bars, sized by a fixed pattern so the same Recap always gives the same picture.
  for (let i = 0; i < 36; i++) {
    const height = 40 + 150 * Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.37));
    ctx.fillStyle = i % 3 === 0 ? '#ff9f68' : '#6d5bd0';
    ctx.fillRect(MARGIN + i * (full / 36), 560 - height, full / 36 - 8, height);
  }

  write(model.title, MARGIN, 130, '700 40px', '#c9c2ee', full);
  write('My #1 artist', MARGIN, 220, '600 32px', '#ff9f68', full);
  let size = 120;
  do {
    ctx.font = `800 ${size}px ${FONT}`;
    size -= 6;
  } while (size > 60 && measure(model.numberOne) > full);
  write(model.numberOne, MARGIN, 335, `800 ${size + 6}px`, '#ffffff', full);

  const column = (full - 60) / 2;
  const right = MARGIN + column + 60;
  write('Top artists', MARGIN, 670, '700 38px', '#ff9f68', column);
  write('Top songs', right, 670, '700 38px', '#ff9f68', column);
  model.artists.forEach((name, i) => {
    write(String(i + 1), MARGIN, 750 + i * 104, '700 36px', '#8f84d8', 40);
    write(name, MARGIN + 52, 750 + i * 104, '600 36px', '#ffffff', column - 52);
  });
  model.songs.forEach((song, i) => {
    write(String(i + 1), right, 750 + i * 104, '700 36px', '#8f84d8', 40);
    write(song.name, right + 52, 750 + i * 104, '600 36px', '#ffffff', column - 52);
    write(song.by, right + 52, 788 + i * 104, '400 26px', '#c9c2ee', column - 52);
  });
  write('A guess made with Larpify, not an official recap', MARGIN, POSTER_HEIGHT - 60, '400 28px', '#c9c2ee', full);
}

/** Saves the picture, or opens the share sheet on phones that can share files. */
export async function savePoster(recap: Recap, year: number): Promise<void> {
  // The page font may not have loaded every weight yet; the picture still works with a fallback.
  await Promise.all(['400', '600', '700', '800'].map((w) => document.fonts.load(`${w} 40px "Figtree Variable"`))).catch(() => undefined);
  const canvas = document.createElement('canvas');
  canvas.width = POSTER_WIDTH;
  canvas.height = POSTER_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot draw the picture.');
  drawPoster(ctx, posterModel(recap, year));
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('This browser cannot save the picture.');

  const file = new File([blob], `larpify-recap-${year}.png`, { type: 'image/png' });
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      // Closing the share sheet is a choice, not a failure. Anything else falls back to a download.
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
