import type { llm } from '@livekit/agents';

// Since @livekit/agents 1.10 (agents-js #2325) the framework creates the
// realtime session with its initial options (instructions, chatCtx, tools).
// A Gemini Live session that receives them connects ONCE; one that does not
// connects, then reconnects when the same values arrive through
// _updateSession. Our wrappers used to override `session()` with no argument
// and call `super.session()`, which dropped those options.
//
// withSessionHook subclasses a realtime model so that `session(...)` forwards
// every argument to the base unchanged, then hands the new session to
// `onSession` (capture for the shutdown close, event listeners, ...).

type SessionModel = { session(options?: llm.RealtimeSessionOptions): unknown };
type ModelCtor = new (...args: any[]) => SessionModel;

export type SessionOf<TBase extends ModelCtor> = ReturnType<InstanceType<TBase>['session']>;

export function withSessionHook<TBase extends ModelCtor>(
  Base: TBase,
  onSession: (sess: SessionOf<TBase>) => void,
) {
  return class extends Base {
    override session(...args: Parameters<SessionModel['session']>): SessionOf<TBase> {
      const sess = super.session(...args) as SessionOf<TBase>;
      onSession(sess);
      return sess;
    }
  };
}
