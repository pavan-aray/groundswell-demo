import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const question = 'I need access to Thinkbug';
const policy = 'The fictional IT team does not provide access to Thinkbug.';
const applicability = 'Fictional employees requesting access to Thinkbug in the local walkthrough.';
const basis = 'The fictional app owner confirmed this boundary in the demo policy memo.';

async function action(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

function assertNoArticle(result) {
  assert.equal(result.answer.model_status, 'completed');
  assert.equal(result.answer.article, null);
  assert.ok(!result.answer.text.includes(policy));
}

function assertNoGuideRow(ticket) {
  assert.equal(ticket.routing.source, 'snapshot');
  assert.equal(ticket.routing.status, 'missing');
  assert.equal(ticket.routing.reason_code, 'service_not_found');
  assert.equal(ticket.routing.rule, null);
  assert.equal(ticket.owner, 'Demo Service Desk');
}

export async function supportPolicy(browser, { app, directory }, h) {
  const initial = await h.state(app);
  assert.deepEqual(initial.proposals, []);
  assert.deepEqual(initial.tickets, []);

  const first = await h.slack(browser, question, false);
  assertNoArticle(first);
  const fromHandoff = browser.records.length;
  await browser.click('slack-handoff');
  const handoff = (await h.modelCalls(browser, '/api/slack/handoff', fromHandoff, 'the pre-publication routing lookup')).response.ticket;
  assertNoGuideRow(handoff);
  const jiraBefore = await h.jira(browser, question);
  assertNoArticle(jiraBefore);
  assert.deepEqual(jiraBefore.ticket.replies, []);
  h.passed('A fresh unfamiliar request has no article in Slack or private Jira and the guide lookup finds no matching routing row');

  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  const values = {kind: 'support_policy', topic: 'Thinkbug', steps: policy, applicability};
  for (const [name, value] of Object.entries(values)) await browser.fillSelector(`${form} [name="${name}"]`, value);
  const flagged = await action(browser, 'jira-resolve-flag', '/api/jira/resolve', 'record a local support-policy draft', h);
  const proposal = flagged.proposal;
  assert.equal(flagged.ticket.key, jiraBefore.ticket.key);
  assert.equal(flagged.ticket.resolution.kind, 'support_policy');
  assert.equal(flagged.ticket.resolution.steps, policy);
  assert.equal(flagged.ticket.resolution.confirmation, '');
  assert.equal(proposal.topic, 'thinkbug');
  assert.equal(proposal.active_revision, null);
  assert.deepEqual(proposal.evidence_gaps.map(gap => gap.code), ['policy_basis']);
  await h.selectProposal(browser, proposal.key);
  await assert.rejects(request(app.base, '/api/review/approve', {id:proposal.id}), /409/);
  await browser.screenshot(join(directory, 'thinkbug-policy-basis-gap.png'));
  h.passed('A declarative support policy needs only its verified policy basis, with no invented employee confirmation or procedural steps');

  await browser.click('proposal-add-evidence');
  await until(() => browser.evaluate(`location.hash === '#jira/${flagged.ticket.key}/evidence'`), 'the linked policy evidence editor');
  await browser.fill('jira-evidence-policy_basis', basis);
  const resubmitted = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'save the fictional app owner’s policy basis', h);
  assert.equal(resubmitted.proposal.id, proposal.id);
  assert.equal(resubmitted.ticket.resolution.policy_basis, basis);
  assert.equal(resubmitted.ticket.resolution.confirmation, '');
  assert.equal(resubmitted.proposal.draft.steps, policy);
  assert.deepEqual(resubmitted.proposal.evidence_gaps, []);
  assert.equal(resubmitted.proposal.active_revision, null);
  const pending = await h.slack(browser, 'Can I get access to Thinkbug?');
  assertNoArticle(pending);
  h.passed('Submitting the policy basis updates the original proposal and keeps its exact wording out of retrieval pending approval');

  await h.selectProposal(browser, proposal.key);
  await until(async () => (await browser.text('proposal-policy-basis')).includes(basis), 'reviewer visibility of the recorded policy basis');
  const approved = (await action(browser, 'proposal-publish', '/api/review/approve', 'publish the verified fictional policy normally', h)).proposal;
  assert.equal(approved.id, proposal.id);
  assert.equal(approved.kind, 'support_policy');
  assert.equal(approved.active_revision, 1);
  assert.equal(approved.revisions[0].steps, policy);
  assert.equal(approved.revisions[0].kind, 'support_policy');
  assert.equal(approved.revisions[0].policy_basis, basis);
  assert.ok(!approved.revisions[0].approval_override);

  const slackAfter = await h.slack(browser, question);
  await h.contains(browser, policy);
  await browser.screenshot(join(directory, 'thinkbug-policy-approved-in-slack.png'));
  const jiraAfter = await h.jira(browser, 'Can IT help me get Thinkbug access?');
  await h.contains(browser, policy);
  await browser.screenshot(join(directory, 'thinkbug-policy-approved-in-private-jira.png'));
  for (const answer of [slackAfter.answer, jiraAfter.answer]) {
    assert.equal(answer.kind, 'article');
    assert.equal(answer.model_status, 'completed');
    assert.equal(answer.text, policy);
    assert.equal(answer.article.key, approved.key);
    assert.equal(answer.article.revision, 1);
  }
  assert.deepEqual(slackAfter.answer.article, jiraAfter.answer.article);
  assert.deepEqual(jiraAfter.ticket.replies, []);
  h.passed('Normal approval lets fresh Slack and private Jira Qwen requests return the same exact support-policy revision');

  const afterRoute = (await request(app.base, '/api/jira/assign', {key:jiraAfter.ticket.key})).ticket;
  assert.equal(afterRoute.key, jiraAfter.ticket.key);
  assert.equal(afterRoute.status, 'open');
  assertNoGuideRow(afterRoute);
  const final = (await h.state(app)).proposals.find(item => item.id === proposal.id);
  assert.equal(final.revisions.length, 1);
  h.observe('Fictional support-policy learning', {
    before: {slack: first.answer.text, jira: jiraBefore.answer.text, route: handoff.routing.reason_code},
    after: {slack: slackAfter.answer.text, jira: jiraAfter.answer.text, article: slackAfter.answer.article,
      route: afterRoute.routing.reason_code},
  });
  h.passed('Publishing knowledge creates no synthetic routing row; a later real guide lookup still falls back to the local service desk');
}

export async function convertPolicyDraft(browser, { app, directory }, h) {
  const intake = await h.jiraIntake(browser, question);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  const values = {kind: 'reusable', topic: 'Thinkbug', steps: policy, applicability, confirmation: ''};
  for (const [name, value] of Object.entries(values)) await browser.fillSelector(`${form} [name="${name}"]`, value);
  const original = await action(browser, 'jira-resolve-flag', '/api/jira/resolve', 'record the policy as an incomplete reusable draft', h);
  assert.equal(original.ticket.key, intake.ticket.key);
  assert.equal(original.ticket.resolution.kind, 'reusable');
  assert.deepEqual(original.proposal.evidence_gaps.map(gap => gap.code).sort(), ['confirmation', 'procedure']);
  await h.selectProposal(browser, original.proposal.key);
  await browser.click('proposal-add-evidence');
  await until(() => browser.evaluate(`location.hash === '#jira/${intake.ticket.key}/evidence'`), 'the original draft evidence editor');

  const field = id => browser.evaluate(`(() => {
    const input=document.querySelector('[data-testid="${id}"]');
    return input && {visible:input.getClientRects().length>0,disabled:input.disabled,value:input.value};
  })()`);
  assert.deepEqual(await field('jira-evidence-confirmation'), {visible:true,disabled:false,value:''});
  await browser.fill('jira-evidence-kind', 'support_policy');
  await until(async () => (await field('jira-evidence-policy_basis'))?.visible, 'the support policy basis field');
  assert.deepEqual(await field('jira-evidence-policy_basis'), {visible:true,disabled:false,value:''});
  assert.deepEqual(await field('jira-evidence-confirmation'), {visible:false,disabled:true,value:''});
  assert.equal((await field('jira-evidence-steps')).value, policy);
  assert.equal((await field('jira-evidence-applicability')).value, applicability);
  await browser.fill('jira-evidence-policy_basis', basis);
  await browser.screenshot(join(directory, 'convert-existing-draft-to-support-policy.png'));

  const converted = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'resubmit the same draft as a support policy', h);
  assert.equal(converted.ticket.key, intake.ticket.key);
  assert.equal(converted.ticket.resolution.id, original.ticket.resolution.id);
  assert.equal(converted.ticket.resolution.kind, 'support_policy');
  assert.equal(converted.ticket.resolution.policy_basis, basis);
  assert.equal(converted.ticket.resolution.confirmation, '');
  assert.ok(converted.ticket.resolution_history.some(entry => entry.id === original.ticket.resolution.id && entry.kind === 'reusable' && entry.steps === policy));
  assert.deepEqual(converted.ticket.history, original.ticket.history);
  assert.equal(converted.proposal.id, original.proposal.id);
  assert.equal(converted.proposal.draft.steps, policy);
  assert.deepEqual(converted.proposal.evidence_gaps, []);
  assert.equal(converted.proposal.active_revision, null);
  assert.equal((await h.state(app)).proposals.length, 1);
  assert.deepEqual(converted.ticket.model_requests, []);
  h.passed('Converting an existing draft reveals policy basis, hides employee confirmation, and preserves the proposal and resolution history without publishing');
}
