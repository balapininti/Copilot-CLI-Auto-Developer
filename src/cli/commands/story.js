/**
 * Commands about the story itself and how its work is carried out: acceptance
 * criteria, clarifications, reproducing a defect, slices, and the story's folders.
 */

import fs from 'node:fs';
import path from 'node:path';

import * as git from '../../adapters/bitbucket/git.js';
import { isTestFile } from '../../adapters/review/checks.js';
import { runStages, STAGES } from '../../adapters/testing/runner.js';
import { appendAudit } from '../../core/audit.js';
import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { redactString } from '../../core/redact.js';
import { resolveInside } from '../../core/state-store.js';
import { proposeCriteria, proposeNotADefect, recordClarifications } from '../../workflow/criteria.js';
import { checkPlan, planReviewRequired, planSettings } from '../../workflow/plan.js';
import { repoPathFor } from '../../workflow/repo-path.js';
import { addHistory, loadRun, repoState, updateRun } from '../../workflow/run-store.js';
import { firstOpenSlice, sliceProgress } from '../../workflow/slices.js';
import { repoOf, storyOf } from './integrations.js';

/** @param {string} file @param {string} what */
function readJsonFile(file, what) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the ${what} file as JSON: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
  }
}

/** @type {Record<string, import('../main.js').Command>} */
export const storyCommands = {
  'story criteria': {
    summary: 'Propose acceptance criteria for a story that has none, for the user to approve. Recorded for the work; the ticket is not changed.',
    usage: 'story criteria --story <S-01234> --file <criteria.json> [--approval <id>]',
    run: (ctx) => {
      const { projectId } = ctx.project();
      return proposeCriteria(ctx.workspace, { projectId, storyId: storyOf(ctx), input: readJsonFile(ctx.need('file'), 'criteria'), approvalId: ctx.flags.approval, dryRun: ctx.dryRun });
    },
  },
  'story not-a-defect': {
    summary: 'Propose that a reported defect is the intended behaviour, for the user to agree or not. Then no code is changed; neither is the ticket.',
    usage: 'story not-a-defect --story <D-01234> --file <reason.json> [--approval <id>]',
    run: (ctx) => {
      const { projectId } = ctx.project();
      return proposeNotADefect(ctx.workspace, { projectId, storyId: storyOf(ctx), input: readJsonFile(ctx.need('file'), 'reason'), approvalId: ctx.flags.approval, dryRun: ctx.dryRun });
    },
  },
  'story clarify': {
    summary: 'Record what was unclear about a story and what the user answered, before the plan is written.',
    usage: 'story clarify --story <S-01234> --answers <answers.json> | --notes "what was checked and why nothing is unclear"',
    run: (ctx) => {
      const { projectId } = ctx.project();
      return recordClarifications(ctx.workspace, {
        projectId, storyId: storyOf(ctx), answers: ctx.flags.answers ? readJsonFile(String(ctx.flags.answers), 'answers') : null, nothingUnclear: ctx.flags.notes ?? null, dryRun: ctx.dryRun,
      });
    },
  },

  'test reproduce': {
    summary: 'For a defect: run the new test before the fix and record that it fails, which shows the test catches the problem. Or record why no test can.',
    usage: 'test reproduce --story <D-01234> --repo <name> [--stage unit] | --reason "why it cannot be reproduced by a test"',
    run: async (ctx) => {
      const { projectId, manifest, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const base = run.repos[repo.name]?.baseBranch;
      if (!base) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'No story branch for this repository. Run: autodev repo prepare');
      /** @param {Record<string, unknown>} reproduction */
      const record = async (reproduction) => {
        if (!ctx.dryRun) {
          await updateRun(ctx.workspace, projectId, storyId, (current) => {
            current.reproduction = { repository: repo.name, at: new Date().toISOString(), ...reproduction };
            addHistory(current, 'defect-reproduction', { repo: repo.name, reproduced: reproduction.reproduced });
          });
          await appendAudit(ctx.workspace, projectId, { action: 'defect.reproduction', outcome: reproduction.reproduced ? 'success' : 'info', details: { storyId, repository: repo.name, ...reproduction } });
        }
        return { storyId, repository: repo.name, ...reproduction, next: `autodev next --story ${storyId}` };
      };
      if (ctx.flags.reason) {
        const reason = redactString(String(ctx.flags.reason).replace(/\s+/g, ' ').trim(), { pii: true }).slice(0, 600);
        if (reason.length < 30) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Say in a sentence what was tried and why a test cannot show this defect. The reviewer and the pull request show it.');
        return record({ reproduced: false, reason });
      }
      const diff = await git.diffAgainstBase(repoPath, base);
      const changed = diff.files.map((/** @type {any} */ file) => String(file.path));
      const other = changed.filter((file) => !isTestFile(file));
      if (other.length > 0) {
        throw new AutoDevError(ErrorCodes.CONFLICT, 'The defect is reproduced before it is fixed, and files other than tests are already changed. A failure now would not show that the original code is wrong.', { details: { changedFiles: other.slice(0, 20) } });
      }
      if (changed.length === 0) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'Write the test that shows the defect first. Nothing is changed on the story branch yet.');
      const stage = ctx.flags.stage?.[0] ?? 'unit';
      if (!STAGES.includes(stage) || stage === 'compile' || stage === 'static') throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Use a stage that runs tests: unit, integration, contract, regression or e2e.');
      const result = await runStages({ repoPath, repo, stages: ['compile', stage], required: [stage], timeoutMinutes: manifest.tests.timeoutMinutes });
      const outcome = /** @type {Record<string, any>} */ (result.results.find((entry) => entry.stage === stage));
      const outputTail = outcome.runs?.at(-1)?.outputTail ?? result.results[0]?.runs?.at(-1)?.outputTail ?? null;
      if (outcome.status === 'passed') {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, 'The tests pass on the code that has the defect, so the new test does not show it. Change the test until it fails for the reason the defect describes.', { details: { junit: outcome.junit } });
      }
      if (outcome.status !== 'failed') {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, `The ${stage} stage did not run to a result (${outcome.status}). That does not show the defect.`, { details: { stage: outcome.status, outputTail } });
      }
      const failing = outcome.junit ? outcome.junit.failures + outcome.junit.errors : 0;
      if (failing === 0 && (outcome.junit || result.buildTool === 'maven' || result.buildTool === 'gradle')) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, `The ${stage} stage failed, but no test reported a failure: most likely the new test does not compile. That does not show the defect.`, { details: { outputTail } });
      }
      return record({
        reproduced: true, stage, testFiles: changed.slice(0, 20), failingTests: failing || null,
        note: failing > 0 ? null : 'The stage failed and wrote no test report. Read the output: the failure must be the new test, for the reason the defect describes.', outputTail,
      });
    },
  },

  'plan slice-done': {
    summary: 'Compile and unit-test the repositories of one slice of the plan and record it as built.',
    usage: 'plan slice-done --story <S-01234> --slice <number>',
    run: async (ctx) => {
      const project = ctx.project();
      const { projectId, manifest, dir } = project;
      const storyId = storyOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const slices = sliceProgress(run);
      const slice = slices.find((candidate) => candidate.number === Number(ctx.need('slice')));
      if (!slice) throw new AutoDevError(ErrorCodes.NOT_FOUND, slices.length === 0 ? 'The plan has no "## Slices" section.' : `The plan has slices ${slices.map((entry) => entry.number).join(', ')}.`);
      const finished = (/** @type {string} */ name) => Boolean(run.repos[name]?.released || run.repos[name]?.pr);
      const first = firstOpenSlice(slices, finished);
      if (first && first.number < slice.number) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Slice ${first.number} is not built yet. Slices are built in order.`);
      const plan = planReviewRequired(manifest) ? checkPlan(run, planSettings(manifest)) : { ok: true, blockers: [] };
      if (!plan.ok) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'The plan is not ready to be implemented.', { details: { blockers: plan.blockers } });
      const required = manifest.tests.required.filter((/** @type {string} */ stage) => stage === 'compile' || stage === 'unit');
      const results = [];
      for (const name of slice.repositories.filter((repository) => !finished(repository))) {
        const repo = manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === name);
        if (!repo || !run.repos[name]?.featureBranch) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Slice ${slice.number} names "${name}", which has no story branch. Run: autodev repo prepare --story ${storyId} --repo ${name}`);
        const result = await runStages({ repoPath: repoPathFor(dir, repo, run), repo, stages: ['compile', 'unit'], required, timeoutMinutes: manifest.tests.timeoutMinutes });
        results.push(result);
        if (!result.passed) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Slice ${slice.number} does not build and pass its unit tests in ${name}. Fix it before going on.`, { details: { blockers: result.blockers, results: result.results } });
      }
      if (!ctx.dryRun) {
        await updateRun(ctx.workspace, projectId, storyId, (current) => {
          current.slicesDone = { ...current.slicesDone, [slice.key]: new Date().toISOString() };
          addHistory(current, 'slice-built', { slice: slice.number });
        });
      }
      return { storyId, slice: slice.number, built: true, repositories: results.map((result) => ({ name: result.repository, stages: result.results.map((stage) => `${stage.stage}: ${stage.status}`) })), remaining: slices.filter((candidate) => !candidate.done && candidate.number !== slice.number).map((candidate) => candidate.number), next: `autodev next --story ${storyId}` };
    },
  },

  'repo tidy': {
    summary: 'Remove the story\'s own folder (git worktree) once its pull request exists. The branch and its commits stay; a folder with uncommitted changes is left alone.',
    usage: 'repo tidy --story <S-01234> --repo <name>',
    run: async (ctx) => {
      const { projectId, repo, dir } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const state = loadRun(ctx.workspace, projectId, storyId).repos[repo.name];
      if (!state?.worktree) throw new AutoDevError(ErrorCodes.NOT_FOUND, `"${repo.name}" has no folder of its own for ${storyId}.`);
      if (!state.pr && !state.released) throw new AutoDevError(ErrorCodes.GATE_FAILED, `${storyId} has no pull request for "${repo.name}" yet. Its folder is kept until then.`);
      const folder = resolveInside(dir, state.worktree);
      const removed = await git.removeWorktree({ mainPath: resolveInside(dir, repo.localPath), folder, name: repo.name, dryRun: ctx.dryRun });
      if (!ctx.dryRun) {
        await updateRun(ctx.workspace, projectId, storyId, (current) => {
          // The branch still belongs in a folder of its own if the work is taken up again.
          Object.assign(repoState(current, repo.name), { worktree: null, ownFolder: true });
          addHistory(current, 'worktree-removed', { repo: repo.name });
        });
      }
      return { repository: repo.name, storyId, ...removed };
    },
  },
};
