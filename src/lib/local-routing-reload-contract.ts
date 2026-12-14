import { createHmac, timingSafeEqual } from "node:crypto";
import { isLocalAttestationSecret } from "./local-management-attestation";

export const LOCAL_ROUTING_RELOAD_METHOD = "POST";
export const LOCAL_ROUTING_RELOAD_PATH = "/api/routing/reload";
export const LOCAL_ROUTING_RELOAD_STATE_PATH = "/api/routing/reload/state";
export const LOCAL_ROUTING_RELOAD_CAPABILITY_VERSION = "v1";
export const LOCAL_ROUTING_RELOAD_EXPECTED_PID_HEADER = "x-opencodex-routing-reload-expected-pid";
export const LOCAL_ROUTING_RELOAD_NONCE_HEADER = "x-opencodex-routing-reload-nonce";
export const LOCAL_ROUTING_RELOAD_EXPIRES_AT_HEADER = "x-opencodex-routing-reload-expires-at";
export const LOCAL_ROUTING_RELOAD_CONFIG_HASH_HEADER = "x-opencodex-routing-reload-config-hash";
export const LOCAL_ROUTING_RELOAD_CAPABILITY_HEADER = "x-opencodex-routing-reload-capability";
export const LOCAL_ROUTING_RELOAD_CAPABILITY_TTL_MS = 10_000;

const BASE64URL_256 = /^[A-Za-z0-9_-]{43}$/;

function capabilityPayload(
  nonce: string,
  method: string,
  path: string,
  pid: number,
  port: number,
  expiresAt: number,
  configHash: string,
): string | null {
  if (!BASE64URL_256.test(nonce)) return null;
  if (!/^[a-f0-9]{64}$/.test(configHash)) return null;
  if (!((method === LOCAL_ROUTING_RELOAD_METHOD && path === LOCAL_ROUTING_RELOAD_PATH)
    || (method === "GET" && path === LOCAL_ROUTING_RELOAD_STATE_PATH))) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
  return `opencodex-local-routing-reload-v1\n${nonce}\n${method}\n${path}\n${pid}\n${port}\n${expiresAt}\n${configHash}`;
}

/** Process-scoped authorization to adopt one exact validated config generation. */
export function createLocalRoutingReloadCapability(
  secret: string,
  nonce: string,
  method: string,
  path: string,
  pid: number,
  port: number,
  expiresAt: number,
  configHash: string,
): string | null {
  if (!isLocalAttestationSecret(secret)) return null;
  const payload = capabilityPayload(nonce, method, path, pid, port, expiresAt, configHash);
  if (!payload) return null;
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function verifyLocalRoutingReloadCapability(
  secret: string,
  nonce: string | null,
  method: string,
  path: string,
  pid: number,
  port: number,
  expiresAt: number,
  configHash: string | null,
  capability: string | null,
  now = Date.now(),
): boolean {
  if (!nonce || !configHash || !capability || !BASE64URL_256.test(capability)) return false;
  if (!Number.isSafeInteger(now) || expiresAt <= now || expiresAt > now + LOCAL_ROUTING_RELOAD_CAPABILITY_TTL_MS) return false;
  const expected = createLocalRoutingReloadCapability(
    secret, nonce, method, path, pid, port, expiresAt, configHash,
  );
  if (!expected) return false;
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(capability);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}
