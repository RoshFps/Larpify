import { describe, expect, it } from 'vitest';
import { fitText, posterModel } from './poster';
import type { Recap } from './useRecap';

const perLetter = (text: string) => Array.from(text).length * 10;

function recap(count: number): Recap {
  const list = Array.from({ length: count }, (_, i) => i);
  return {
    artists: list.map((i) => ({ rank: i + 1, score: 1, parts: [], item: { id: `a${i}`, name: `Artist ${i}` } })),
    tracks: list.map((i) => ({ rank: i + 1, score: 1, parts: [], item: { id: `t${i}`, name: `Song ${i}`, artists: i ? [{ name: `By ${i}` }] : [] } })),
  } as unknown as Recap;
}

describe('posterModel', () => {
  it('keeps the top five and nothing but names', () => {
    const model = posterModel(recap(12), 2026);
    expect(model.title).toBe('My 2026 recap, predicted');
    expect(model.numberOne).toBe('Artist 0');
    expect(model.artists).toHaveLength(5);
    expect(model.songs[1]).toEqual({ name: 'Song 1', by: 'By 1' });
  });

  it('copes with short lists and songs without an artist', () => {
    expect(posterModel(recap(0), 2026)).toMatchObject({ numberOne: 'Nobody yet', artists: [], songs: [] });
    expect(posterModel(recap(1), 2026).songs).toEqual([{ name: 'Song 0', by: '' }]);
  });
});

describe('fitText', () => {
  it('leaves text that fits alone', () => {
    expect(fitText('short', 50, perLetter)).toBe('short');
  });

  it('shortens to the width, ellipsis included', () => {
    expect(fitText('a long title', 60, perLetter)).toBe('a lon…');
    expect(fitText('a long title', 70, perLetter)).toBe('a long…');
  });

  it('never cuts an emoji in half', () => {
    expect(fitText('🎧🎧🎧🎧', 30, perLetter)).toBe('🎧🎧…');
  });

  it('ends even when nothing fits', () => {
    expect(fitText('abc', 0, perLetter)).toBe('…');
  });
});
