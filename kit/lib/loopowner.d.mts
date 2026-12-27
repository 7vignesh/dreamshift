import type net from 'node:net';
export function tcpHex(ip: string, port: number): string | null;
export function listenerUids(texts: string[], port: number): Set<number>;
export function ownListener(port: number, opts?: { allow?: number[]; platform?: string; uid?: number; texts?: string[] }): boolean;
export function peerUid(sock: Pick<net.Socket, 'remoteAddress' | 'remotePort' | 'localAddress' | 'localPort'> | undefined, opts?: { texts?: string[] }): number | null;
export function uidOf(user: string | undefined, passwd?: string): number | null;
export function fromServiceUser(sock: net.Socket | undefined, opts?: { user?: string; platform?: string; uid?: number; passwd?: string; texts?: string[] }): boolean;
export function systemdFd(env?: Record<string, string | undefined>, pid?: number): number | null;
