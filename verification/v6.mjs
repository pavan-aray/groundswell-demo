import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const originalQuestion = 'wheres Groundswell ?';
const revised = {
  steps: 'Open the fictional Groundswell training page from the demo launcher.\nSelect Sample Donations.\nVerify that the sample donation dashboard opens.',
  applicability: 'Fictional employees using the training launcher to find the Groundswell sample donation dashboard.',
  confirmation: 'I opened Sample Donations in the fictional training launcher and confirmed the sample dashboard appeared.',
};

async function action(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

async function slackHandoff(browser, question, h) {
  const slack = await h.slack(browser, question, false);
  const message = slack.thread.messages.find(entry => entry.author === 'employee' && entry.text === question);
  assert.ok(message);
  const selector = `[data-testid="slack-reply"][data-in-reply-to="${message.id}"] [data-testid="slack-handoff"]`;
  const from = browser.records.length;
  await browser.clickSelector(selector);
  return (await h.modelCalls(browser, '/api/slack/handoff', from, 'the original Slack message handoff')).response.ticket;
}

async function createFallbackSource(browser, h) {
  const routed = await slackHandoff(browser, originalQuestion, h);
  await browser.clickSelector('[data-testid="slack-ticket"] a');
  await until(() => browser.evaluate(`location.hash === '#jira/${routed.key}'`), 'the Slack handoff Jira ticket');
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const supplied = {
    topic: 'Groundswell', kind: 'routing_only', steps: process.env.GROUNDSWELL_TEST_ROUTING_PLACEHOLDER || 'inform.example',
    applicability: 'all', confirmation: 'yes',
  };
  for (const [field, value] of Object.entries(supplied)) {
    await browser.fillSelector(`form[data-form="jira-resolve"] [name="${field}"]`, value);
  }
  return (await action(browser, 'jira-resolve-flag', '/api/jira/resolve', 'resolve and flag the Slack handoff', h)).ticket;
}

function fieldValue(browser, id) {
  return browser.evaluate(`document.querySelector('[data-testid="${id}"]')?.value`);
}

function activeTestId(browser) {
  return browser.evaluate('document.activeElement?.dataset?.testid');
}

async function replaceWithKeyboard(browser, id, text) {
  await browser.click(id);
  assert.equal(await activeTestId(browser), id);
  await browser.pressKey('a', {control: true});
  await browser.insertText(text);
  assert.equal(await fieldValue(browser, id), text);
}

async function openEvidence(browser, ticket, proposal, h, expectedFocus = 'jira-evidence-steps') {
  await h.selectProposal(browser, proposal.key);
  await browser.click('proposal-add-evidence');
  await until(() => browser.evaluate(`location.hash === '#jira/${ticket.key}/evidence'`), 'the original Slack handoff evidence view');
  await until(async () => (await activeTestId(browser)) === expectedFocus, `keyboard focus to move to ${expectedFocus}`);
  const editable = await browser.evaluate(`(() => {
    const form = document.querySelector('[data-testid="jira-evidence-form"]');
    const input = form?.querySelector('[data-testid="${expectedFocus}"]');
    if (!input || input.disabled || input.readOnly) return false;
    const bounds = input.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    return bounds.width > 0 && bounds.height > 0 && hit === input;
  })()`);
  assert.equal(editable, true, 'The focused evidence field must be visible and hit-testable');
}

async function normalApprovalNeedsEvidence(browser, app, proposal) {
  assert.ok(await browser.evaluate(`(() => {
    const button = document.querySelector('[data-testid="proposal-publish"]');
    return !!(button?.getClientRects().length && !button.disabled && button.textContent.trim() === 'Approve and publish');
  })()`));
  assert.ok(await browser.text('proposal-approval-reason'));
  await assert.rejects(request(app.base, '/api/review/approve', {id: proposal.id}), /409/);
}

async function selectReusableWithKeyboard(browser) {
  assert.equal(await activeTestId(browser), 'jira-evidence-kind');
  await browser.pressKey('Home');
  assert.equal(await fieldValue(browser, 'jira-evidence-kind'), 'reusable');
}

export async function slackEvidenceV6(browser, { app, directory, usesEvidenceClone }, h) {
  const original = usesEvidenceClone
    ? (await h.state(app)).tickets.find(ticket => ticket.question === originalQuestion)
    : await createFallbackSource(browser, h);
  assert.equal(original.question, originalQuestion);
  assert.equal(original.origin, 'slack');
  assert.equal(original.status, 'resolved');
  assert.equal(original.resolution.kind, 'routing_only');
  assert.equal(original.resolution.applicability, 'all');
  assert.equal(original.resolution.confirmation, 'yes');
  const initial = (await h.state(app)).proposals.find(proposal => proposal.source_key === original.key);
  assert.ok(initial);
  assert.equal(initial.active_revision, null);
  await h.selectProposal(browser, initial.key);
  await normalApprovalNeedsEvidence(browser, app, initial);
  await openEvidence(browser, original, initial, h);
  assert.equal(await fieldValue(browser, 'jira-evidence-steps'), original.resolution.steps);
  assert.equal(await fieldValue(browser, 'jira-evidence-kind'), 'routing_only');
  assert.equal(await fieldValue(browser, 'jira-evidence-applicability'), 'all');
  assert.equal(await fieldValue(browser, 'jira-evidence-confirmation'), 'yes');
  await browser.screenshot(join(directory, 'slack-handoff-evidence-editor.png'));
  h.passed('Add missing evidence opens, scrolls to, and focuses the populated editable fields of the resolved Slack ticket');

  await replaceWithKeyboard(browser, 'jira-evidence-steps', revised.steps);
  await replaceWithKeyboard(browser, 'jira-evidence-applicability', revised.applicability);
  await replaceWithKeyboard(browser, 'jira-evidence-confirmation', revised.confirmation);
  const stillRouting = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'resubmit steps while retaining Routing only', h);
  assert.equal(stillRouting.proposal.id, initial.id);
  assert.equal(stillRouting.ticket.resolution.kind, 'routing_only');
  assert.equal(stillRouting.ticket.resolution.steps, revised.steps);
  assert.equal(stillRouting.proposal.active_revision, null);
  assert.ok(stillRouting.proposal.evidence_gaps.some(gap => gap.code === 'kind'));
  await h.selectProposal(browser, initial.key);
  await normalApprovalNeedsEvidence(browser, app, initial);
  h.passed('Real pointer and keyboard input saves verified steps on the original proposal while Routing only still blocks approval');

  await openEvidence(browser, original, initial, h, 'jira-evidence-kind');
  await selectReusableWithKeyboard(browser);
  await browser.screenshot(join(directory, 'slack-evidence-reusable-directions.png'));
  const revisedProposal = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'resubmit Reusable directions', h);
  assert.equal(revisedProposal.proposal.id, initial.id);
  assert.equal(revisedProposal.ticket.key, original.key);
  assert.equal(revisedProposal.ticket.status, 'resolved');
  assert.equal(revisedProposal.ticket.owner, original.owner);
  assert.deepEqual(revisedProposal.ticket.history, original.history);
  assert.equal(revisedProposal.ticket.resolution.id, original.resolution.id);
  assert.equal(revisedProposal.ticket.resolution.kind, 'reusable');
  assert.equal(revisedProposal.proposal.draft.steps, revised.steps);
  assert.equal(revisedProposal.proposal.draft.applicability, revised.applicability);
  assert.equal(revisedProposal.proposal.confirmation, revised.confirmation);
  assert.equal(revisedProposal.proposal.active_revision, null);
  assert.deepEqual(revisedProposal.proposal.evidence_gaps, []);
  assert.ok(revisedProposal.ticket.resolution_history.some(entry => entry.steps === original.resolution.steps && entry.kind === 'routing_only'));
  assert.equal((await h.state(app)).proposals.filter(proposal => proposal.source_key === original.key).length, 1);
  await until(() => browser.evaluate(`location.hash === '#knowledge/${initial.key}'`), 'the same proposal in Knowledge review');
  assert.equal(await browser.evaluate("document.querySelector('[data-testid=\"proposal-publish\"]')?.disabled"), false);
  h.observe('Resolved Slack evidence source', {
    source: usesEvidenceClone ? 'isolated copy of the reported case' : 'isolated recreated case',
    question: originalQuestion, ticket: original.key, proposal: initial.key,
    verifiedSteps: revisedProposal.ticket.resolution.steps, formerResolution: original.resolution.kind,
    updatedResolution: revisedProposal.ticket.resolution.kind,
  });
  h.passed('Keyboard selection of Reusable directions resubmits the same proposal and preserves the ticket, original resolution, and assignment history');
}

function sameTicket(before, after) {
  for (const key of ['key', 'owner', 'status', 'history', 'replies', 'jira_response']) assert.deepEqual(after[key], before[key], key);
}

async function checkbox(browser, h) {
  await h.selectView(browser, 'jira');
  await until(() => browser.evaluate("Boolean(document.querySelector('[data-testid=\"jira-auto-dottie\"]'))"), 'the automatic Jira setting');
  return browser.evaluate("document.querySelector('[data-testid=\"jira-auto-dottie\"]').checked");
}

export async function jiraAutomationV6(browser, control, h) {
  const { directory, modelPort } = control;
  let chats = 0;
  let release;
  const firstRequest = new Promise(resolve => { release = resolve; });
  const proxy = await h.forwardOllama(modelPort, async () => {
    chats++;
    if (chats === 1) await firstRequest;
  });
  try {
    assert.equal((await h.state(control.app)).jira_settings.auto_dottie, true);
    assert.equal(await checkbox(browser, h), true);
    const original = await h.jiraIntake(browser, 'Where can I find Groundswell?', { fromEmpty: true, automatic: true });
    assert.equal(original.ticket.owner, 'Jira Intake');
    assert.equal(original.ticket.status, 'open');
    assert.equal(original.ticket.suggestion, null);
    assert.equal(original.ticket.model_requests.length, 0);
    const progress = await until(() => browser.text('jira-auto-progress'), 'a visible automatic Dottie progress panel');
    assert.match(progress, /automatic|consult|checking|progress|working/i);
    await until(() => chats === 1, 'one queued chat call');
    const duplicate = await request(control.app.base, '/api/jira/create', JSON.parse(original.record.request));
    assert.equal(duplicate.ticket.key, original.ticket.key);
    assert.equal((await h.state(control.app)).tickets.length, 1);
    await browser.screenshot(join(directory, 'jira-automatic-progress.png'));
    release();

    const finished = await until(async () => {
      const ticket = (await h.state(control.app)).tickets.find(item => item.key === original.ticket.key);
      return ticket?.dottie_automation?.status === 'completed' && ticket;
    }, 'automatic Dottie completion', 38_000);
    assert.equal(chats, 1);
    assert.equal(finished.model_requests.length, 1);
    assert.equal(finished.suggestion.model_status, 'completed');
    assert.equal(finished.suggestion.consultation_mode, 'automatic');
    assert.match(finished.suggestion.consulted_by, /^jira intake$/i);
    assert.equal(finished.suggestion.match_status, 'no_published_article');
    sameTicket(original.ticket, finished);
    h.inference('Automatic Jira consultation', original.ticket.question, finished.suggestion);
    await until(async () => /private/i.test(await browser.text('jira-suggestion')), 'the completed private Dottie comparison');
    await browser.screenshot(join(directory, 'jira-automatic-completed-private.png'));
    h.passed('Default-on Jira intake shows progress, performs one real queued consultation, and dedupes repeated creation with owner and replies unchanged');

    await action(browser, 'jira-auto-dottie', '/api/jira/settings', 'disable automatic Jira consultation', h);
    assert.equal((await h.state(control.app)).jira_settings.auto_dottie, false);
    await control.restart();
    await browser.navigate(`${control.app.base}/?opt-out-restart=1#jira`);
    assert.equal(await checkbox(browser, h), false);
    const manual = await h.jiraIntake(browser, 'How do I open Groundswell?');
    assert.equal(chats, 1);
    assert.ok(!manual.ticket.dottie_automation);
    assert.equal(await browser.text('jira-suggestion'), '');
    await browser.screenshot(join(directory, 'jira-manual-opt-out.png'));
    const consulted = await h.jiraUse(browser, manual);
    assert.equal(chats, 2);
    assert.equal(consulted.ticket.model_requests.length, 1);
    assert.equal(consulted.answer.consultation_mode, 'manual');
    sameTicket(manual.ticket, consulted.ticket);
    await request(control.app.base, '/api/reset', {});
    assert.equal((await h.state(control.app)).jira_settings.auto_dottie, false);
    await browser.navigate(`${control.app.base}/?opt-out-reset=1#jira`);
    assert.equal(await checkbox(browser, h), false);
    h.passed('Opt-out survives restart and reset, and manual intake stays model-free until one private Use Dottie request');

    await action(browser, 'jira-auto-dottie', '/api/jira/settings', 'enable Jira automation again', h);
    assert.equal((await h.state(control.app)).jira_settings.auto_dottie, true);
    const beforeSlack = chats;
    const handoff = await slackHandoff(browser, 'How do I access Groundswell?', h);
    assert.equal(chats, beforeSlack + 1);
    assert.equal(handoff.origin, 'slack');
    assert.ok(!handoff.dottie_automation);
    assert.equal(handoff.suggestion, null);
    assert.deepEqual(handoff.model_requests, []);
    assert.deepEqual(handoff.replies, []);
    h.observe('Counted Ollama chat calls', {automatic: 1, manual: 1, slack: 1, duplicates: 0, slackHandoff: 0, total: chats});
    h.passed('With automation enabled, Slack sends one chat call and its Jira handoff starts no second consultation');
  } finally {
    release();
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
}
