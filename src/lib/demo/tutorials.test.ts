import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { demos, type DemoVertical } from './public-demos';
import { mediaPath, tutorialPath, tutorials, workspaceTutorials } from './tutorials';

describe('public tutorial library', () => {
  it('offers several distinct tutorials for every workspace', () => {
    expect(new Set(tutorials.map((tour) => tour.vertical))).toEqual(new Set(Object.keys(demos)));
    expect(new Set(tutorials.map((tour) => tutorialPath(tour))).size).toBe(tutorials.length);
    for (const vertical of Object.keys(demos) as DemoVertical[]) {
      expect(workspaceTutorials(vertical).length).toBeGreaterThan(1);
    }
  });

  it.each(tutorials)('$vertical / $id has a complete guide and matching video', (tour) => {
    const path = 'public' + mediaPath(tour);
    expect(statSync(path + '/tutorial.mp4').size).toBeGreaterThan(0);
    const captions = readFileSync(path + '/tutorial.vtt', 'utf8');
    const stamp = (time: number) => new Date(time * 1000).toISOString().slice(11, 23);
    expect(tour.steps.length).toBeGreaterThan(1);
    expect(tour.steps[0].start).toBe(0);
    expect(tour.resultFocus[0]).toBeLessThan(1440);
    expect(tour.resultFocus[1]).toBeLessThan(900);
    tour.steps.forEach(({ box, start, heading, instruction }, i) => {
      expect(statSync(path + '/' + (i + 1) + '.webp').size).toBeGreaterThan(0);
      const end = tour.steps[i + 1]?.start ?? tour.duration;
      expect(end).toBeGreaterThan(start);
      expect(captions).toContain(`${stamp(start)} --> ${stamp(end)}\n${heading}\n${instruction}`);
      if (i === tour.steps.length - 1) {
        expect(box).toBeNull();
      } else {
        expect(box).toHaveLength(4);
        const [x, y, width, height] = box!;
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(width).toBeGreaterThan(0);
        expect(height).toBeGreaterThan(0);
        expect(x + width).toBeLessThanOrEqual(1440);
        expect(y + height).toBeLessThanOrEqual(900);
      }
    });
  });
});
