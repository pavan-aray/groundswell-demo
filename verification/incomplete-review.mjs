import assert from 'node:assert/strict';
import { join } from 'node:path';
import { until } from './chrome.mjs';

const manualFixture = {
  question: 'The fictional Larkspur Editor closes after a test login.',
  steps: 'Open the fictional training settings. Disable the sample plugin and restart the editor.',
  applicability: 'Fictional users with the sample plugin enabled when the editor closes after login.',
  gaps: ['scope', 'confirmation'],
};

const timedFixture = {
  question: 'The fictional Alder Editor is stuck on its test start screen.',
  steps: 'A second attempt reached the same screen in the training exercise.',
  applicability: 'Fictional users whose editor stays on its first start screen.',
  gaps: ['scope', 'procedure', 'confirmation'],
};

async function action(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

async function resolveWithoutFlag(browser, fixture, h) {
  const intake = await h.jiraIntake(browser, fixture.question);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  const values = {
    topic: '', steps: fixture.steps, applicability: fixture.applicability,
    confirmation: '', kind: fixture.kind || 'reusable',
  };
  for (const [name, value] of Object.entries(values)) await browser.fillSelector(`${form} [name="${name}"]`, value);
  const result = await action(browser, 'jira-resolve', '/api/jira/resolve', 'resolve without flagging', h);
  assert.equal(result.ticket.key, intake.ticket.key);
  assert.equal(result.ticket.status, 'resolved');
  assert.equal(result.ticket.flagged, false);
  assert.equal(result.ticket.resolution.topic, 'unknown');
  assert.equal(result.ticket.resolution.confirmation, '');
  assert.equal(result.ticket.resolution.applicability, fixture.applicability);
  assert.equal(result.ticket.resolution.steps, fixture.steps);
  assert.ok(!result.proposal);
  return result.ticket;
}

function assertDraft(state, ticket, fixture, trigger) {
  const found = state.proposals.filter(proposal => proposal.source_key === ticket.key);
  assert.equal(found.length, 1);
  const proposal = found[0];
  assert.equal(proposal.resolution_id, ticket.resolution.id);
  assert.equal(proposal.trigger, trigger);
  assert.equal(proposal.review_status, 'awaiting_review');
  assert.equal(proposal.status, 'draft');
  assert.equal(proposal.publishable, false);
  assert.equal(proposal.active_revision, null);
  assert.deepEqual(proposal.revisions, []);
  assert.equal(proposal.topic, 'unknown');
  assert.equal(proposal.confirmation, '');
  assert.equal(proposal.draft.steps, fixture.steps);
  assert.equal(proposal.draft.applicability, fixture.applicability);
  assert.deepEqual(proposal.evidence_gaps.map(gap => gap.code).sort(), [...fixture.gaps].sort());
  const unchanged = state.tickets.find(item => item.key === ticket.key);
  assert.equal(unchanged.flagged, false);
  assert.deepEqual(unchanged.resolution, ticket.resolution);
  return proposal;
}

function assertReviewCounts(run, {created, alreadyPresent, eligible, inspected, needsEvidence}) {
  assert.equal(run.created, created);
  assert.equal(run.already_present, alreadyPresent);
  assert.equal(run.eligible, eligible);
  assert.equal(run.inspected, inspected);
  assert.equal(run.needs_evidence, needsEvidence);
  assert.equal(run.skipped_by_kind.permission, 1);
  assert.equal(run.skipped_by_kind.routing_only, 1);
  assert.equal(Object.values(run.skipped_by_kind).reduce((sum, value) => sum + value, 0), 2);
}

async function assertVisibleCounts(browser) {
  const expected = ['1 new proposal', '1 needs evidence', '1 one-off permission grant', '1 routing only'];
  await until(async () => {
    const summary = (await browser.text('review-last-run')).toLowerCase();
    return expected.every(value => summary.includes(value));
  }, 'the exact review counts and displayed skip reasons');
}

export async function incompleteReview(browser, { app, directory }, h) {
  assert.equal((await h.state(app)).tickets.length, 0);
  const manual = await resolveWithoutFlag(browser, manualFixture, h);
  const permission = await resolveWithoutFlag(browser, {
    question: 'Grant one-time access to a fictional package mirror.',
    kind: 'permission', steps: 'The fictional administrator granted access for this one ticket.',
    applicability: 'This fictional employee and this one request.',
  }, h);
  const noOp = await resolveWithoutFlag(browser, {
    question: 'Send a fictional beta landing-page request to the demo queue.',
    kind: 'routing_only', steps: 'Moved to the fictional queue. No change was made in the demo app.',
    applicability: 'Fictional queue routing alone.',
  }, h);
  const open = await h.jiraIntake(browser, 'The fictional Cypress Editor is still being investigated.');
  assert.equal(open.ticket.status, 'open');
  assert.equal((await h.state(app)).proposals.length, 0);

  const first = await h.runManualReview(browser);
  assert.equal(first.trigger, 'manual');
  assertReviewCounts(first, {created: 1, alreadyPresent: 0, eligible: 1, inspected: 3, needsEvidence: 1});
  const proposal = assertDraft(await h.state(app), manual, manualFixture, 'manual');
  await h.selectProposal(browser, proposal.key);
  await h.contains(browser, 'App or service');
  await h.contains(browser, 'Employee confirmation');
  await assertVisibleCounts(browser);
  await browser.screenshot(join(directory, 'manual-incomplete-draft.png'));
  h.passed('Manual review queues the unflagged reusable fix with blank app scope and confirmation, and shows counts for skipped one-off and routing-only records');

  const repeated = await h.runManualReview(browser);
  assertReviewCounts(repeated, {created: 0, alreadyPresent: 1, eligible: 1, inspected: 3, needsEvidence: 0});
  assert.equal((await h.state(app)).proposals.length, 1);
  h.passed('Repeating manual review keeps one draft for the original resolved record');

  const timed = await resolveWithoutFlag(browser, timedFixture, h);
  assert.equal((await h.state(app)).proposals.length, 1);
  await h.selectView(browser, 'knowledge');
  await browser.clickSelector('.schedule-details summary');
  const checked = await browser.evaluate("document.querySelector('[data-testid=\"schedule-enabled\"]')?.checked");
  if (!checked) await browser.click('schedule-enabled');
  await browser.fill('schedule-interval', '3');
  await action(browser, 'schedule-save', '/api/review/schedule', 'start the actual local review timer', h);
  const discovered = await until(async () => {
    const read = await h.state(app);
    return read.schedule.last_run?.trigger === 'timer' && read.proposals.some(item => item.source_key === timed.key) && read;
  }, 'the actual timer discovering the second unflagged incomplete fix');
  const tick = discovered.schedule.last_run;
  assertReviewCounts(tick, {created: 1, alreadyPresent: 1, eligible: 2, inspected: 4, needsEvidence: 1});
  const timedProposal = assertDraft(discovered, timed, timedFixture, 'timer');
  assert.equal(discovered.proposals.length, 2);
  await h.selectProposal(browser, timedProposal.key);
  await h.contains(browser, 'Scheduled review');
  await assertVisibleCounts(browser);
  await browser.screenshot(join(directory, 'scheduled-incomplete-draft.png'));
  h.passed('The scheduled job queues a distinct incomplete reusable fix and reports the already present manual proposal');

  const final = await until(async () => {
    const read = await h.state(app);
    return read.schedule.last_run?.trigger === 'timer' && read.schedule.last_run.at !== tick.at && read;
  }, 'a second actual timer tick that keeps the same two proposals');
  assertReviewCounts(final.schedule.last_run, {created: 0, alreadyPresent: 2, eligible: 2, inspected: 4, needsEvidence: 0});
  assertDraft(final, manual, manualFixture, 'manual');
  assertDraft(final, timed, timedFixture, 'timer');
  for (const excluded of [permission, noOp, open.ticket]) {
    assert.ok(!final.proposals.some(item => item.source_key === excluded.key));
  }
  assert.equal(final.proposals.length, 2);
  assert.ok(final.proposals.every(item => !item.active_revision && item.revisions.length === 0));
  assert.ok(final.tickets.every(ticket => (ticket.model_requests || []).length === 0));
  h.observe('Manual and scheduled review counts', {manual:first, repeatedManual:repeated, scheduled:tick, repeatedScheduled:final.schedule.last_run});
  h.passed('Repeated scheduled discovery keeps exactly two drafts, leaves every revision unpublished, and skips still-open and nonreusable records');
}
