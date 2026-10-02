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
