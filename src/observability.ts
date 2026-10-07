export const MAX_TRACE_SPANS = 64;

export interface TraceSpan {
  stage: string;
  durationMs: number;
}

export interface TraceMetadata {
  traceId: string;
  totalMs: number;
  spans: TraceSpan[];
  truncated?: boolean;
}

export function elapsedMs(startedAt: number, now = performance.now()): number {
  return Math.max(0, Math.round(now - startedAt));
}

export function boundedTrace(metadata: TraceMetadata): TraceMetadata {
  const spans = metadata.spans.slice(0, MAX_TRACE_SPANS).map((span) => ({
    stage: span.stage.slice(0, 64),
    durationMs: Math.max(0, Math.round(span.durationMs)),
  }));
  return {
    traceId: metadata.traceId.slice(0, 128),
    totalMs: Math.max(0, Math.round(metadata.totalMs)),
    spans,
    ...(metadata.truncated || metadata.spans.length > spans.length ? { truncated: true } : {}),
  };
}
