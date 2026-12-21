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
// Hermes boards record a finished run as status 'done' or 'completed'; either way the outcome must be 'completed'.
const DONE_REVIEW = `
-- Approvals and rejections are weighed asymmetrically, so that doubt never admits a merge. Only runs by the expected
-- reviewer profile for the exact target (repository, PR, head) count at all.
-- An approval qualifies only when its verdict is exactly the JSON string 'approved', it is the newest run on its own card,
-- that card is a done review assigned to the expected reviewer and linked to a finished card of the expected builder
-- (not itself), and the run itself finished with outcome 'completed'.
-- A run blocks whenever it records a review_outcome other than exactly the string 'approved' (an unknown string, any
-- other JSON type or an explicit JSON null), whatever its card, link, card or run status, and whatever later runs on
-- its card record: an administrative or verdict-less later run never erases a rejection. A run without the
-- review_outcome key neither approves nor blocks.
-- The merge is admitted only if a qualifying approval exists and no blocking run is newer than the newest one, so only
-- a later qualifying approval by the reviewer lifts an earlier rejection.
WITH target AS (
  SELECT run.id, run.task_id, run.status, run.outcome,
    json_type(run.metadata, '$.review_outcome') AS kind, json_extract(run.metadata, '$.review_outcome') AS verdict
  FROM task_runs AS run
  WHERE json_extract(run.metadata, '$.mergeReview.repository') = :repository
    AND json_extract(run.metadata, '$.mergeReview.prNumber') = :prNumber
    AND json_extract(run.metadata, '$.mergeReview.sha') = :sha
    AND run.profile = :reviewer),
approval AS (
  SELECT max(target.id) AS id FROM target JOIN tasks AS review ON review.id = target.task_id
  WHERE target.kind = 'text' AND target.verdict = 'approved'
    AND target.id = (SELECT max(id) FROM task_runs WHERE task_id = review.id)
    AND review.status = 'done' AND review.assignee = :reviewer
    AND target.status IN ('done','completed') AND target.outcome = 'completed'
    AND EXISTS (SELECT 1 FROM task_links AS link JOIN tasks AS builder ON builder.id = link.parent_id
      WHERE link.child_id = review.id AND builder.id <> review.id
        AND builder.status IN ('done','archived') AND builder.assignee IN (:builder, :partner)))
SELECT 1 FROM approval WHERE approval.id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM target WHERE target.id > approval.id AND target.kind IS NOT NULL
    AND NOT (target.kind = 'text' AND target.verdict = 'approved'))`;

/** The protected repository policy opts into the operator's local default board, never a caller-selected path. */
export async function kanbanApproved(c:Context, author:Runtime):Promise<boolean> {
  if (c.repo.merge!.kanban !== true) return false;
  try {
    const file = path.resolve(c.root,'..','kanban.db');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return false;
    const {DatabaseSync} = await import('node:sqlite');
    const db = new DatabaseSync(file,{readOnly:true});
    try {
      db.exec('PRAGMA trusted_schema = OFF');
      const [builder, partner] = BUILDERS[author];
      return db.prepare(DONE_REVIEW).get({repository:c.repo.slug,prNumber:c.request.prNumber!,sha:c.request.sha!,
        reviewer:REVIEWERS[author],builder,partner}) !== undefined;
    } finally { db.close(); }
  } catch { return false; }
}
