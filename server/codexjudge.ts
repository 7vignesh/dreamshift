// The text of a Codex one-shot (the orchestrator, a small call) read from its event stream.
import type { CodexTurnEvent } from './codexturn.ts';

type Transport = 'sdk' | 'app-server';

/** Preserve Thread.run's final response and failure handling. A turn.completed event can
 * precede CLI exit, so keep consuming the stream until the SDK actually returns. */
export async function codexOneShotText(events: AsyncIterable<CodexTurnEvent>, path: Transport): Promise<string> {
  let text = '';
  for await (const e of events) {
    if (e.type === 'turn.started' && path === 'sdk') text = '';
    if (e.type === 'item.completed' && e.item.type === 'agent_message') text = e.item.text;
    if (e.type === 'turn.failed') throw new Error(e.error.message);
    // Exec can emit a recoverable error before a successful retry. The app-server treats it as fatal.
    if (e.type === 'error' && path === 'app-server') throw new Error(e.message);
  }
  return text;
}
