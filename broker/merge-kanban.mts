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
// The newest run recorded for the exact target (repository, PR, head) decides across every review card, so a later
// verdict on another card supersedes an older approval; the run must also still be the newest run on its own card.
const DONE_REVIEW = `WITH target AS (SELECT * FROM task_runs
  WHERE json_extract(metadata, '$.mergeReview.repository') = ?
    AND json_extract(metadata, '$.mergeReview.prNumber') = ?
    AND json_extract(metadata, '$.mergeReview.sha') = ?)
SELECT 1 FROM target AS run
JOIN tasks AS review ON review.id = run.task_id
JOIN task_links AS link ON link.child_id = review.id
JOIN tasks AS builder ON builder.id = link.parent_id
WHERE run.id = (SELECT max(id) FROM target) AND run.id = (SELECT max(id) FROM task_runs WHERE task_id = review.id)
  AND review.status = 'done' AND review.assignee = ? AND run.profile = review.assignee
  AND run.status IN ('done','completed') AND run.outcome = 'completed'
  AND builder.id <> review.id AND builder.status IN ('done','archived') AND builder.assignee IN (?,?)
  AND json_extract(run.metadata, '$.review_outcome') = 'approved' LIMIT 1`;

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
