import fs from 'node:fs';
import path from 'node:path';
import type { Runtime } from './contract.mts';
import type { Context } from './operations.mts';

const BUILDERS:Record<Runtime,readonly [string,string]> = {
  claude:['claude-engineering','claude-engineering'],
  codex:['codex-engineering-qa','codex-engineering-qa'],
  qwen:['basalt-local','omlx-local'],
};
const REVIEWERS:Record<Runtime,string> = {
  claude:'codex-engineering-qa', codex:'claude-engineering', qwen:'claude-engineering',
};
/** The board's say on a merge: an admitting approval, a blocking verdict, or no evidence either way. */
export type KanbanVerdict = 'approved' | 'veto' | 'none';
// Hermes boards record a finished run as status 'done' or 'completed'; either way the outcome must be 'completed'.
const NEWEST_REVIEW = `
-- Only runs by the expected reviewer profile for the exact target (repository, PR, head) that record a review_outcome
-- key count; the newest of them alone decides, and doubt never admits a merge:
-- - A verdict other than exactly the JSON string 'approved' (an unknown string, any other JSON type or an explicit
--   JSON null) vetoes, whatever its card, card status, link or run status. A later run without the review_outcome key, such
--   as an administrative one on the rejecting card, is no candidate and never erases the rejection; only a newer
--   verdict by the reviewer replaces it.
-- - An approval admits only when it is the newest run on its own card, that card is a done review assigned to the
--   expected reviewer and linked to a finished card of the expected builder (not itself), and the run itself finished
--   with outcome 'completed'. An approval that fails any of these vetoes as well: neither an older approval nor the
--   GitHub reviews stand in for it, so a stale newest approval cannot lift an earlier rejection.
-- - Only without any candidate does the board have no evidence (no row, 'none').
-- Follow-up: runs are ordered by their id, i.e. when the run was created, not when its verdict was recorded; with
-- overlapping reviews of the same target the two orders can differ.
WITH candidate AS (
  SELECT run.id, run.task_id, run.status, run.outcome,
    json_type(run.metadata, '$.review_outcome') AS kind, json_extract(run.metadata, '$.review_outcome') AS verdict
  FROM task_runs AS run
  WHERE json_extract(run.metadata, '$.mergeReview.repository') = :repository
    AND json_extract(run.metadata, '$.mergeReview.prNumber') = :prNumber
    AND json_extract(run.metadata, '$.mergeReview.sha') = :sha
    AND run.profile = :reviewer
    AND json_type(run.metadata, '$.review_outcome') IS NOT NULL
  ORDER BY run.id DESC LIMIT 1)
SELECT CASE
  WHEN candidate.kind = 'text' AND candidate.verdict = 'approved'
    AND candidate.id = (SELECT max(id) FROM task_runs WHERE task_id = candidate.task_id)
    AND candidate.status IN ('done','completed') AND candidate.outcome = 'completed'
    AND EXISTS (SELECT 1 FROM tasks AS review WHERE review.id = candidate.task_id
      AND review.status = 'done' AND review.assignee = :reviewer
      AND EXISTS (SELECT 1 FROM task_links AS link JOIN tasks AS builder ON builder.id = link.parent_id
        WHERE link.child_id = review.id AND builder.id <> review.id
          AND builder.status IN ('done','archived') AND builder.assignee IN (:builder, :partner)))
  THEN 'approved' ELSE 'veto' END AS decision
FROM candidate`;

/**
 * The protected repository policy opts into the operator's local default board, never a caller-selected path. Once opted
 * in, the board fails closed: a missing or irregular board file, an open, query or JSON error is a veto, and only a
 * successful query without any candidate run is no evidence ('none').
 */
export async function kanbanVerdict(c:Context, author:Runtime):Promise<KanbanVerdict> {
  if (c.repo.merge!.kanban !== true) return 'none';
  try {
    const file = path.resolve(c.root,'..','kanban.db');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return 'veto';
    const {DatabaseSync} = await import('node:sqlite');
    const db = new DatabaseSync(file,{readOnly:true});
    try {
      db.exec('PRAGMA trusted_schema = OFF');
      const [builder, partner] = BUILDERS[author];
      const row = db.prepare(NEWEST_REVIEW).get({repository:c.repo.slug,prNumber:c.request.prNumber!,sha:c.request.sha!,
        reviewer:REVIEWERS[author],builder,partner}) as {decision:'approved'|'veto'}|undefined;
      return row?.decision ?? 'none';
    } finally { db.close(); }
  } catch { return 'veto'; }
}
