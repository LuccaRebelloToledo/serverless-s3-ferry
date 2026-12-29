import { describe, expect, it } from 'vitest';
import { summarize } from './summarize';

describe('summarize', () => {
  it('lists up to five items and counts the others', () => {
    expect(summarize(['a', 'b'])).toBe('a, b');
    expect(summarize(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c, d, e');
    expect(summarize(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe(
      'a, b, c, d, e and 2 more',
    );
  });
});
