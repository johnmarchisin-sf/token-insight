// Cheap prompt clustering: normalize + character-trigram Jaccard similarity,
// single-pass greedy assignment to cluster representatives.
//
// Goal: find recurring "shapes" of requests so we can recommend turning them
// into reusable skills/commands. Tuned for recall over precision — we'd rather
// surface a noisy cluster the user can eyeball than miss a real pattern.

import { Session, PromptCluster } from './types.js';
import { clusterIdFor } from './cluster-id.js';

export interface ClusterOptions {
  /** Jaccard similarity above which a prompt joins an existing cluster. */
  similarity?: number;
  /** Minimum cluster size to keep in output. */
  minSize?: number;
  /** Cap on number of clusters returned, sorted by cost. */
  topN?: number;
  /** Drop prompts shorter than this many chars after normalization. */
  minPromptChars?: number;
  /** Drop prompts longer than this many chars (long pastes are not patterns). */
  maxPromptChars?: number;
}

const DEFAULTS: Required<ClusterOptions> = {
  similarity: 0.4,
  minSize: 2,
  topN: 25,
  minPromptChars: 12,
  maxPromptChars: 600,
};

interface PromptRecord {
  text: string;
  normalized: string;
  trigrams: Set<string>;
  workspace: string;
  sessionId: string;
  timestamp: Date;
  cost: number;
  tokens: number;
}

interface ClusterAccum {
  rep: PromptRecord;
  members: PromptRecord[];
  totalCost: number;
  totalTokens: number;
  workspaces: Set<string>;
  sessionIds: Set<string>;
}

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function clusterPrompts(sessions: Session[], opts: ClusterOptions = {}): PromptCluster[] {
  const o = { ...DEFAULTS, ...opts };
  const records = collectPrompts(sessions, o);

  // Sort longest-first so cluster representatives tend to be the more specific
  // wording, and shorter variants get pulled into the cluster.
  records.sort((a, b) => b.normalized.length - a.normalized.length);

  const clusters: ClusterAccum[] = [];
  for (const r of records) {
    let best: ClusterAccum | null = null;
    let bestSim = 0;
    for (const c of clusters) {
      const sim = jaccard(r.trigrams, c.rep.trigrams);
      if (sim > bestSim) {
        bestSim = sim;
        best = c;
      }
    }
    if (best && bestSim >= o.similarity) {
      best.members.push(r);
      best.totalCost += r.cost;
      best.totalTokens += r.tokens;
      best.workspaces.add(r.workspace);
      best.sessionIds.add(r.sessionId);
    } else {
      clusters.push({
        rep: r,
        members: [r],
        totalCost: r.cost,
        totalTokens: r.tokens,
        workspaces: new Set([r.workspace]),
        sessionIds: new Set([r.sessionId]),
      });
    }
  }

  const cutoff = Date.now() - RECENT_WINDOW_MS;
  return clusters
    .filter((c) => c.members.length >= o.minSize)
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, o.topN)
    .map<PromptCluster>((c) => {
      let recentSize = 0;
      let recentTokens = 0;
      for (const m of c.members) {
        if (m.timestamp.getTime() >= cutoff) {
          recentSize += 1;
          recentTokens += m.tokens;
        }
      }
      return {
        id: clusterIdFor(c.rep.normalized),
        representative: c.rep.text,
        size: c.members.length,
        totalTokens: c.totalTokens,
        totalCost: c.totalCost,
        workspaces: [...c.workspaces].sort(),
        examplePrompts: c.members.slice(0, 5).map((m) => m.text),
        trigrams: [...c.rep.trigrams],
        recentSize,
        recentTokens,
        sessionIds: [...c.sessionIds],
      };
    });
}

function collectPrompts(sessions: Session[], o: Required<ClusterOptions>): PromptRecord[] {
  const out: PromptRecord[] = [];
  for (const s of sessions) {
    // Build a turn-cost lookup: attribute the immediate next assistant turn's
    // cost back to the user prompt that triggered it.
    for (let i = 0; i < s.turns.length; i++) {
      const t = s.turns[i];
      if (t.role !== 'user' || t.isSidechain) continue;
      if (!t.promptText) continue;
      if (isSystemInjectedPrompt(t.promptText)) continue;
      const normalized = normalize(t.promptText);
      if (normalized.length < o.minPromptChars) continue;
      if (normalized.length > o.maxPromptChars) continue;

      // Find the cost of all assistant/tool turns up to the next user turn.
      let cost = 0;
      let tokens = 0;
      for (let j = i + 1; j < s.turns.length; j++) {
        const next = s.turns[j];
        if (next.role === 'user') break;
        cost += next.cost;
        tokens +=
          next.inputTokens +
          next.outputTokens +
          next.cacheWriteTokens +
          next.cacheReadTokens;
      }

      out.push({
        text: t.promptText.slice(0, 800),
        normalized,
        trigrams: trigramsOf(normalized),
        workspace: s.workspaceName,
        sessionId: s.sessionId,
        timestamp: t.ts,
        cost,
        tokens,
      });
    }
  }
  return out;
}

// Drops prompts that are system-injected XML wrappers (slash-command echoes,
// task-notification payloads, bash-input wrappers, command-stdout dumps) or
// pure slash commands with no real intent text. These aren't authored requests
// — they're harness plumbing — so clustering them produces nonsense recs like
// "turn /compact into a skill."
export function isSystemInjectedPrompt(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  // Image-attachment metadata wrappers Claude Code injects when the user pastes
  // a screenshot — never authored intent.
  if (/^\[Image:\s/i.test(trimmed)) return true;
  // Prompts that LEAD with an IDE/system tag are auto-generated context, even
  // if the closing tag is missing or pushed out by truncation. Treat them as
  // injected regardless of trailing content — the user didn't write them.
  if (/^<(ide_opened_file|ide_selection|ide-opened-file|ide-selection|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|system-reminder)\b/i.test(trimmed)) {
    return true;
  }
  // Strip known wrapper tags and their contents, then see if anything is left.
  const stripped = trimmed
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '')
    .replace(/<task-id>[\s\S]*?<\/task-id>/gi, '')
    .replace(/<tool-use-id>[\s\S]*?<\/tool-use-id>/gi, '')
    .replace(/<output-file>[\s\S]*?<\/output-file>/gi, '')
    .replace(/<bash-input>[\s\S]*?<\/bash-input>/gi, '')
    .replace(/<bash-stdout>[\s\S]*?<\/bash-stdout>/gi, '')
    .replace(/<bash-stderr>[\s\S]*?<\/bash-stderr>/gi, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '')
    .replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    // IDE-context wrappers (file-opened, file-selection notifications).
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, '')
    .replace(/<ide-opened-file>[\s\S]*?<\/ide-opened-file>/gi, '')
    .replace(/<ide-selection>[\s\S]*?<\/ide-selection>/gi, '')
    .trim();
  if (stripped.length === 0) return true;
  // Pure slash command (e.g. "/compact", "/clear") — built-ins, not skill work.
  if (/^\/[a-z][\w:-]*\s*$/i.test(stripped)) return true;
  return false;
}

export function normalize(s: string): string {
  return s
    .toLowerCase()
    // Strip fenced code blocks entirely — they're not part of the request shape.
    .replace(/```[\s\S]*?```/g, ' ')
    // Strip inline code.
    .replace(/`[^`]*`/g, ' ')
    // Strip URLs and file paths (often unique to the request, hurt clustering).
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\w./-]*\/[\w./-]+/g, ' ')
    // Strip numbers (often unique IDs / line numbers).
    .replace(/\d+/g, ' ')
    // Collapse non-letters.
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function trigramsOf(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length < 3) {
    out.add(s);
    return out;
  }
  for (let i = 0; i <= s.length - 3; i++) {
    out.add(s.slice(i, i + 3));
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
