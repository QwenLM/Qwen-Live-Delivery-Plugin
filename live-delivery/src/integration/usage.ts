/** Best-effort transcript token estimates at hook boundaries, never billing data. */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicJson } from '../shared/json.js';
import type { DeliveryScope } from '../delivery/context.js';
import { getActiveId, readState, sessionDir } from '../delivery/state.js';

type Counts = { input: number; output: number; cacheRead: number; cacheCreate: number };
export type UsageDecoder = (
  record: any,
) =>
  | { kind: 'cumulative'; counts: Counts }
  | { kind: 'message'; id: string; counts: Counts }
  | undefined;
export type CdUsage = Counts & {
  scanOffset: number;
  path: string;
  ts: number;
  seen: Record<string, Counts>;
  previous?: Counts;
};
const zero = (): Counts => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
const keys = ['input', 'output', 'cacheRead', 'cacheCreate'] as const;
function usageFile(workspaceDir: string, id: string): string {
  return path.join(sessionDir(workspaceDir, id), 'usage.json');
}
export function readUsage(workspaceDir: string, id: string): CdUsage | null {
  try {
    return JSON.parse(readFileSync(usageFile(workspaceDir, id), 'utf8')) as CdUsage;
  } catch {
    return null;
  }
}

// Keep only the current JSONL record across reads. Decode after finding the
// newline so a multi-byte character can straddle two buffers.
function* transcriptLines(fd: number, start: number, end: number) {
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - start));
  const parts: Buffer[] = [];
  let pos = start;
  while (pos < end) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - pos), pos);
    if (!count) return;
    const bytes = buffer.subarray(0, count);
    let from = 0;
    for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, from)) {
      const tail = bytes.subarray(from, nl);
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts.length = 0;
      from = nl + 1;
      yield { text: line.toString('utf8'), next: pos + from };
    }
    if (from < count) parts.push(Buffer.from(bytes.subarray(from)));
    pos += count;
  }
}

// Claude may repeat a message's usage across content blocks; keep the greatest
// observed counts for each message ID. Codex emits cumulative token_count
// records, sometimes repeatedly; add only their deltas. Exclude pre-task turns.
export function updateUsageFromTranscript(
  cfg: DeliveryScope,
  transcriptPath: string | undefined,
  decode: UsageDecoder,
): void {
  if (!transcriptPath) return;
  const id = getActiveId(cfg.workspaceDir, cfg.sessionKey);
  const state = id && readState(cfg.workspaceDir, id);
  if (!id || !state) return;
  let fd: number | undefined;
  try {
    const size = statSync(transcriptPath).size;
    let cur = readUsage(cfg.workspaceDir, id);
    if (!cur || cur.path !== transcriptPath || size < cur.scanOffset) {
      cur = { ...zero(), scanOffset: 0, path: transcriptPath, ts: 0, seen: {} };
    }
    if (size <= cur.scanOffset) return;
    fd = openSync(transcriptPath, 'r');
    const start = cur.scanOffset;
    for (const { text, next } of transcriptLines(fd, start, size)) {
      cur.scanOffset = next;
      try {
        const rec = JSON.parse(text);
        const ts = Date.parse(rec.timestamp);
        if (!Number.isFinite(ts)) continue;
        const sample = decode(rec);
        if (!sample) continue;
        const counts = sample.counts;
        if (sample.kind === 'cumulative') {
          if (ts >= state.startedTs)
            for (const key of keys)
              cur[key] += Math.max(0, counts[key] - (cur.previous?.[key] ?? 0));
          cur.previous = counts;
        } else if (ts >= state.startedTs) {
          const prior = cur.seen[sample.id] ?? zero();
          for (const key of keys) {
            counts[key] = Math.max(counts[key], prior[key]);
            cur[key] += counts[key] - prior[key];
          }
          cur.seen[sample.id] = counts;
        }
      } catch {
        /* Ignore malformed/unsupported records. */
      }
    }
    if (cur.scanOffset === start) return;
    cur.ts = Date.now();
    atomicJson(usageFile(cfg.workspaceDir, id), cur);
  } catch {
    /* Optional meter must never interfere with Stop or task routing. */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
