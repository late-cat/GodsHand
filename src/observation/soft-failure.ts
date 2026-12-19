/**
 * An answer that arrives as "200 OK" while its content says the opposite. The browser shows no
 * error, and a page that forgets to check tells the user everything went well.
 */
export function saysItFailed(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const answer = body as Record<string, unknown>;
  const words = (value: unknown): string | undefined => {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
    if (typeof value === "object" && value !== null) {
      const inner = value as Record<string, unknown>;
      for (const key of ["message", "detail", "error", "description", "reason", "title", "code"]) if (typeof inner[key] === "string" && inner[key]) return (inner[key] as string).slice(0, 200);
      try { return JSON.stringify(value).slice(0, 200); } catch { return "an error"; }
    }
    return undefined;
  };
  // GraphQL answers 200 whatever happened, and lists what went wrong.
  if (Array.isArray(answer.errors) && answer.errors.length > 0) return words(answer.errors[0]) ?? "errors";
  const refused = answer.success === false || answer.ok === false || answer.succeeded === false
    || (typeof answer.status === "string" && /^(error|fail(ed|ure)?)$/i.test(answer.status));
  const error = answer.error !== undefined && answer.error !== null && answer.error !== false && answer.error !== "" && answer.error !== 0
    && !(typeof answer.error === "object" && Object.keys(answer.error as object).length === 0);
  if (!refused && !error) return undefined;
  // An answer that also carries what was asked for only mentions an error in passing.
  if (!refused && (answer.data !== undefined && answer.data !== null || answer.result !== undefined && answer.result !== null)) return undefined;
  return (error ? words(answer.error) : undefined) ?? words(answer.message) ?? words(answer.reason) ?? "it says it did not succeed";
}

export function readJson(text: string | undefined): unknown {
  if (!text || text.length > 20_000 || !/^\s*\{/.test(text)) return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}
