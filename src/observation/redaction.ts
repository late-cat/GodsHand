const SENSITIVE_NAME_PATTERN = /(password|passcode|secret|token|api[_ -]?key|auth|otp|one[- ]?time|cvv|cvc|security code|credit|debit|card number|ssn|social security|private key|seed phrase)/i;
const SENSITIVE_INPUT_TYPES = new Set(["password", "hidden", "file"]);

export function isSensitiveElement(element: Element): boolean {
  if (element.matches("input, textarea, select")) {
    const input = element as HTMLInputElement;
    if (SENSITIVE_INPUT_TYPES.has(input.type.toLowerCase())) {
      return true;
    }
  }

  const descriptor = [
    element.getAttribute("name"),
    element.getAttribute("id"),
    element.getAttribute("aria-label"),
    element.getAttribute("placeholder"),
    element.getAttribute("autocomplete"),
  ]
    .filter(Boolean)
    .join(" ");
  return SENSITIVE_NAME_PATTERN.test(descriptor);
}

export function redactValue(value: string, sensitive: boolean, limit = 256): string | undefined {
  if (sensitive) {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.slice(0, limit);
}

export function redactText(value: string, limit = 240): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

const SECRET_KEY = /(pass(word|code)?|secret|token|api[_-]?key|auth|session|signature|otp|code|credential)/i;
const SECRET_VALUES = [
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /\b(?:gh[pousr]_|github_pat_|sk-|sk_live_|sk_test_|rk_live_|xox[abprs]-|AKIA|AIza)[\w-]{12,}/g,
  /\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi,
];

/** Error text and response bodies reach the model, so strip credentials they happen to carry. */
export function redactSecrets(value: string): string {
  let result = value;
  for (const pattern of SECRET_VALUES) result = result.replace(pattern, (_match, scheme: unknown) => (typeof scheme === "string" ? `${scheme} [redacted]` : "[redacted]"));
  return result.replace(/("(?:[^"\\]*(?:password|passcode|secret|token|api_?key|authorization|credential)[^"\\]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"');
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) if (SECRET_KEY.test(key)) url.searchParams.set(key, "redacted");
    if (SECRET_KEY.test(url.hash)) url.hash = "#redacted";
    return redactSecrets(url.href).slice(0, 500);
  } catch {
    return redactSecrets(value).slice(0, 500);
  }
}
