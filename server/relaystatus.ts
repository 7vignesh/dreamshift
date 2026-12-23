/** An upstream may answer any 3-digit status line; `res.writeHead` throws outside 100-599, so relay only valid codes. */
export function relayStatus(code: number | undefined): number {
  return typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599 ? code : 502;
}
