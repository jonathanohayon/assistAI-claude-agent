/**
 * An uncaught error ends the process with code 1, as Node does by itself, but
 * its line on stderr holds the error's facts and code locations only
 * (technical output keeps codes and counts only).
 */
import { errorFactsText } from './error-facts.js';

const INSTALLED = Symbol.for('tamara.uncaughtGuard');
const MAX_FRAMES = 12;

/** `file.ts:12:3` for each stack frame; a line that is not a frame is left out. */
export function stackLocations(error: unknown): string[] {
  const stack = (error as { stack?: unknown } | null)?.stack;
  if (typeof stack !== 'string') return [];
  const out: string[] = [];
  // From the end: the frames follow the message, which may itself hold several lines.
  for (const line of stack.split('\n').reverse()) {
    const m = /^\s+at .*?([A-Za-z0-9_.-]{1,64}\.[cm]?[jt]s:\d{1,6}:\d{1,6})\)?$/.exec(line);
    if (m) out.unshift(m[1]!);
    else if (!/^\s+at /.test(line)) break;
  }
  return out.slice(0, MAX_FRAMES);
}

export function uncaughtLine(error: unknown): string {
  let at: string[] = [];
  try {
    at = stackLocations(error);
  } catch {
    // no location
  }
  return `[uncaught] ${errorFactsText(error)}${at.length > 0 ? ` at ${at.join(' < ')}` : ''}`;
}

/** Once per process. */
export function installUncaughtGuard(proc: NodeJS.Process = process): void {
  const p = proc as NodeJS.Process & { [INSTALLED]?: true };
  if (p[INSTALLED]) return;
  p[INSTALLED] = true;
  const onUncaught = (error: unknown) => {
    // Alone, end the process as Node would. Otherwise step aside: the other
    // listener (the SDK's, in a job) decides, and must see itself alone.
    p.off('uncaughtException', onUncaught);
    p.stderr.write(`${uncaughtLine(error)}\n`);
    if (p.listenerCount('uncaughtException') === 0) p.exit(1);
  };
  p.on('uncaughtException', onUncaught);
}
