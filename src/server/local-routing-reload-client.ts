import { createHash } from "node:crypto";
import { readRuntimePort, type RuntimePortState } from "../config/process-state";
import {
  LOCAL_ATTESTATION_CHALLENGE_HEADER,
  LOCAL_ATTESTATION_PROOF_HEADER,
  createLocalAttestationChallenge,
  verifyLocalAttestationProof,
} from "../lib/local-management-attestation";
import {
  LOCAL_ROUTING_RELOAD_CAPABILITY_HEADER,
  LOCAL_ROUTING_RELOAD_CAPABILITY_TTL_MS,
  LOCAL_ROUTING_RELOAD_CAPABILITY_VERSION,
  LOCAL_ROUTING_RELOAD_CONFIG_HASH_HEADER,
  LOCAL_ROUTING_RELOAD_EXPECTED_PID_HEADER,
  LOCAL_ROUTING_RELOAD_EXPIRES_AT_HEADER,
  LOCAL_ROUTING_RELOAD_METHOD,
  LOCAL_ROUTING_RELOAD_NONCE_HEADER,
  LOCAL_ROUTING_RELOAD_PATH,
  LOCAL_ROUTING_RELOAD_STATE_PATH,
  createLocalRoutingReloadCapability,
} from "../lib/local-routing-reload-contract";
import { directLocalHttpFetch } from "./direct-local-http";
import { findLiveProxy, isOpencodexHealthz, probeHostname, type HealthzIdentity, type LiveProxy } from "./proxy-liveness";

export interface RoutingReloadResult {
  ok: true;
  pid: number;
  configHash: string;
  routingFingerprint: string;
  routingPreset: string | null;
  routingProfiles: unknown;
  catalog: unknown;
}
export interface RoutingStateResult {
  pid: number;
  routingFingerprint: string;
  routingPreset: string | null;
  routingProfiles: unknown;
  catalog: unknown;
}
type LocalFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RoutingReloadDeps {
  fetchImpl?: LocalFetch;
  readRuntime?: (pid: number) => RuntimePortState | null;
  readConfigBytes: () => Uint8Array;
  createNonce?: () => string;
  now?: () => number;
  timeoutMs?: number;
}

async function proveRoutingCapability(
  target: LiveProxy,
  pid: number,
  port: number,
  attestationSecret: string,
  fetchImpl: LocalFetch,
  timeoutMs: number,
  nonce: string,
): Promise<void> {
  const base = `http://${probeHostname(target.hostname)}:${port}`;
  const proofResponse = await fetchImpl(`${base}/healthz`, {
    redirect: "error",
    credentials: "omit",
    headers: { [LOCAL_ATTESTATION_CHALLENGE_HEADER]: nonce },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const health = await proofResponse.json().catch(() => null) as HealthzIdentity | null;
  if (!proofResponse.ok || !isOpencodexHealthz(health) || health?.pid !== pid || health?.port !== port
    || health.routingReloadCapability !== LOCAL_ROUTING_RELOAD_CAPABILITY_VERSION
    || !verifyLocalAttestationProof(attestationSecret, nonce, pid, port, proofResponse.headers.get(LOCAL_ATTESTATION_PROOF_HEADER))) {
    throw new Error("proxy attestation failed or routing reload unsupported");
  }
}

function assertRuntimeUnchanged(target: LiveProxy, runtime: RuntimePortState, readRuntime: (pid: number) => RuntimePortState | null): void {
  const current = readRuntime(target.pid!);
  if (!current || current.pid !== runtime.pid || current.port !== runtime.port
    || current.hostname !== runtime.hostname || current.attestationSecret !== runtime.attestationSecret) {
    throw new Error("proxy runtime identity changed");
  }
}

export async function requestBoundLocalRoutingReload(target: LiveProxy, deps: RoutingReloadDeps): Promise<RoutingReloadResult> {
  if (target.source !== "runtime" || target.pid === null || target.pid <= 0) throw new Error("unattested proxy process");
  const pid = target.pid;
  const port = target.port;
  const readRuntime = deps.readRuntime ?? readRuntimePort;
  const runtime = readRuntime(pid);
  if (!runtime?.attestationSecret || runtime.pid !== pid || runtime.port !== port) throw new Error("proxy runtime identity changed");
  const fetchImpl = deps.fetchImpl ?? directLocalHttpFetch;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const nonce = (deps.createNonce ?? createLocalAttestationChallenge)();
  const base = `http://${probeHostname(target.hostname)}:${port}`;
  await proveRoutingCapability(target, pid, port, runtime.attestationSecret, fetchImpl, timeoutMs, nonce);
  assertRuntimeUnchanged(target, runtime, readRuntime);
  const bytes = deps.readConfigBytes();
  const configHash = createHash("sha256").update(bytes).digest("hex");
  const expiresAt = (deps.now ?? Date.now)() + LOCAL_ROUTING_RELOAD_CAPABILITY_TTL_MS;
  const capability = createLocalRoutingReloadCapability(
    runtime.attestationSecret, nonce, LOCAL_ROUTING_RELOAD_METHOD, LOCAL_ROUTING_RELOAD_PATH,
    target.pid, target.port, expiresAt, configHash,
  );
  if (!capability) throw new Error("routing reload capability unavailable");
  const response = await fetchImpl(`${base}${LOCAL_ROUTING_RELOAD_PATH}`, {
    method: LOCAL_ROUTING_RELOAD_METHOD,
    redirect: "error",
    credentials: "omit",
    headers: {
      "content-length": "0",
      [LOCAL_ROUTING_RELOAD_EXPECTED_PID_HEADER]: String(target.pid),
      [LOCAL_ROUTING_RELOAD_NONCE_HEADER]: nonce,
      [LOCAL_ROUTING_RELOAD_EXPIRES_AT_HEADER]: String(expiresAt),
      [LOCAL_ROUTING_RELOAD_CONFIG_HASH_HEADER]: configHash,
      [LOCAL_ROUTING_RELOAD_CAPABILITY_HEADER]: capability,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || body?.success !== true) throw new Error(typeof body?.error === "string" ? body.error : `routing reload rejected (${response.status})`);
  if (body.configHash !== configHash || typeof body.routingFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.routingFingerprint)) {
    throw new Error("routing reload response identity mismatch");
  }
  assertRuntimeUnchanged(target, runtime, readRuntime);
  return {
    ok: true,
    pid: target.pid,
    configHash,
    routingFingerprint: body.routingFingerprint,
    routingPreset: typeof body.routingPreset === "string" ? body.routingPreset : null,
    routingProfiles: body.routingProfiles,
    catalog: body.catalog,
  };
}

export async function requestBoundLocalRoutingState(
  target: LiveProxy,
  deps: Omit<RoutingReloadDeps, "readConfigBytes">,
): Promise<RoutingStateResult> {
  if (target.source !== "runtime" || target.pid === null || target.pid <= 0) throw new Error("attested proxy process required");
  const pid = target.pid;
  const port = target.port;
  const readRuntime = deps.readRuntime ?? readRuntimePort;
  const runtime = readRuntime(pid);
  if (!runtime?.attestationSecret || runtime.pid !== pid || runtime.port !== port) throw new Error("proxy runtime identity changed");
  const fetchImpl = deps.fetchImpl ?? directLocalHttpFetch;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const nonce = (deps.createNonce ?? createLocalAttestationChallenge)();
  const base = `http://${probeHostname(target.hostname)}:${port}`;
  await proveRoutingCapability(target, pid, port, runtime.attestationSecret, fetchImpl, timeoutMs, nonce);
  const expiresAt = (deps.now ?? Date.now)() + LOCAL_ROUTING_RELOAD_CAPABILITY_TTL_MS;
  const capability = createLocalRoutingReloadCapability(
    runtime.attestationSecret, nonce, "GET", LOCAL_ROUTING_RELOAD_STATE_PATH,
    target.pid, target.port, expiresAt, "0".repeat(64),
  );
  if (!capability) throw new Error("routing state capability unavailable");
  const response = await fetchImpl(`${base}${LOCAL_ROUTING_RELOAD_STATE_PATH}`, {
    redirect: "error",
    credentials: "omit",
    headers: {
      [LOCAL_ROUTING_RELOAD_EXPECTED_PID_HEADER]: String(target.pid),
      [LOCAL_ROUTING_RELOAD_NONCE_HEADER]: nonce,
      [LOCAL_ROUTING_RELOAD_EXPIRES_AT_HEADER]: String(expiresAt),
      [LOCAL_ROUTING_RELOAD_CONFIG_HASH_HEADER]: "0".repeat(64),
      [LOCAL_ROUTING_RELOAD_CAPABILITY_HEADER]: capability,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => null) as RoutingStateResult | null;
  if (!response.ok || !body || body.pid !== target.pid || typeof body.routingFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.routingFingerprint)) {
    throw new Error("runtime routing state unavailable");
  }
  assertRuntimeUnchanged(target, runtime, readRuntime);
  return body;
}

export async function requestLocalRoutingReload(readConfigBytes: () => Uint8Array): Promise<RoutingReloadResult> {
  const target = await findLiveProxy();
  if (!target) throw new Error("no attested OpenCodeX process is running");
  return requestBoundLocalRoutingReload(target, { readConfigBytes });
}

export async function requestLocalRoutingState(): Promise<RoutingStateResult> {
  const target = await findLiveProxy();
  if (!target) throw new Error("no attested OpenCodeX process is running");
  return requestBoundLocalRoutingState(target, {});
}
