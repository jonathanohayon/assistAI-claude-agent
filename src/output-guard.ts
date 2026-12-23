/**
 * Technical output keeps codes and counts only.
 *
 * Import this module FIRST in agent.ts. It installs the stdout filter and the
 * uncaught-error line, and adds itself (`--import`) to `process.execArgv`,
 * which the SDK's job processes inherit: every process of the worker starts
 * with it, whatever command started the worker (`npm start`, `npm run dev`).
 * It must not import anything that loads a logger.
 */
import { installPiiStdoutFilter } from './pii-stdout-filter.js';
import { installUncaughtGuard } from './uncaught-guard.js';

/** Adds `--import <url>` to the arguments child processes inherit (once). */
export function preloadInChildProcesses(url: string, execArgv: string[] = process.execArgv): void {
  if (!execArgv.includes(url)) execArgv.push('--import', url);
}

installPiiStdoutFilter();
installUncaughtGuard();
preloadInChildProcesses(import.meta.url);
