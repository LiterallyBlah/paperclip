/**
 * `--step regrant` and `--step health` for import-oauth-grant-connection.mjs.
 *
 * regrant: discover the authorization server, register a public 127.0.0.1
 * loopback client, sign the member in through a fresh non-persistent headless
 * browser (password resolved in memory through the deployed secret service),
 * approve the consent page, catch the code on the loopback listener, then hand
 * the code exchange to `regrantOAuthConnection`, which spends it under the
 * grant's refresh lease and swaps the pair in one transaction.
 *
 * Output is metadata only: screen locations (origin + path, no query), page
 * titles, headings and button labels, client ID, scopes, versions and expiry.
 * No code, verifier, token or password is printed, logged, written or put in argv.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildAuthorizeUrl,
  createPkce,
  createState,
  discoverAuthorizationServer,
  exchangeAuthorizationCode,
  registerLoopbackClient,
  startLoopbackListener,
} from "./oauth-loopback-authorize.mjs";

export class RegrantStopError extends Error {
  constructor(message, code, screen) {
    super(message);
    this.name = "RegrantStopError";
    this.code = code;
    this.screen = screen ?? null;
  }
}

const HUMAN_CHECK = /hcaptcha|recaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha/i;
const HUMAN_CHECK_TEXT = /verify (that )?you are (a )?human|are you a robot|human verification|i am human|i'm not a robot/i;
/** Approve labels such as "Allow", "Allow access" or "Authorize <client>"; never deny, cancel or cookie banners. */
export const CONSENT_BUTTON = /^\s*(allow|authori[sz]e|approve|accept|grant|connect)\b(?!.*\b(deny|cancel|cookies?|reject)\b)/i;

/** Buffer's consent page asks the member to confirm the redirect URL before "Connect" is enabled. */
export const TRUST_REDIRECT_LABEL = /recogni[sz]e and trust this url/i;

/** True only when the page says it will redirect to our own loopback listener. */
export function redirectShownIsOurs(bodyText, redirectOrigin) {
  const match = /redirected to:?\s*(\S+)/i.exec(bodyText || "");
  if (!match) return false;
  try { return new URL(match[1]).origin === new URL(redirectOrigin).origin; } catch { return false; }
}

/** A value-free description of the current screen. */
async function describeScreen(page) {
  let location = null;
  try {
    const url = new URL(page.url());
    location = `${url.origin}${url.pathname}`;
  } catch { /* about:blank */ }
  const details = await page.evaluate(() => {
    const text = (node) => (node.innerText || node.value || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const visible = (node) => !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length);
    return {
      headings: [...document.querySelectorAll("h1,h2,h3")].filter(visible).map(text).filter(Boolean).slice(0, 8),
      buttons: [...document.querySelectorAll("button,input[type=submit],a[role=button]")].filter(visible).map(text).filter(Boolean).slice(0, 40),
      listItems: [...document.querySelectorAll("li")].filter(visible).map(text).filter(Boolean).slice(0, 20),
      alerts: [...document.querySelectorAll("[role=alert],.error,[class*=error],[class*=Error]")].filter(visible).map(text).filter(Boolean).slice(0, 5),
      frames: [...document.querySelectorAll("iframe")].map((frame) => { try { const u = new URL(frame.src); return `${u.origin}${u.pathname}`; } catch { return ""; } }).filter(Boolean),
      // Only visible fields count: hidden inputs on email-first pages cannot be filled.
      hasEmail: [...document.querySelectorAll("input[type=email],input[name=email]")].some(visible),
      hasPassword: [...document.querySelectorAll("input[type=password]")].some(visible),
      bodyText: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 2000),
    };
  }).catch(() => ({ headings: [], buttons: [], listItems: [], alerts: [], frames: [], hasEmail: false, hasPassword: false, bodyText: "" }));
  return { location, title: await page.title().catch(() => null), ...details };
}

function publicScreen(screen) {
  // bodyText is used only for detection; it is never reported.
  const { bodyText: _bodyText, ...rest } = screen;
  return rest;
}

/**
 * Drive login and consent. Returns the screens seen. Stops on a human check,
 * a refused login, or a screen it does not recognise.
 */
export async function driveBrowser({ chromium, authorizeUrl, loginEmail, resolvePassword, codeArrived, timeoutMs, redirectOrigin }) {
  const browser = await chromium.launch({ headless: true, args: ["--no-first-run", "--disable-extensions"] });
  const screens = [];
  try {
    // A fresh context: no storage state, no persistence, nothing written.
    const context = await browser.newContext({ acceptDownloads: false });
    const page = await context.newPage();
    await page.goto(authorizeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const deadline = Date.now() + timeoutMs;
    let loginSubmitted = false;
    let consentClicked = false;
    let lastLocation = null;
    let sameSince = Date.now();
    while (Date.now() < deadline) {
      if (codeArrived()) return screens;
      await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
      await page.waitForTimeout(1_000);
      if (codeArrived()) return screens;
      const screen = await describeScreen(page);
      if (screen.location?.startsWith(redirectOrigin)) { await page.waitForTimeout(500); return screens; }
      if (screen.location !== lastLocation) {
        screens.push(publicScreen(screen));
        lastLocation = screen.location;
        sameSince = Date.now();
      }
      if (screen.frames.some((frame) => HUMAN_CHECK.test(frame)) || HUMAN_CHECK_TEXT.test(screen.bodyText)) {
        throw new RegrantStopError("The provider showed a human check; stopped without answering it", "human_check", publicScreen(screen));
      }
      if (screen.hasPassword || screen.hasEmail) {
        if (loginSubmitted) {
          if (Date.now() - sameSince > 15_000) {
            throw new RegrantStopError("The provider did not accept the sign-in; stopped without retrying", "login_refused", publicScreen(screen));
          }
          continue;
        }
        const email = page.locator("input[type=email]:visible,input[name=email]:visible").first();
        if (await email.count()) await email.fill(loginEmail);
        const password = page.locator("input[type=password]:visible").first();
        if (!(await password.count())) {
          // Email-first flow: submit the email, then the password screen follows.
          await page.locator("button[type=submit],input[type=submit]").first().click();
          continue;
        }
        // Only type the member password on the authorization server's own origin.
        let pageOrigin = null;
        try { pageOrigin = new URL(page.url()).origin; } catch { /* about:blank */ }
        if (pageOrigin !== new URL(authorizeUrl).origin) {
          throw new RegrantStopError("The sign-in page is not on the authorization server's origin; stopped before the password", "login_origin_unexpected", publicScreen(screen));
        }
        let value = await resolvePassword();
        try {
          await password.fill(value);
          loginSubmitted = true;
          sameSince = Date.now();
          await page.locator("button[type=submit],input[type=submit]").first().click();
        } catch {
          // Playwright puts the filled value in its call log and error message.
          // Throw a fresh error with no original message and no cause.
          throw new RegrantStopError("The password field could not be filled", "login_fill_failed", publicScreen(screen));
        } finally {
          value = null;
        }
        continue;
      }
      let consent = page.getByRole("button", { name: CONSENT_BUTTON }).first();
      if (!consentClicked && !(await consent.count())) consent = page.getByRole("link", { name: CONSENT_BUTTON }).first();
      if (!consentClicked && await consent.count()) {
        if (TRUST_REDIRECT_LABEL.test(screen.bodyText || "")) {
          // Tick "I recognize and trust this URL" only for our own 127.0.0.1 listener.
          if (!redirectShownIsOurs(screen.bodyText, redirectOrigin)) {
            throw new RegrantStopError("The consent page redirects somewhere other than the loopback listener", "redirect_unconfirmed", publicScreen(screen));
          }
          let trust = page.getByRole("checkbox", { name: TRUST_REDIRECT_LABEL }).first();
          if (!(await trust.count())) {
            const boxes = page.locator("[role=checkbox]:visible,input[type=checkbox]:visible");
            if ((await boxes.count()) !== 1) {
              throw new RegrantStopError("The redirect trust checkbox could not be identified", "redirect_trust_unidentified", publicScreen(screen));
            }
            trust = boxes.first();
          }
          const state = (await trust.getAttribute("aria-checked")) ?? String(await trust.isChecked().catch(() => false));
          if (state !== "true") await trust.click();
        }
        screens[screens.length - 1] = { ...publicScreen(screen), consentApproved: true };
        consentClicked = true;
        sameSince = Date.now();
        await consent.click();
        continue;
      }
      if (Date.now() - sameSince > 20_000) {
        throw new RegrantStopError("Stopped on a screen the re-grant does not recognise", "unexpected_screen", publicScreen(screen));
      }
    }
    if (codeArrived()) return screens;
    throw new RegrantStopError("The authorization did not finish in time", "browser_timeout", screens.at(-1) ?? null);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function loginSecret({ db, sql, companyId, name }) {
  const rows = await db.execute(sql`select id, latest_version as "latestVersion", status, scope from company_secrets
    where company_id = ${companyId} and name = ${name} and status = 'active' order by created_at desc limit 2`);
  const list = Array.isArray(rows) ? rows : rows.rows;
  if (list.length !== 1) throw new RegrantStopError(`Expected exactly one active secret named ${name}, found ${list.length}`, "login_secret_ambiguous");
  return list[0];
}

async function connectionState({ db, sql, companyId, connectionId }) {
  const rows = await db.execute(sql`select c.id, c.status, c.enabled, c.health_status as "healthStatus",
      c.config -> 'oauth' ->> 'clientId' as "clientId", c.config -> 'oauth' ->> 'scope' as "connectionScope",
      c.config -> 'oauth' ->> 'clientRedirectUri' as "clientRedirectUri",
      g.id as "grantId", g.status as "grantStatus", g.provider_tenant -> 'oauth' -> 'scopes' as "grantScopes",
      g.provider_tenant -> 'oauth' ->> 'accessTokenExpiresAt' as "accessTokenExpiresAt",
      g.provider_tenant -> 'oauth' -> 'refreshLease' ->> 'expiresAt' as "refreshLeaseExpiresAt",
      (select json_object_agg(r ->> 'configPath', s.latest_version) from jsonb_array_elements(g.credential_secret_refs::jsonb) r
        join company_secrets s on s.id = (r ->> 'secretId')::uuid) as "secretVersions"
    from tool_connections c
    left join connection_grants g on g.connection_id = c.id and g.kind = 'organization' and g.is_default
    where c.id = ${connectionId} and c.company_id = ${companyId}`);
  const list = Array.isArray(rows) ? rows : rows.rows;
  if (list.length !== 1) throw new RegrantStopError("Connection or default organization grant not found", "connection_missing");
  return list[0];
}

export async function runRegrantStep({ args, db, sql, core, secretService, toolAccessService, companyId, out, need }) {
  const connectionId = need("connection");
  out.connectionBefore = await connectionState({ db, sql, companyId, connectionId });

  if (args.step === "health") {
    if (!args.apply) { out.note = "Preflight only. Re-run with --apply to refresh the catalog once."; return; }
    const toolAccess = toolAccessService(db, { deploymentMode: "authenticated", deploymentExposure: "private" });
    const refreshed = await toolAccess.refreshCatalog(connectionId);
    out.catalog = {
      toolCount: refreshed.catalog.length,
      tools: refreshed.catalog.map((entry) => ({ toolName: entry.toolName, status: entry.status })).sort((a, b) => a.toolName.localeCompare(b.toolName)),
    };
    out.connectionAfter = await connectionState({ db, sql, companyId, connectionId });
    return;
  }

  const issuer = need("issuer");
  const resource = new URL(need("expected-resource")).toString();
  const required = need("scopes").split(/\s+/).filter(Boolean);
  const requested = [...new Set([...required, "offline_access"])];
  const loginEmail = need("login-email");
  const secretName = need("login-secret-name");
  const secret = await loginSecret({ db, sql, companyId, name: secretName });
  out.loginSecret = { id: secret.id, latestVersion: secret.latestVersion };
  const metadata = await discoverAuthorizationServer(issuer);
  out.authorizationServer = {
    issuer: metadata.issuer, registration: metadata.registration_endpoint ?? null,
    pkce: metadata.code_challenge_methods_supported ?? null, scopesSupported: required.every((scope) => (metadata.scopes_supported ?? []).includes(scope)),
  };
  if (!metadata.registration_endpoint) throw new RegrantStopError("The authorization server has no registration endpoint", "registration_unavailable");
  if (out.connectionBefore.refreshLeaseExpiresAt) {
    throw new RegrantStopError("A refresh lease is held on the grant; not starting", "refresh_in_progress");
  }
  if (!args.apply) { out.note = "Preflight only. Re-run with --apply to register a loopback client, sign in and re-grant."; return; }

  const { chromium } = await import(pathToFileURL(join(need("playwright"), "node_modules/playwright-core/index.mjs")).href);
  const state = createState();
  const pkce = createPkce();
  const listener = await startLoopbackListener({ expectedState: state, timeoutMs: Number(args["browser-timeout-ms"]) + 30_000 });
  let arrived = null;
  const codePromise = listener.waitForCode().then((value) => { arrived = value; return value; });
  codePromise.catch(() => undefined);
  try {
    const client = await registerLoopbackClient({
      registrationEndpoint: metadata.registration_endpoint, redirectUri: listener.redirectUri,
      clientName: args["client-name"], scope: requested.join(" "),
    });
    out.client = { clientId: client.clientId, redirectUri: client.redirectUri, registrationSource: "dcr" };
    const authorizeUrl = buildAuthorizeUrl({
      authorizationEndpoint: metadata.authorization_endpoint, clientId: client.clientId, redirectUri: listener.redirectUri,
      scopes: requested, state, challenge: pkce.challenge, resource,
    });
    const resolvePassword = () => secretService(db).resolveSecretValue(companyId, secret.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth_regrant.member_login", actorType: "system", actorId: null },
    });
    try {
      out.screens = await driveBrowser({
        chromium, authorizeUrl, loginEmail, resolvePassword, codeArrived: () => arrived !== null,
        timeoutMs: Number(args["browser-timeout-ms"]), redirectOrigin: new URL(listener.redirectUri).origin,
      });
    } catch (error) {
      if (error instanceof RegrantStopError) { out.stoppedAt = error.screen; out.stage = "browser"; }
      throw error;
    }
    const { code } = await codePromise;
    out.stage = "code_received";
    const result = await core.regrantOAuthConnection(db, {
      companyId, connectionId,
      client: { clientId: client.clientId, redirectUri: client.redirectUri, issuer: metadata.issuer ?? issuer, resource, tokenUrl: metadata.token_endpoint },
      requestedScopes: requested,
      requiredScopes: required,
      exchange: () => exchangeAuthorizationCode({
        tokenEndpoint: metadata.token_endpoint, clientId: client.clientId, redirectUri: client.redirectUri,
        code, verifier: pkce.verifier, resource,
      }),
      provenance: args.provenance ?? null,
    }, { secretService });
    out.stage = "committed";
    out.regrant = result;
    out.connectionAfter = await connectionState({ db, sql, companyId, connectionId });
  } finally {
    await listener.close();
  }
}
