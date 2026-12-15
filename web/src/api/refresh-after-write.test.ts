import { QueryClient, QueryObserver, type QueryObserverResult } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { refreshAfterWrite } from './refresh-after-write';

/** One observed query whose first read stays in flight until `answerFirstRead`. */
function firstReadInFlight() {
  const queryClient = new QueryClient();
  let answerFirstRead: (value: string) => void = () => undefined;
  let reads = 0;
  const observer = new QueryObserver(queryClient, {
    queryKey: ['things', 'list'],
    queryFn: () => {
      reads += 1;
      return reads === 1
        ? new Promise<string>((resolve) => (answerFirstRead = resolve))
        : Promise.resolve('after write');
    },
  });
  const seen: QueryObserverResult<string>[] = [];
  const unsubscribe = observer.subscribe((result) => seen.push(result));
  return {
    queryClient,
    observer,
    seen,
    unsubscribe,
    reads: () => reads,
    answerFirstRead: (value: string) => answerFirstRead(value),
  };
}

describe('refreshAfterWrite', () => {
  it('reads again after a write that lands during the first read, so the new data wins', async () => {
    const query = firstReadInFlight();
    expect(query.reads()).toBe(1);

    const refreshed = refreshAfterWrite(query.queryClient, ['things']);
    query.answerFirstRead('before write');
    await refreshed;

    expect(query.reads()).toBe(2);
    expect(query.observer.getCurrentResult().data).toBe('after write');
    query.unsubscribe();
  });

  it('never shows the cancelled first read as an error', async () => {
    const query = firstReadInFlight();

    const refreshed = refreshAfterWrite(query.queryClient, ['things']);
    query.answerFirstRead('before write');
    await refreshed;

    expect(query.seen.map((result) => result.status)).not.toContain('error');
    expect(query.observer.getCurrentResult()).toMatchObject({
      status: 'success',
      data: 'after write',
    });
    query.unsubscribe();
  });
});
