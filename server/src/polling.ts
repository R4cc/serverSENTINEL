type Poll = { run: (tick: number) => void; intervalMs: number; due: number };

const polls = new Set<Poll>();
const earlyTimerMs = 1;
let timer: NodeJS.Timeout | undefined;

function nextDue(intervalMs: number, now: number) {
  return (Math.floor(now / intervalMs) + 1) * intervalMs;
}

function schedule() {
  clearTimeout(timer);
  timer = undefined;
  if (!polls.size) return;
  const due = Math.min(...Array.from(polls, (poll) => poll.due));
  timer = setTimeout(runDue, Math.max(1, Math.ceil(due - performance.now())));
  timer.unref?.();
}

function runDue() {
  const now = performance.now() + earlyTimerMs;
  const ready = Array.from(polls).filter((poll) => poll.due <= now);
  const ticks = ready.map((poll) => Math.floor(now / poll.intervalMs));
  for (const poll of ready) poll.due = nextDue(poll.intervalMs, now);
  schedule();
  ready.forEach((poll, index) => {
    if (polls.has(poll)) poll.run(ticks[index]);
  });
}

/**
 * Separate intervals drift apart within hours. These run in one turn on multiples of their interval,
 * so what several pollers ask Docker about a server is asked once. Returns a function that stops the poll.
 */
export function startPolling(run: (tick: number) => void, intervalMs: number) {
  const poll: Poll = { run, intervalMs, due: nextDue(intervalMs, performance.now()) };
  polls.add(poll);
  schedule();
  return () => {
    if (polls.delete(poll)) schedule();
  };
}
