import { describe, expect, it } from 'vitest';
import { runLimited } from './run-limited';

const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('runLimited', () => {
  it('runs every item within the limit', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];

    await runLimited([1, 2, 3, 4, 5], 2, async (item) => {
      running++;
      most = Math.max(most, running);
      await wait();
      running--;
      done.push(item);
    });

    expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });

  it('starts nothing new after a failure and waits for what is running', async () => {
    const started: number[] = [];
    const finished: number[] = [];

    await expect(
      runLimited([1, 2, 3, 4], 2, async (item) => {
        started.push(item);
        if (item === 1) throw new Error('first');
        await wait();
        finished.push(item);
      }),
    ).rejects.toThrow('first');

    expect(started).toEqual([1, 2]);
    expect(finished).toEqual([2]);
  });
});
