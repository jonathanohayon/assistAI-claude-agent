import { makeUnconfirmedWrites } from '../../src/unconfirmed-writes.js';

/** A call in which find_appointment already returned these ids (cancel and reschedule take no other). */
export const foundEvents = (...ids: string[]) => {
  const log = makeUnconfirmedWrites('Asia/Jerusalem');
  for (const id of ids.length ? ids : ['evt_mock', 'evt_mock1', 'evt_mock2']) log.noteFound(id, undefined);
  return log;
};
