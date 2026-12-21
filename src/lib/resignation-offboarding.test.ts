import { describe, expect, it } from 'vitest';
import { resignationDueAt } from './resignation-offboarding';

describe('confirmed resignation dates', () => {
  it.each([
    ['Asia/Karachi', '2027-03-15', '2027-03-14T19:00:00Z'],
    ['America/New_York', '2027-03-14', '2027-03-14T05:00:00Z'],
    ['America/New_York', '2027-03-15', '2027-03-15T04:00:00Z'],
    ['UTC', '2027-03-15', '2027-03-15T00:00:00Z'],
  ])('uses the workspace day boundary in %s for %s', (zone, day, expected) => {
    expect(resignationDueAt(new Date(day), zone)).toEqual(new Date(expected));
  });
  it('does not move an explicit time earlier', () => {
    const time = new Date('2027-03-15T16:30:00Z');
    expect(resignationDueAt(time, 'Asia/Karachi')).toEqual(time);
  });
});
