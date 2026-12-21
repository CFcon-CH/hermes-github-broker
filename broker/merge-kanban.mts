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
-- A run is decisive only when it is the newest run on its own card (a later run on the same card, whatever it records,
-- supersedes the card's earlier runs), its card is a done review by the expected reviewer and linked to a finished
-- builder card, and it records a verdict for the exact target (repository, PR, head). Rows that are not decisive
-- (unlinked card, another reviewer, no verdict) are ignored. The newest decisive run across all cards decides, and
-- only an approval admits, so a later verdict of any kind on another linked card supersedes an older approval.
SELECT 1 FROM (SELECT json_extract(run.metadata, '$.review_outcome') AS verdict FROM task_runs AS run
  JOIN tasks AS review ON review.id = run.task_id
  WHERE json_extract(run.metadata, '$.mergeReview.repository') = ?
    AND json_extract(run.metadata, '$.mergeReview.prNumber') = ?
    AND json_extract(run.metadata, '$.mergeReview.sha') = ?
    AND run.id = (SELECT max(id) FROM task_runs WHERE task_id = review.id)
    AND review.status = 'done' AND review.assignee = ? AND run.profile = review.assignee
    AND run.status IN ('done','completed') AND run.outcome = 'completed'
    AND json_extract(run.metadata, '$.review_outcome') IS NOT NULL
    AND EXISTS (SELECT 1 FROM task_links AS link JOIN tasks AS builder ON builder.id = link.parent_id
      WHERE link.child_id = review.id AND builder.id <> review.id
        AND builder.status IN ('done','archived') AND builder.assignee IN (?,?))
  ORDER BY run.id DESC LIMIT 1)
WHERE verdict = 'approved'`;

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
      return db.prepare(DONE_REVIEW).get(c.repo.slug,c.request.prNumber!,c.request.sha!,REVIEWERS[author],...BUILDERS[author]) !== undefined;
    } finally { db.close(); }
  } catch { return false; }
}
