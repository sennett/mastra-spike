import { beforeEach, vi } from 'vitest';

// The executor logs every job event to the console; keep test output readable.
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
