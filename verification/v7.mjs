import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const scopedSteps = 'The fictional Groundswell training site is https://groundswell.training.example.';
const unscopedSteps = 'The fictional training home is https://training-home.example.';

async function action(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

async function proposalFor(browser, {question, topic, steps, expectGaps = true}, h) {
  const intake = await h.jiraIntake(browser, question);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  const fields = {
    topic, kind: 'reusable', steps,
    applicability: 'Fictional employees looking up the demo training site.',
    confirmation: 'I saw the fictional training site load in the local replay.',
  };
  for (const [name, value] of Object.entries(fields)) await browser.fillSelector(`${form} [name="${name}"]`, value);
  const result = await action(browser, 'jira-resolve-flag', '/api/jira/resolve', 'resolve and flag the fictional URL evidence', h);
  assert.equal(result.ticket.key, intake.ticket.key);
  assert.equal(result.ticket.status, 'resolved');
  assert.equal(result.proposal.source_key, intake.ticket.key);
  assert.equal(result.proposal.draft.steps, steps);
  assert.equal(result.proposal.active_revision, null);
  if (expectGaps) assert.ok(result.proposal.override_token);
  else {
    assert.deepEqual(result.proposal.evidence_gaps, []);
    assert.ok(!result.proposal.override_token);
  }
  await h.selectProposal(browser, result.proposal.key);
  return result.proposal;
}

async function normalApprovalRejectsGaps(app, proposal) {
  await assert.rejects(request(app.base, '/api/review/approve', { id: proposal.id }), /409/);
}

async function assertPrimaryApproval(browser) {
  const primary = await browser.evaluate(`(() => {
    const button = document.querySelector('[data-testid="proposal-publish"]');
    const preview = document.querySelector('[data-testid="proposal-preview"]');
    return button && preview && button.innerText.trim() === 'Approve and publish' && !button.disabled
      && button.getClientRects().length > 0 && Boolean(button.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`);
  assert.equal(primary, true);
}

async function assertShownGaps(browser, id, gaps) {
  const items = await browser.text(id);
  for (const gap of gaps) {
    const label = gap.code === 'procedure' ? 'Verified steps or fix' : gap.label;
    assert.ok(items.includes(label), `Missing visible field: ${label}`);
    assert.ok(items.includes(gap.detail), `Missing visible detail for ${label}`);
  }
}

async function openConfirmation(browser, proposal) {
  await assertPrimaryApproval(browser);
  const from = browser.records.length;
  await browser.click('proposal-publish');
  await until(() => browser.evaluate('!!document.querySelector("dialog[open]")'), 'the explicit publish-with-gaps dialog');
  assert.ok(await browser.text('publish-with-gaps-dialog'));
  await assertShownGaps(browser, 'publish-with-gaps-evidence', proposal.evidence_gaps);
  assert.ok(!browser.records.slice(from).some(record => ['/api/review/approve', '/api/review/approve-with-gaps'].includes(record.route)));
}

async function confirmOverride(browser, candidate, h) {
  const { proposal } = await action(browser, 'publish-with-gaps-confirm', '/api/review/approve-with-gaps',
    'confirm explicit reviewer approval with gaps', h);
  assert.equal(proposal.id, candidate.id);
  assert.equal(proposal.active_revision, 1);
  assert.equal(proposal.revisions.length, 1);
  assert.equal(proposal.revisions[0].steps, candidate.draft.steps);
  assert.equal(proposal.revisions[0].title, candidate.draft.title);
  assert.deepEqual(proposal.revisions[0].approval_override.evidence_gaps, candidate.evidence_gaps);
  assert.equal(proposal.revisions[0].approved_by, candidate.reviewer);
  assert.ok(Date.parse(proposal.revisions[0].approved_at));
  const audit = proposal.review_history.at(-1);
  assert.equal(audit.action, 'Approved and published with gaps');
  assert.deepEqual(audit.evidence_gaps, candidate.evidence_gaps);
  await until(() => browser.text('proposal-published-with-gaps'), 'visible audit of the explicitly accepted gaps');
  await assertShownGaps(browser, 'proposal-override-gaps', candidate.evidence_gaps);
  return proposal;
}

export async function reviewerOverrideV7(browser, { app, directory }, h) {
  assert.equal((await h.state(app)).tickets.length, 0);
  const original = await proposalFor(browser, {
    question: 'Where can I find Groundswell for donation matching?', topic: 'Groundswell', steps: scopedSteps,
  }, h);
  assert.deepEqual(original.evidence_gaps.map(gap => gap.code), ['procedure']);
  await normalApprovalRejectsGaps(app, original);
  await openConfirmation(browser, original);
  await browser.screenshot(join(directory, 'publish-with-gaps-confirmation.png'));
  const cancelFrom = browser.records.length;
  await browser.click('publish-with-gaps-cancel');
  await until(() => browser.evaluate('!document.querySelector("dialog[open]")'), 'Cancel to close the confirmation');
  assert.ok(!browser.records.slice(cancelFrom).some(record => record.route === '/api/review/approve-with-gaps'));
  const afterCancellation = (await h.state(app)).proposals.find(proposal => proposal.id === original.id);
  assert.equal(afterCancellation.active_revision, null);
  assert.equal(afterCancellation.review_status, 'awaiting_review');
  assert.deepEqual(afterCancellation.draft, original.draft);
  assert.deepEqual(afterCancellation.review_history, original.review_history);
  const unavailable = await h.slack(browser, 'How do I access Groundswell?', false);
  assert.equal(unavailable.answer.model_status, 'completed');
  assert.equal(unavailable.answer.article, null);
  assert.ok(!unavailable.answer.text.includes(scopedSteps));
  h.passed('The top Approve and publish button opens exact gap confirmation, the ordinary endpoint rejects it, and Cancel leaves the draft out of retrieval');

  await h.selectProposal(browser, original.key);
  await browser.click('proposal-edit');
  await browser.fillSelector('form[data-form="proposal-save"] [name="title"]', 'Find the fictional Groundswell training site');
  const changed = (await action(browser, 'proposal-save', '/api/review/edit', 'edit the title after the first confirmation', h)).proposal;
  assert.equal(changed.id, original.id);
  assert.equal(changed.draft.steps, scopedSteps);
  assert.ok(changed.override_token && changed.override_token !== original.override_token);
  await assert.rejects(request(app.base, '/api/review/approve-with-gaps', { id: original.id, override_token: original.override_token }), /409/);
  const stillDraft = (await h.state(app)).proposals.find(proposal => proposal.id === original.id);
  assert.equal(stillDraft.active_revision, null);
  assert.deepEqual(stillDraft.draft, changed.draft);
  h.passed('Editing the draft invalidates the previous confirmation token and a stale direct submission leaves it unpublished');

  await openConfirmation(browser, changed);
  const published = await confirmOverride(browser, changed, h);
  await browser.screenshot(join(directory, 'audited-published-with-gaps.png'));
  await assert.rejects(request(app.base, '/api/review/approve-with-gaps', { id: changed.id, override_token: changed.override_token }), /409/);
  const evidence = published.revisions[0].approval_override.evidence_gaps;
  h.observe('Audited reviewer override', {
    proposal: published.key, revision: 1, approvedBy: published.revisions[0].approved_by,
    acceptedGapCodes: evidence.map(gap => gap.code), steps: published.revisions[0].steps,
  });
  h.passed('Explicit confirmation publishes one revision with the exact draft wording, reviewer, time, and accepted gap, and replay adds no revision');

  const ask = [
    () => h.slack(browser, 'Where do I find the Groundswell donation matching app?'),
    () => h.jira(browser, 'How can I open the Groundswell app?'),
  ];
  const citations = [];
  for (const fresh of ask) {
    const result = await fresh();
    assert.equal(result.answer.kind, 'article');
    assert.equal(result.answer.model_status, 'completed');
    assert.equal(result.answer.text, scopedSteps);
    assert.equal(result.answer.article.key, published.key);
    assert.equal(result.answer.article.revision, 1);
    await h.contains(browser, scopedSteps);
    citations.push(result.answer.article);
  }
  assert.deepEqual(citations[0], citations[1]);
  assert.equal((await h.state(app)).proposals.find(proposal => proposal.id === original.id).revisions.length, 1);
  await browser.screenshot(join(directory, 'jira-exact-overridden-revision.png'));
  h.passed('Fresh real-Qwen Slack and private Jira replies return the exact published URL-only words and cite one revision');

  const missingScope = await proposalFor(browser, {
    question: 'Where is the internal training home?', topic: '', steps: unscopedSteps,
  }, h);
  assert.equal(missingScope.topic, 'unknown');
  assert.ok(missingScope.evidence_gaps.some(gap => gap.code === 'scope'));
  await normalApprovalRejectsGaps(app, missingScope);
  await openConfirmation(browser, missingScope);
  const unscoped = await confirmOverride(browser, missingScope, h);
  assert.equal(unscoped.topic, 'unknown');
  await browser.screenshot(join(directory, 'audited-revision-without-app-scope.png'));
  const noMatch = await h.slack(browser, 'Where can I open the internal training home?');
  assert.equal(noMatch.answer.model_status, 'completed');
  assert.equal(noMatch.answer.article, null);
  assert.ok(!noMatch.answer.text.includes(unscopedSteps));
  h.passed('An explicit override records a revision with missing app scope and keeps it outside Dottie’s matching set');

  const complete = await proposalFor(browser, {
    question: 'How do I open Claude in the demo launcher?', topic: 'Claude', expectGaps: false,
    steps: 'Open the fictional demo launcher.\nSelect Claude.\nVerify the training portal opens.',
  }, h);
  await assertPrimaryApproval(browser);
  const from = browser.records.length;
  const approved = (await action(browser, 'proposal-publish', '/api/review/approve', 'publish the completed evidence directly', h)).proposal;
  assert.equal(approved.id, complete.id);
  assert.equal(approved.active_revision, 1);
  assert.equal(approved.revisions[0].steps, complete.draft.steps);
  assert.ok(!approved.revisions[0].approval_override);
  assert.ok(!browser.records.slice(from).some(record => record.route === '/api/review/approve-with-gaps'));
  assert.equal(await browser.evaluate('!!document.querySelector("dialog[open]")'), false);
  h.passed('The same top Approve and publish button publishes complete evidence through the ordinary endpoint');
}
