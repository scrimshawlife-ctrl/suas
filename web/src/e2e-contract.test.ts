import type { Response } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { checkResponse } from '../e2e/contract';

/** A response from the real backend whose `serverAddr()` read fails with `error` (issue #422). */
function responseWhoseServerAddrFails(error: Error): Response {
  return {
    url: () => 'http://127.0.0.1:5193/api/v0/veterans/me',
    serverAddr: () => Promise.reject(error),
  } as unknown as Response;
}

describe('e2e contract check', () => {
  it('skips a response whose page closed before it could be checked', async () => {
    const closed = new Error(
      'response.serverAddr: Target page, context or browser has been closed',
    );
    await expect(checkResponse(responseWhoseServerAddrFails(closed))).resolves.toBeUndefined();
  });

  it('still reports any other failure to read the response', async () => {
    const other = new Error('response.serverAddr: protocol error');
    await expect(checkResponse(responseWhoseServerAddrFails(other))).rejects.toThrow(
      'protocol error',
    );
  });
});
