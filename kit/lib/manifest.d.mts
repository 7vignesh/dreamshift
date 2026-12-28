// Types for the parts of manifest.mjs the service imports (server/connectorpicks.ts, server/connectorindex.ts).
import type { Manifest } from '../../server/connectorindex.ts';
export const META: string;
export const NAMESPACE: string;
/** Our setups (kit/connectors/*.json), read once by the one reader. */
export function builtinManifests(opts?: { dir?: string }): Manifest[];
/** Any server.json as a connector: origin builtin | team | registry (default; its _meta is never read). */
export function fromRegistry(serverJson: Record<string, unknown>, opts?: { origin?: 'builtin' | 'team' | 'registry'; foreign?: boolean }): Manifest;
/** The same server: the same remote address or the same npm/PyPI package. */
export function sameServer(a: { server?: Manifest['server'] } | null | undefined, b: { server?: Manifest['server'] } | null | undefined): boolean;
export function titleOf(registryName: string): string;
/** Each setup's local command line, [command, ...args] (server/computerimport.ts). */
export function builtinRuns(opts?: { dir?: string }): string[][];
export const PLATFORMS: string[];
/** Whether a manifest can run where the person's connectors run: never `unsupported`, a `thisMachine` setup only on its `platforms`. */
export function runsOn(m: { unsupported?: unknown; thisMachine?: boolean; platforms?: string[] } | null | undefined, platform?: string): boolean;
