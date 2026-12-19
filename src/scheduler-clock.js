// Strudel's scheduler asks for a 100 ms timer and queries 200 ms ahead on each
// tick. A tick that runs more than about 100 ms late finds its slice already
// in the past and drops those notes. Ticking four times as often costs almost
// nothing (an up-to-date tick does no work) and lets the scheduler ride out
// main-thread stalls of about 175 ms.
export const SCHEDULER_TICK_DIVISOR = 4;

export function createSchedulerTimer(target = globalThis) {
  return {
    setInterval: (callback, milliseconds) =>
      target.setInterval(callback, milliseconds / SCHEDULER_TICK_DIVISOR),
    clearInterval: (id) => target.clearInterval(id),
  };
}
