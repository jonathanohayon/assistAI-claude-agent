/**
 * Since feat/day-said-required, a date tool call must state what the caller
 * said (`day_said`, `next_said`); a call without them is refused locally.
 * Suites that test something else (places, refusals, read-back) with a plain
 * date keep their calls by sending them as the model now must for a date the
 * caller said explicitly: `day_said: "explicit_date"` (with `date` /
 * `new_date` / `after`), or `day_said: "none"` for list_available_dates
 * without a date. Applied only to tools whose schema has `day_said`
 * (takesDaySaid); args that already carry `day_said` are left as they are.
 * The day_said behaviour itself is tested in tests/day-said.test.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const takesDaySaid = (tool: any): boolean => !!tool?.parameters?.shape?.day_said;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const withExplicitDay = (tool: any, args: unknown): unknown => {
  if (!takesDaySaid(tool) || !args || typeof args !== 'object' || 'day_said' in args) return args;
  const a = args as Record<string, unknown>;
  const dated = ['date', 'new_date', 'after'].some((k) => typeof a[k] === 'string' && (a[k] as string).trim() !== '');
  const isList = !!tool.parameters.shape.after;
  return { day_said: dated || !isList ? 'explicit_date' : 'none', next_said: false, ...a };
};
