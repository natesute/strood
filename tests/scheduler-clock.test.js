import { describe, expect, it, vi } from 'vitest';
import { SCHEDULER_TICK_DIVISOR, createSchedulerTimer } from '../src/scheduler-clock.js';

describe('scheduler timer', () => {
  it('ticks faster than Strudel requests and clears the same timer', () => {
    const target = { setInterval: vi.fn(() => 7), clearInterval: vi.fn() };
    const timer = createSchedulerTimer(target);
    const callback = () => {};
    expect(timer.setInterval(callback, 100)).toBe(7);
    expect(target.setInterval).toHaveBeenCalledWith(callback, 100 / SCHEDULER_TICK_DIVISOR);
    timer.clearInterval(7);
    expect(target.clearInterval).toHaveBeenCalledWith(7);
  });
});
