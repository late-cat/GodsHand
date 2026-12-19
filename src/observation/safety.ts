/**
 * A look at how well the page the user is on protects its visitors and its owner. It only reads:
 * the page as it was served, its own scripts and its own headers. Nothing is tried out or sent.
 */
export interface SafetyFinding { level: "serious" | "worth fixing" | "minor"; what: string; fix: string }

const KEYS: Array<{ name: string; pattern: RegExp; level: SafetyFinding["level"]; fix: string }> = [
  { name: "a Stripe secret key", pattern: /\b[sr]k_live_[0-9a-zA-Z]{16,}/, level: "serious", fix: "Revoke it in the Stripe dashboard now, and keep secret keys on the server only" },
  { name: "an AWS access key", pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/, level: "serious", fix: "Deactivate it in AWS now; the browser must never hold AWS keys" },
  { name: "an Anthropic or OpenAI API key", pattern: /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{24,}/, level: "serious", fix: "Revoke it, and call the AI service from your server, not from the page" },
  { name: "a GitHub token", pattern: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/, level: "serious", fix: "Revoke it on GitHub now" },
  { name: "a Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{20,}/, level: "serious", fix: "Revoke it in Slack now" },
  { name: "a private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, level: "serious", fix: "Replace the key pair; a private key must never reach a browser" },
  { name: "a database address with its password", pattern: /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis):\/\/[^\s:/"']+:[^\s@/"']{3,}@/, level: "serious", fix: "Change that password, and connect to the database from the server only" },
  { name: "a password written into the code", pattern: /\b(password|passwd|secret|api_?secret)\s*[:=]\s*["'][^"'\s]{6,}["']/i, level: "worth fixing", fix: "Check whether it is real. Anything in the page's code can be read by every visitor" },
];

const OLD_LIBRARIES: Array<{ name: string; pattern: RegExp; safeFrom: [number, number, number] }> = [
  { name: "jQuery", pattern: /jquery[-.@/]v?(\d+)\.(\d+)\.(\d+)|jQuery (?:JavaScript Library )?v(\d+)\.(\d+)\.(\d+)/i, safeFrom: [3, 5, 0] },
  { name: "Bootstrap", pattern: /bootstrap[-.@/]v?(\d+)\.(\d+)\.(\d+)|Bootstrap v(\d+)\.(\d+)\.(\d+)/i, safeFrom: [4, 3, 1] },
  { name: "AngularJS", pattern: /angular(?:js)?[-.@/]v?(1)\.(\d+)\.(\d+)|AngularJS v(1)\.(\d+)\.(\d+)/i, safeFrom: [2, 0, 0] },
  { name: "Lodash", pattern: /lodash[-.@/]v?(\d+)\.(\d+)\.(\d+)/i, safeFrom: [4, 17, 21] },
];

const hide = (secret: string): string => `${secret.slice(0, 6)}…`;

/** A token whose own content says it is the all-powerful one: Supabase's service_role key opens every table. */
function serviceRole(text: string): boolean {
  for (const [token] of text.matchAll(/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g)) {
    try { if (/"role"\s*:\s*"service_role"/.test(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")))) return true; } catch { /* Not that kind of token. */ }
  }
  return false;
}

export function secretsIn(text: string, where: string): SafetyFinding[] {
  const found: SafetyFinding[] = [];
  for (const { name, pattern, level, fix } of KEYS) {
    const match = pattern.exec(text);
    // Words like "password: 'password'" in a form's own code are not secrets.
    if (!match || /example|placeholder|your[-_ ]|xxxx|\*\*\*\*|changeme/i.test(match[0])) continue;
    found.push({ level, what: `${where} contains what looks like ${name} (${hide(match[0])})`, fix });
  }
  if (serviceRole(text)) found.push({ level: "serious", what: `${where} contains a Supabase service_role key, which opens every table whatever the rules say`, fix: "Replace it in the Supabase dashboard now, and use the anon key in the page" });
  return found;
}

export function oldLibraries(text: string): SafetyFinding[] {
  const found: SafetyFinding[] = [];
  for (const { name, pattern, safeFrom } of OLD_LIBRARIES) {
    const match = pattern.exec(text);
    if (!match) continue;
    const version = match.slice(1).filter((part) => part !== undefined).map(Number) as [number, number, number];
    const older = version[0] !== safeFrom[0] ? version[0] < safeFrom[0] : version[1] !== safeFrom[1] ? version[1] < safeFrom[1] : version[2] < safeFrom[2];
    if (older) found.push({ level: "worth fixing", what: `${name} ${version.join(".")} is in use, and versions before ${safeFrom.join(".")} have known security holes`, fix: `Update ${name}` });
  }
  return found;
}

export function headerFindings(headers: Record<string, string>, https: boolean): SafetyFinding[] {
  const found: SafetyFinding[] = [];
  const policy = headers["content-security-policy"] ?? "";
  if (!policy) found.push({ level: "worth fixing", what: "No Content-Security-Policy header: if someone gets a script into the page, nothing holds it back", fix: "Send a Content-Security-Policy that names where scripts may come from" });
  else if (/script-src[^;]*'unsafe-inline'/.test(policy) && !/nonce-|sha256-/.test(policy)) found.push({ level: "minor", what: "The Content-Security-Policy allows inline scripts, which removes most of its protection", fix: "Use nonces or hashes instead of 'unsafe-inline'" });
  if (!headers["x-frame-options"] && !/frame-ancestors/.test(policy)) found.push({ level: "worth fixing", what: "The page can be shown inside another site's frame, where a visitor can be tricked into clicking", fix: "Send X-Frame-Options: DENY, or frame-ancestors in the Content-Security-Policy" });
  if (https && !headers["strict-transport-security"]) found.push({ level: "worth fixing", what: "No Strict-Transport-Security header: a first visit can be pulled down to plain http", fix: "Send Strict-Transport-Security: max-age=31536000" });
  if (headers["x-content-type-options"]?.toLowerCase() !== "nosniff") found.push({ level: "minor", what: "No X-Content-Type-Options: nosniff header", fix: "Send X-Content-Type-Options: nosniff" });
  if (headers["access-control-allow-origin"] === "*" && headers["access-control-allow-credentials"] === "true") found.push({ level: "serious", what: "Any website may read this page's answers with the visitor's sign-in (Access-Control-Allow-Origin: * with credentials)", fix: "Name the sites that may ask, instead of *" });
  const shown = [headers["x-powered-by"], /\d/.test(headers.server ?? "") ? headers.server : undefined].filter(Boolean);
  if (shown.length) found.push({ level: "minor", what: `The server says what it runs on (${shown.join(", ").slice(0, 80)}), which helps someone look up its known holes`, fix: "Switch these headers off" });
  return found;
}

/** Everything that can be seen from inside the page. Scripts are read as they were served, up to a limit. */
export async function lookAtPage(): Promise<{ findings: SafetyFinding[]; looked: string[] }> {
  const findings: SafetyFinding[] = [];
  const looked: string[] = [];
  const https = location.protocol === "https:";
  const stop = AbortSignal.timeout(5_000);

  try {
    const response = await fetch(location.href, { method: "GET", credentials: "include", cache: "no-store", signal: stop });
    void response.body?.cancel();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
    findings.push(...headerFindings(headers, https));
    looked.push("headers");
  } catch { /* A page that cannot be asked again is judged without its headers. */ }

  findings.push(...secretsIn(document.documentElement.outerHTML.slice(0, 2_000_000), "The page's HTML"));
  const scripts = [...document.scripts].map((script) => script.src).filter((src) => { try { return new URL(src).origin === location.origin; } catch { return false; } }).slice(0, 25);
  let names = [...document.scripts].map((script) => script.src).join("\n");
  await Promise.all(scripts.map(async (src) => {
    try {
      const response = await fetch(src, { credentials: "omit", cache: "force-cache", signal: stop });
      if (Number(response.headers.get("content-length") ?? 0) > 3_000_000) { void response.body?.cancel(); return; }
      const code = (await response.text()).slice(0, 3_000_000);
      names += `\n${code.slice(0, 400)}`;
      findings.push(...secretsIn(code, `The script ${new URL(src).pathname.slice(0, 80)}`));
    } catch { /* One script less is looked at. */ }
  }));
  looked.push(`${scripts.length + 1} scripts`);
  findings.push(...oldLibraries(names));

  for (const form of document.forms) {
    if (!form.querySelector("input[type=password]")) continue;
    let action: URL;
    try { action = new URL(form.getAttribute("action") || location.href, location.href); } catch { continue; }
    // A form without an address of its own is sent by the page's code, which decides how: that cannot be judged by looking.
    const sentByBrowser = /^(?!#|javascript:)\S/i.test(form.getAttribute("action") ?? "");
    if (sentByBrowser && (form.method || "get").toLowerCase() === "get") findings.push({ level: "serious", what: "A form puts the password into the address, where it stays in the history and in server logs", fix: 'Give the form method="post"' });
    if (https && sentByBrowser && action.protocol === "http:") findings.push({ level: "serious", what: `A form sends the password without encryption, to ${action.origin}`, fix: "Send it to an https address" });
  }
  if (https && document.querySelector('script[src^="http:"], iframe[src^="http:"]')) findings.push({ level: "worth fixing", what: "The page loads a script or a frame over plain http, which someone on the network can replace", fix: "Load everything over https" });
  if (!https && !/^(localhost|127\.|\[::1\])|\.localhost$/.test(location.hostname) && document.querySelector("input[type=password]")) findings.push({ level: "serious", what: "The page asks for a password over plain http, so anyone on the network can read it", fix: "Serve the site over https" });
  looked.push("forms");

  for (const [name, store] of [["localStorage", localStorage], ["sessionStorage", sessionStorage]] as const) {
    try {
      const key = Object.keys(store).find((item) => /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\./.test(store.getItem(item) ?? ""));
      if (key) findings.push({ level: "minor", what: `A sign-in token is kept in ${name} ("${key.slice(0, 40)}"), where every script on the page can read it`, fix: "Fine for many apps; for money or private data, keep it in an HttpOnly cookie instead" });
    } catch { /* Storage is switched off. */ }
  }
  looked.push("storage");
  return { findings, looked };
}

/** What a list of cookies says about itself. Only cookies that look like a sign-in are judged. */
export function cookieFindings(cookies: Array<{ name: string; httpOnly?: boolean; secure?: boolean; sameSite?: string; session?: boolean }>, https: boolean): SafetyFinding[] {
  const found: SafetyFinding[] = [];
  for (const cookie of cookies.filter(({ name }) => /sess|sid\b|auth|token|jwt|login|remember|connect\.sid|csrf/i.test(name)).slice(0, 8)) {
    const name = cookie.name.slice(0, 40);
    if (!cookie.httpOnly && !/csrf|xsrf/i.test(name)) found.push({ level: "worth fixing", what: `The cookie "${name}" can be read by scripts, so one bad script on the page could take over the sign-in`, fix: "Set it with HttpOnly" });
    if (https && !cookie.secure) found.push({ level: "worth fixing", what: `The cookie "${name}" is also sent over plain http`, fix: "Set it with Secure" });
    if (!cookie.sameSite) found.push({ level: "minor", what: `The cookie "${name}" has no SameSite setting`, fix: "Set SameSite=Lax, or Strict where that works" });
  }
  return found;
}

const NAMES = /^(pass(word)?(_?hash)?|passwd|pwd|password_?digest|secret|api_?key|access_?token|refresh_?token|private_?key|ssn|card_?number|cvv|otp|totp_?secret|salt|reset_?token)$/i;
/** Names of fields that an answer hands to the browser and that sound like they should stay on the server. */
export function privateFields(value: unknown, depth = 0, found = new Set<string>()): string[] {
  if (depth > 5 || typeof value !== "object" || value === null) return [...found];
  for (const item of Array.isArray(value) ? value.slice(0, 5) : [value as Record<string, unknown>]) {
    if (typeof item !== "object" || item === null) continue;
    for (const [name, inner] of Object.entries(item as Record<string, unknown>).slice(0, 60)) {
      if (NAMES.test(name) && inner !== null && inner !== "" && inner !== undefined) found.add(name);
      else privateFields(inner, depth + 1, found);
    }
  }
  return [...found];
}

const PRIVATE_PATH = /\b(users?|accounts?|orders?|admin|profiles?|me|customers?|invoices?|payments?|messages?|settings|billing|carts?|baskets?|addresses|cards?|wallets?)\b/i;
const PRIVATE_FIELD = /^(e-?mail|phone|mobile|address|street|birth\w*|dob|salary|balance|iban|card\w*|orders?|invoices?|user_?id|customer_?id|full_?name|first_?name|last_?name)$/i;

function fieldNames(value: unknown, depth = 0, found = new Set<string>()): Set<string> {
  if (depth > 4 || typeof value !== "object" || value === null) return found;
  for (const item of Array.isArray(value) ? value.slice(0, 3) : [value as Record<string, unknown>]) {
    if (typeof item !== "object" || item === null) continue;
    for (const [name, inner] of Object.entries(item as Record<string, unknown>).slice(0, 40)) { found.add(name); fieldNames(inner, depth + 1, found); }
  }
  return found;
}

/**
 * Asks again for what the page itself asked for while signed in, this time without the sign-in.
 * An answer that still comes is readable by anyone who knows the address. Only GET, only the same
 * addresses, and only the names of fields leave the page, never their content.
 */
export async function openWithoutSignIn(urls: string[]): Promise<SafetyFinding[]> {
  const stop = AbortSignal.timeout(6_000);
  const found: SafetyFinding[] = [];
  await Promise.all(urls.slice(0, 8).map(async (address) => {
    try {
      const url = new URL(address, location.href);
      if (url.origin !== location.origin) return;
      const response = await fetch(url, { credentials: "omit", cache: "no-store", headers: { accept: "application/json" }, signal: stop });
      if (response.status !== 200 || !/json/i.test(response.headers.get("content-type") ?? "") || Number(response.headers.get("content-length") ?? 0) > 500_000) { void response.body?.cancel(); return; }
      const body = JSON.parse((await response.text()).slice(0, 500_000)) as unknown;
      // An empty answer gives nothing away.
      if (typeof body !== "object" || body === null || (Array.isArray(body) ? body.length : Object.keys(body).length) === 0) return;
      const names = [...fieldNames(body)];
      const secret = privateFields(Object.fromEntries(names.map((name) => [name, 1])));
      const personal = names.filter((name) => PRIVATE_FIELD.test(name));
      const sensitive = secret.length > 0 || personal.length > 0 || PRIVATE_PATH.test(url.pathname);
      found.push(sensitive
        ? { level: "serious", what: `GET ${url.pathname.slice(0, 100)} answers without a sign-in${[...secret, ...personal].length ? `, with fields such as ${[...secret, ...personal].slice(0, 4).map((name) => `"${name}"`).join(", ")}` : ""}. Anyone who knows the address can read it`, fix: "Check the sign-in on the server for this address. Hiding the page is not enough" }
        : { level: "minor", what: `GET ${url.pathname.slice(0, 100)} answers without a sign-in`, fix: "Fine if this is meant to be public. If not, check the sign-in on the server" });
    } catch { /* An address that cannot be asked is not judged. */ }
  }));
  return found;
}

/** Belongs to one user rather than to everyone: it names one thing by its number, or it is about an account. */
const ONE_THING = /\/(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24})(\/|$)|[?&](id|user|uid|account|order)[\w]*=/i;

/**
 * Signed in as a second user: asks for what a first user was given. An answer that comes means the
 * server hands one user's things to another. Only GET, and only names of fields leave the page.
 */
export async function givenToAnotherToo(urls: string[], ownNow: string[]): Promise<SafetyFinding[]> {
  const stop = AbortSignal.timeout(6_000);
  const mine = new Set(ownNow.map((url) => { try { return new URL(url, location.href).pathname; } catch { return url; } }));
  const found: SafetyFinding[] = [];
  await Promise.all(urls.slice(0, 12).map(async (address) => {
    try {
      const url = new URL(address, location.href);
      // What this account's own page also asks for is shared by design, or its own.
      if (url.origin !== location.origin || mine.has(url.pathname) || !(ONE_THING.test(url.pathname + url.search) || PRIVATE_PATH.test(url.pathname))) return;
      const response = await fetch(url, { credentials: "include", cache: "no-store", headers: { accept: "application/json" }, signal: stop });
      if (response.status !== 200 || !/json/i.test(response.headers.get("content-type") ?? "") || Number(response.headers.get("content-length") ?? 0) > 500_000) { void response.body?.cancel(); return; }
      const body = JSON.parse((await response.text()).slice(0, 500_000)) as unknown;
      if (typeof body !== "object" || body === null || (Array.isArray(body) ? body.length : Object.keys(body).length) === 0) return;
      const names = [...fieldNames(body)].slice(0, 5);
      found.push({ level: ONE_THING.test(url.pathname + url.search) ? "serious" : "worth fixing", what: `GET ${(url.pathname + url.search).slice(0, 100)} was given to the first account, and this second account gets it too${names.length ? ` (fields: ${names.map((name) => `"${name}"`).join(", ")})` : ""}. One user may be able to read another's data`, fix: "On the server, check that what is asked for belongs to whoever asks, not only that someone is signed in" });
    } catch { /* An address that cannot be asked is not judged. */ }
  }));
  return found;
}

const ORDER = { serious: 0, "worth fixing": 1, minor: 2 } as const;
export function sortFindings(findings: SafetyFinding[]): SafetyFinding[] {
  const seen = new Set<string>();
  return findings.filter(({ what }) => !seen.has(what) && seen.add(what)).sort((a, b) => ORDER[a.level] - ORDER[b.level]).slice(0, 30);
}
