/**
 * The bare connections of a slow start: a second one is opened beside an
 * engine that is not connected yet, and the engine that is not serving keeps
 * its own until the serving one is heard. After a cut, a second one to the same
 * engine is opened in the same way, once per cut. One object per call.
 * Unit-tested in tests/start-standby.test.ts.
 *
 * A bare connection carries nothing: no session, no instructions, no greeting.
 * It is paused while it waits, so that what the engine says by itself on
 * opening (session.created) reaches the session that takes it over.
 *
 * Who serves is decided in one synchronous step, when a connection opens:
 *   - the serving session's own opens first: it serves, the other one waits;
 *   - the other one opens first: `onOpen` moves the call (src/provider-fallback.ts),
 *     or, on the same engine, the waiting session takes it over.
 * A connection of a session that was left is never handed to that session, and
 * the one it had is closed at once: nothing it sends later is heard or run.
 *
 * Closed (`end`, `stop`, `closed`): at the first sound, at the limit, when the
 * call ends. An attempt still in progress cannot be cut from outside the
 * plugin: it is closed the moment it opens, or ends at its own time limit.
 *
 * The plugin's hook is `createWsConn`, called from the session's constructor
 * (@livekit/agents/dist/llm/openai_realtime/realtime_model.js:352 and :1009):
 * an instance can't be patched in time, a subclass can. OpenAI and Grok only.
 */
import { APIConnectionError } from '@livekit/agents';
import type * as openai from '@livekit/agents-plugin-openai';

import { ENGINE_START_MS, FIRST_RETRY_MS, MAX_RETRY, RETRY_INTERVAL_MS, canReconnect, type EngineConnOptions } from './start-deadline.js';

/** What is used of a `ws` WebSocket. */
export interface BareSocket {
  readyState: number;
  pause(): void;
  resume(): void;
  terminate(): void;
  onmessage?: unknown;
}
type Dial = () => Promise<BareSocket>;
/** What a session gives with each attempt, for the ones after a cut. */
interface Again {
  /** src/start-deadline.ts EngineConnOptions. */
  cutAt: () => number | null;
  /** Another connection of the same session. */
  real: Dial;
}

interface Line {
  engine: string;
  startedAt: number;
  socket: BareSocket | null;
  failure: unknown;
  dropped: boolean;
  /** Called synchronously when it opens / fails, by whoever waits for it now. */
  onOpen: (socket: BareSocket) => void;
  onFail: (error: unknown) => void;
}
interface Serving {
  session: object;
  engine: string;
  /** The attempt in progress; null between two attempts and once handed over. */
  line: Line | null;
  /** The connection handed over last; null while it waits for one. */
  socket: BareSocket | null;
  /** When a connection was first handed to this session (0: never). */
  openedAt: number;
  resolve: (socket: BareSocket) => void;
  reject: (error: unknown) => void;
}

const nothing = () => {};
const OPEN = 1;

export type Standby = ReturnType<typeof createStandby>;

export function createStandby(log: (line: string) => void = (l) => console.log(l)) {
  let over = false;
  let used = false;
  let heard = false;
  /** The call has left its first engine: the next session dials by itself. */
  let moved = false;
  let serving: Serving | null = null;
  /** The cut that already has its second connection. */
  let lastCut = 0;
  /** The connections no session holds, one per engine. */
  const kept = new Map<string, Line>();
  /** Sessions the call left, with what ends their wait. */
  const left = new Map<object, (error: unknown) => void>();

  const say = (line: string) => {
    try {
      log(line);
    } catch {
      // a log never breaks a call
    }
  };

  const open = (engine: string, real: Dial): Line => {
    const line: Line = { engine, startedAt: Date.now(), socket: null, failure: undefined, dropped: false, onOpen: nothing, onFail: nothing };
    const report = (connected: boolean) => {
      if (kept.get(engine) === line) say(`[engine_connect] engine=${engine} standby=yes ms=${Date.now() - line.startedAt} connected=${connected ? 'yes' : 'no'}`);
    };
    real().then(
      (socket) => {
        if (line.dropped) return socket.terminate();
        line.socket = socket;
        report(true);
        line.onOpen(socket);
      },
      (error: unknown) => {
        line.failure = error ?? new Error('failed');
        if (line.dropped) return;
        report(false);
        line.onFail(error);
      },
    );
    return line;
  };

  const drop = (line: Line | null | undefined) => {
    if (!line) return;
    line.dropped = true;
    if (kept.get(line.engine) === line) kept.delete(line.engine);
    line.socket?.terminate();
  };
  const keep = (line: Line, onOpen: (socket: BareSocket) => void = nothing) => {
    kept.set(line.engine, line);
    line.onFail = nothing;
    line.onOpen = (socket) => {
      socket.pause();
      onOpen(socket);
    };
  };
  const end = () => {
    for (const line of [...kept.values()]) drop(line);
  };

  /** The session gets this connection: from here on the plugin owns it. */
  const hand = (s: Serving, line: Line, socket: BareSocket) => {
    if (kept.get(line.engine) === line) kept.delete(line.engine);
    if (s.line !== line) drop(s.line);
    s.line = null;
    s.socket = socket;
    s.openedAt ||= Date.now();
    drop(kept.get(s.engine)); // a second connection to the same engine is of no more use
    s.resolve(socket);
    // After the plugin has set its listener (a few promise steps from here).
    setImmediate(() => socket.resume());
  };

  const leave = (mayComeBack: boolean) => {
    moved = true;
    const s = serving;
    if (!s) return;
    serving = null;
    left.set(s.session, s.reject);
    if (s.line && mayComeBack) keep(s.line);
    else drop(s.line);
  };

  /** After a cut: a second connection beside the attempts of this session. The first to open serves. */
  const besideCut = (session: object, engine: string, cutAt: number, real: Dial) => {
    lastCut = cutAt;
    setTimeout(() => {
      try {
        if (over || lastCut !== cutAt || serving?.session !== session || serving.socket) return;
        const line = open(engine, real);
        keep(line, (socket) => {
          const s = serving;
          if (s?.session !== session || s.socket) drop(line);
          else if (s.line) hand(s, line, socket);
          // else: between two attempts, the next one takes it
        });
      } catch {
        // the session's own attempts go on
      }
    }, cutAt + ENGINE_START_MS - Date.now());
  };

  return {
    /** The plugin's createWsConn, for the session that serves the call. */
    dial(session: object, engine: string, real: Dial, again?: Again): Promise<BareSocket> {
      if (over) return Promise.reject(new APIConnectionError({ message: 'the call is over', options: { retryable: false } }));
      return new Promise<BareSocket>((resolve, reject) => {
        // Left, not closed yet: no new attempt, the wait ends with its close().
        if (left.has(session)) return void left.set(session, reject);
        if (serving && serving.session !== session) leave(false);
        const before = serving?.session === session ? serving : null;
        const s: Serving = { session, engine, line: null, socket: null, openedAt: before?.openedAt ?? 0, resolve, reject };
        const waiting = kept.get(engine);
        if (waiting?.socket?.readyState === OPEN) {
          serving = s;
          return hand(s, waiting, waiting.socket);
        }
        const lost = () => new APIConnectionError({ message: 'the engine did not come back in time', options: { retryable: false } });
        const since = again?.cutAt() ?? null;
        if (since !== null && !canReconnect(since)) return reject(lost());
        const gone = waiting && (waiting.failure !== undefined || waiting.socket);
        if (gone) drop(waiting);
        // Still opening: taken over as it is. Except the second connection to
        // the engine this session already tried: the new attempt runs beside it.
        const line = waiting && !gone && !before ? waiting : open(engine, real);
        if (line === waiting) kept.delete(engine);
        s.line = line;
        line.onOpen = (socket) => hand(s, line, socket);
        // Read after the attempt has begun: the first one after a cut sets it.
        const cutAt = again?.cutAt() ?? null;
        line.onFail = (error) => {
          s.line = null;
          // No time for another real attempt: the plugin gives up now.
          reject(cutAt !== null && !canReconnect(cutAt, RETRY_INTERVAL_MS) ? lost() : error);
        };
        serving = s;
        if (again && cutAt !== null && cutAt !== lastCut) besideCut(session, engine, cutAt, again.real);
      });
    },

    /**
     * Opens the second connection, once per call. `onOpen`: it opened while the
     * serving session has none (never called for the same engine). A passing
     * failure is tried again at the plugin's own rhythm, while `wanted`. An
     * engine that refuses for good is replaced by `instead`, the serving one.
     */
    start(engine: string, real: Dial, onOpen: () => void, wanted: () => boolean = () => true, instead?: { engine: string; real: Dial }): void {
      if (over || used) return;
      used = true;
      const attempt = (engine: string, real: Dial, retries: number) => {
        const line = open(engine, real);
        keep(line, (socket) => {
          const s = serving;
          if (s?.openedAt) {
            if (s.engine === engine) drop(line);
          } else if (s?.engine !== engine) onOpen();
          else if (s.line) hand(s, line, socket);
          // else: between two attempts, the next one takes it
        });
        line.onFail = (error) => {
          // No longer kept: heard, ended, or a session has dialled this engine itself.
          const useful = () => kept.get(engine) === line && !moved && !serving?.openedAt && wanted();
          const retryable = (error as { retryable?: boolean } | undefined)?.retryable;
          if (retryable === false && instead && engine !== instead.engine && useful()) return attempt(instead.engine, instead.real, 0);
          if (retries === MAX_RETRY || retryable !== true) return;
          setTimeout(() => {
            if (useful()) attempt(engine, real, retries + 1);
          }, retries === 0 ? FIRST_RETRY_MS : RETRY_INTERVAL_MS);
        };
      };
      attempt(engine, real, 0);
    },
    used: () => used,

    /** The call leaves the serving session: its connection is closed; an attempt in progress is kept when the call may come back. */
    leave(mayComeBack: boolean): void {
      const socket = serving?.socket;
      leave(mayComeBack);
      if (!socket) return;
      socket.onmessage = null; // what is already received is not delivered either
      socket.terminate();
    },
    /** The session is closing: its wait ends now, whatever its attempt does. */
    closed(session: object): void {
      const reject = left.get(session);
      const error = () => new APIConnectionError({ message: 'the session was closed while connecting' });
      if (reject) {
        left.delete(session);
        reject(error());
      } else if (serving?.session === session) {
        const s = serving;
        serving = null;
        drop(s.line);
        s.reject(error());
        end(); // the call ends
      }
    },

    /** Runs `then` now if this engine's waiting connection is open, else when it opens. */
    whenOpen(engine: string, then: () => void): void {
      const line = kept.get(engine);
      if (!line || line.failure !== undefined) return;
      if (line.socket) return line.socket.readyState === OPEN ? then() : undefined;
      const { onOpen } = line;
      line.onOpen = (socket) => {
        onOpen(socket);
        then();
      };
    },
    /** A connection to this engine waits, open or still opening. */
    waits(engine: string): boolean {
      const line = kept.get(engine);
      return !!line && line.failure === undefined && (!line.socket || line.socket.readyState === OPEN);
    },
    isOpen: (engine: string) => kept.get(engine)?.socket?.readyState === OPEN,
    /** The engine refused the waiting connection, and would refuse the next one. */
    refused: (engine: string) => (kept.get(engine)?.failure as { retryable?: boolean } | undefined)?.retryable === false,
    /** When the session got its connection; 0 when it has none (or on an engine without this hook). */
    openedAt: (session: object) => (serving?.session === session ? serving.openedAt : 0),

    /** The engine's first sound: the other connection is of no more use. */
    spoke(engine: string): void {
      if (heard) return; // called at every change of state: a connection opened after a cut stays
      heard = true;
      if (used) say(`[engine_connect] served=${engine}`);
      end();
    },
    /** No connection waits any more. */
    end,
    /** The call is over: nothing opens or stays open after this. */
    stop(): void {
      over = true;
      drop(serving?.line);
      end();
    },
  };
}

type Realtime = Pick<typeof openai.realtime, 'RealtimeModel' | 'RealtimeSession'>;

/** A model whose bare connection can be opened without a session. */
export interface BareModel {
  openBare(): Promise<BareSocket>;
}

/**
 * The plugin's model (OpenAI, or Grok on the same base), whose sessions ask
 * `standby` for their connections. A throw of ours: the plugin's own way.
 */
export function withStandby<R extends { RealtimeModel: unknown; RealtimeSession: unknown }>(
  plugin: R,
  engine: string,
  standby: Standby,
): R['RealtimeModel'] {
  const { RealtimeModel, RealtimeSession } = plugin as unknown as Realtime;
  class Session extends RealtimeSession {
    // Runs inside the base constructor: no field of this class here.
    protected override createWsConn() {
      let real: Promise<BareSocket> | undefined;
      const dial = () => (real ??= super.createWsConn() as unknown as Promise<BareSocket>);
      try {
        const conn = (this as unknown as { _options?: { connOptions?: Partial<EngineConnOptions> } })._options?.connOptions;
        const again = conn?.cutAt && { cutAt: conn.cutAt, real: () => super.createWsConn() as unknown as Promise<BareSocket> };
        return standby.dial(this, engine, dial, again) as never;
      } catch {
        return dial() as never;
      }
    }
    override async close() {
      const done = super.close(); // aborts the plugin's loop first
      standby.closed(this);
      await done;
    }
  }
  class Model extends RealtimeModel implements BareModel {
    override session(...args: Parameters<InstanceType<typeof RealtimeModel>['session']>) {
      return new Session(this, ...args);
    }
    /** The plugin's own connection (address, model, key, time limit): it only reads the options. */
    openBare() {
      const { createWsConn } = RealtimeSession.prototype as unknown as { createWsConn: Dial };
      return createWsConn.call({ _options: this._options });
    }
  }
  return Model as unknown as R['RealtimeModel'];
}
