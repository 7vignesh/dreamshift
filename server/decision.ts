// Parses the orchestrator judge's JSON reply into a safe Decision (runner.ts `judge`).
// Pure, tested in decision.test.ts.

import { firstJsonObject } from './modeljson.ts';
import { clip } from '../web/imagerefs.ts';

export type Decision = {
  action: 'continue' | 'answer' | 'escalate';
  message: string;
  reason: string;
  stuck?: boolean;
  bug?: string;
  card?: boolean;
};

const NO_CLEAR_DECISION = 'The orchestrator gave no clear decision.';

/** Parses the raw judge reply. Only strings are accepted for `message` and `reason`; a `continue` or `answer`
 *  without a non-empty string `message` becomes an `escalate` so the task waits for the person. */
export function parseDecision(text: string): Decision {
  try {
    const d = firstJsonObject(text, (o) => 'action' in o);
    if (!d) throw new Error('no object');
    if (d.action !== 'continue' && d.action !== 'answer' && d.action !== 'escalate') throw new Error('bad action');
    const message = typeof d.message === 'string' ? d.message : '';
    const reason = typeof d.reason === 'string' ? d.reason : '';
    const stuck = d.stuck === true;
    const bug = typeof d.bug === 'string' && d.bug.trim() ? clip(d.bug.trim(), 500) : undefined;
    if ((d.action === 'continue' || d.action === 'answer') && !message.trim()) {
      return { action: 'escalate', message: '', reason: reason || NO_CLEAR_DECISION, stuck, card: false, bug };
    }
    return { action: d.action, message, reason, stuck, card: d.card === true, bug };
  } catch {
    return { action: 'escalate', message: '', reason: NO_CLEAR_DECISION };
  }
}
