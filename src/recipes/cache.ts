import type { RecipeRecord, RecipeSearchQuery } from "./types.js";

interface CacheEntry {
  expiresAt: number;
  value: RecipeRecord[];
}

function cacheKey(query: RecipeSearchQuery): string {
  return JSON.stringify({
    origin: query.origin ?? "",
    pageSignature: query.pageSignature ?? "",
    family: query.family ?? "",
    capability: query.capability ?? "",
    limit: query.limit ?? 10,
  });
}

export class RecipeCache {
  private readonly entries = new Map<string, CacheEntry>();

  public constructor(private readonly ttlMs = 30_000) {}

  public get(query: RecipeSearchQuery): RecipeRecord[] | undefined {
    const key = cacheKey(query);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value.map((recipe) => ({ ...recipe, capabilities: [...recipe.capabilities], steps: [...recipe.steps] }));
  }

  public set(query: RecipeSearchQuery, value: RecipeRecord[]): void {
    this.entries.set(cacheKey(query), {
      expiresAt: Date.now() + this.ttlMs,
      value: value.map((recipe) => ({ ...recipe, capabilities: [...recipe.capabilities], steps: [...recipe.steps] })),
    });
  }

  public clear(): void {
    this.entries.clear();
  }
}
