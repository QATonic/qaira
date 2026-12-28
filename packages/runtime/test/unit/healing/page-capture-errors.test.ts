import { describe, expect, it } from 'vitest';
import { capturePageSnapshot } from '../../../src/healing/page-capture.js';

// OpenAI live run (Q8): a failed grounding capture printed the whole 40-line
// stack, and a timeout read "capture subprocess exited 124".
describe('capturePageSnapshot — readable failures', () => {
  it('reports a timeout as a timeout', async () => {
    await expect(
      capturePageSnapshot({
        url: 'http://127.0.0.1:9/',
        cwd: process.cwd(),
        timeoutMs: 1_500,
        command: ['node', '-e', 'setTimeout(() => {}, 20000)'],
      }),
    ).rejects.toMatchObject({
      code: 'qaira.page_capture.subprocess_error',
      message: expect.stringMatching(/timed out after 1\.5 s/),
    });
  });

  it('keeps the error line and drops the stack frames', async () => {
    const err = await capturePageSnapshot({
      url: 'http://127.0.0.1:9/',
      cwd: process.cwd(),
      command: [
        'node',
        '-e',
        "throw new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/')",
      ],
    }).catch((e: Error) => e);
    expect((err as Error).message).toContain('net::ERR_CONNECTION_REFUSED');
    expect((err as Error).message).not.toMatch(/\n\s+at /);
  });
});
