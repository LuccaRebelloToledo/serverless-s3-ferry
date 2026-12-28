import pLimit from 'p-limit';

/**
 * Runs a task for every item, a few at a time. After a failure it starts no new
 * task and waits for the running ones, so nothing keeps changing the bucket
 * after the error is reported.
 */
export async function runLimited<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  const limit = pLimit(concurrency);

  await Promise.all(
    items.map((item) =>
      limit(async () => {
        if (errors.length > 0) return;
        try {
          await task(item);
        } catch (err: unknown) {
          errors.push(err);
        }
      }),
    ),
  );

  if (errors.length > 0) throw errors[0];
}
