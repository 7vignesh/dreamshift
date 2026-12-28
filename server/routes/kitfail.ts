import type http from 'node:http';
import { KitError } from '../kit.ts';
import { json } from './router.ts';

/** A failed kit call as the answer: 400 when the kit refused what was asked (a KitError without exit code: a bad
 *  name, a cancelled or timed-out call), 502 when the kit itself failed. One rule for every connector route. */
export const kitFail = (res: http.ServerResponse, e: unknown) =>
  json(res, e instanceof KitError && e.code === null ? 400 : 502, { error: e instanceof Error ? e.message : String(e) });
