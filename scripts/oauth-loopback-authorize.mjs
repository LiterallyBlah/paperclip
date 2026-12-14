/**
 * Loopback (RFC 8252 native-app) OAuth authorization helpers for an operator
 * re-grant: a public client registered with a 127.0.0.1 redirect, PKCE S256,
 * an RFC 8707 `resource`, a checked `state`, and a callback listener bound to
 * 127.0.0.1 only. Used by `import-oauth-grant-connection.mjs --step regrant`.
 *
 * Nothing here prints, logs or writes to disk any code, verifier or token.
 * Errors carry only OAuth error codes and HTTP statuses, never response bodies
 * that could echo a credential.
 */
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export class LoopbackAuthorizeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LoopbackAuthorizeError";
    this.code = code;
  }
}

export function createPkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url"), method: "S256" };
}

export function createState() {
  return randomBytes(24).toString("base64url");
}

/** Read authorization-server metadata (RFC 8414) for `issuer`. */
export async function discoverAuthorizationServer(issuer, { fetchImpl = fetch } = {}) {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const wellKnown = new URL(`/.well-known/oauth-authorization-server${path === "/" ? "" : path}`, url.origin);
  const response = await fetchImpl(wellKnown, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new LoopbackAuthorizeError(`Authorization-server metadata returned HTTP ${response.status}`, "metadata_failed");
  const metadata = await response.json();
  for (const key of ["authorization_endpoint", "token_endpoint"]) {
    if (typeof metadata[key] !== "string") throw new LoopbackAuthorizeError(`Authorization-server metadata has no ${key}`, "metadata_failed");
  }
  return metadata;
}

/**
 * Listen on 127.0.0.1 only. `port: 0` picks a free port; the redirect URI is
 * then registered with exactly that port. The first request to the callback
 * path settles `code`; the listener then closes itself.
 */
export async function startLoopbackListener({ port = 0, path = "/callback", expectedState, timeoutMs = 300_000 }) {
  if (!expectedState) throw new LoopbackAuthorizeError("expectedState is required", "usage");
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  result.catch(() => undefined);
  let done = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== path || done) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    done = true;
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Authorization received. You can close this window.");
    const error = url.searchParams.get("error");
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (state !== expectedState) settle.reject(new LoopbackAuthorizeError("The callback state did not match", "state_mismatch"));
    else if (error) settle.reject(new LoopbackAuthorizeError(`The provider returned ${error}`, `provider_${error}`.slice(0, 60)));
    else if (!code) settle.reject(new LoopbackAuthorizeError("The callback had no code", "code_missing"));
    else settle.resolve({ code, issuer: url.searchParams.get("iss") });
    setImmediate(() => close().catch(() => undefined));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const timer = setTimeout(() => {
    if (!done) { done = true; settle.reject(new LoopbackAuthorizeError("No callback arrived in time", "callback_timeout")); close().catch(() => undefined); }
  }, timeoutMs);
  timer.unref?.();
  let closed = null;
  function close() {
    clearTimeout(timer);
    closed ??= new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
    return closed;
  }
  return {
    host: address.address,
    port: address.port,
    redirectUri: `http://127.0.0.1:${address.port}${path}`,
    /** Resolves with `{ code, issuer }` from memory; never logged. */
    waitForCode: () => result,
    close,
  };
}

/** Dynamic client registration (RFC 7591) of a public native loopback client. */
export async function registerLoopbackClient({ registrationEndpoint, redirectUri, clientName, scope, fetchImpl = fetch }) {
  const redirect = new URL(redirectUri);
  if (redirect.protocol !== "http:" || redirect.hostname !== "127.0.0.1") {
    throw new LoopbackAuthorizeError("Only a 127.0.0.1 redirect can be registered here", "redirect_not_loopback");
  }
  const response = await fetchImpl(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
      ...(scope ? { scope } : {}),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.client_id !== "string") {
    const error = typeof body.error === "string" ? body.error : "registration_failed";
    throw new LoopbackAuthorizeError(`Client registration returned HTTP ${response.status} (${error})`, "registration_failed");
  }
  return { clientId: body.client_id, redirectUri, registrationSource: "dcr" };
}

export function buildAuthorizeUrl({ authorizationEndpoint, clientId, redirectUri, scopes, state, challenge, resource, prompt = "consent" }) {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", resource);
  if (prompt) url.searchParams.set("prompt", prompt);
  return url.toString();
}

/** Spend the code at the token endpoint; returns the pair in memory only. */
export async function exchangeAuthorizationCode({ tokenEndpoint, clientId, redirectUri, code, verifier, resource, fetchImpl = fetch }) {
  const response = await fetchImpl(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri, resource }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = typeof body.error === "string" ? body.error : "token_failed";
    const failure = new LoopbackAuthorizeError(`Token endpoint returned HTTP ${response.status}`, error.slice(0, 60));
    throw failure;
  }
  return {
    accessToken: typeof body.access_token === "string" ? body.access_token : "",
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : "",
    scope: typeof body.scope === "string" ? body.scope : null,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in) || null,
    tokenType: typeof body.token_type === "string" ? body.token_type : null,
  };
}
