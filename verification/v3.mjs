import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const supportedClockQuestions = [
  'what’s the time now?', 'whats the time now', 'what\nthe time now?', 'got the time?',
];

async function expectedIacContact() {
  if (process.env.GROUNDSWELL_TEST_IAC_CONTACT) return process.env.GROUNDSWELL_TEST_IAC_CONTACT;
  const input = new URL('../routing-data/sheet-rows.json', import.meta.url);
  const { rows } = JSON.parse(await readFile(input, 'utf8'));
  const rule = rows.find(row => row[0]?.toLowerCase() === 'iac support');
  const email = rule?.[3]?.match(/[\w.+-]+@[\w.-]+\.[a-z]+/i)?.[0];
  assert.ok(email, 'IAC verification requires the local guide export or GROUNDSWELL_TEST_IAC_CONTACT');
  return email;
}

async function clickPost(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

async function chooseTicket(browser, key, h) {
  await h.selectView(browser, 'jira');
  const link = `[data-testid="jira-ticket"][href="#jira/${key}"]`;
  const selected = () => browser.evaluate(`document.querySelector(${JSON.stringify(link)})?.getAttribute('aria-current') === 'true'`);
  if (!await selected()) {
    await browser.clickSelector(link);
    await until(selected, `the selected ticket ${key} to render`);
  }
}

function checkClock(answer) {
  assert.equal(answer.kind, 'info');
  assert.equal(answer.intent, 'current_time');
  assert.equal(answer.article, null);
  assert.ok(['direct', 'qwen'].includes(answer.recognition));
  const clock = answer.text.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
  assert.ok(clock, answer.text);
  const [, hours, mins, period] = clock;
  const reported = (period ? Number(hours) % 12 + (period.toLowerCase() === 'pm' ? 12 : 0) : Number(hours)) * 60 + Number(mins);
  const now = new Date();
  const difference = Math.abs(now.getHours() * 60 + now.getMinutes() - reported);
  assert.ok(Math.min(difference, 1440 - difference) <= 2, answer.text);
  if (answer.recognition === 'direct') {
    assert.equal(answer.model_status, 'not_needed');
    assert.equal(answer.elapsed_ms, null);
  } else {
    assert.equal(answer.model_status, 'completed');
    assert.equal(answer.model, 'qwen3:1.7b');
  }
}

function replySelector(thread, question) {
  const employee = thread.messages.find(message => message.author === 'employee' && message.text === question);
  assert.ok(employee, `Employee message missing for ${question}`);
  return `[data-testid="slack-reply"][data-in-reply-to="${employee.id}"]`;
}

async function clockDiagnostics(browser, selector, recognition, capture) {
  await browser.clickSelector(`${selector} [data-testid="slack-diagnostics"]`);
  const handling = await until(() => browser.text('diagnostic-handling'), 'how the clock request was recognized');
  assert.match(handling, recognition === 'direct' ? /direct|local app|without.*model/i : /qwen|model/i);
  if (capture) await browser.screenshot(capture);
  await browser.clickSelector('dialog [data-action="modal-close"]');
}

export async function routingAndClock(browser, { directory }, h) {
  const iacContact = await expectedIacContact();
  const recognitions = [];
  for (const [index, question] of supportedClockQuestions.entries()) {
    const result = await h.slack(browser, question, index !== 0);
    checkClock(result.answer);
    const selector = replySelector(result.thread, question);
    assert.equal(await browser.evaluate(`!!document.querySelector(${JSON.stringify(`${selector} [data-testid="slack-handoff"]`)})`), false);
    const method = result.answer.recognition;
    const capture = recognitions.includes(method) ? undefined : join(directory, `clock-${method}.png`);
    await clockDiagnostics(browser, selector, method, capture);
    recognitions.push(method);
  }
  assert.ok(recognitions.includes('direct') && recognitions.includes('qwen'));
  h.passed(`All four clock phrases show actual local device time with honest diagnostics (${recognitions.join(', ')})`);

  const supportPhrase = 'my time tracking app won’t open';
  const timeTracking = await h.slack(browser, supportPhrase);
  assert.equal(timeTracking.answer.intent, 'blocked');
  assert.equal(timeTracking.answer.kind, 'handoff');
  assert.equal(timeTracking.answer.model_status, 'completed');
  assert.equal(timeTracking.answer.attempted_step, supportPhrase);
  h.passed('A clock-like IT failure goes to local Qwen and preserves the blocked step');

  const handoffCases = [
    {type: 'support', sideQuestion: 'what’s the time now?', recognition: 'direct', capture: 'iac-support'},
    {type: 'access', sideQuestion: 'whats the time now', recognition: 'direct', capture: 'iac-access-direct'},
    {type: 'access', sideQuestion: 'got the time?', recognition: 'qwen', capture: 'iac-access'},
  ];
  const ticketKeys = new Set();
  for (const {type, sideQuestion, recognition, capture} of handoffCases) {
    const check = type === 'support';
    const question = `i need IAC ${type}`;
    const initial = await h.slack(browser, question);
    assert.equal(initial.answer.article, null);
    const selector = replySelector(initial.thread, question);
    const text = await browser.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText || ''`);
    assert.match(text, /iac/i);
    if (check) {
      assert.ok(text.includes(iacContact));
    } else {
      assert.match(text, /provisioning.*(?:blank|missing|not (?:listed|specified|recorded|named)|no owner)|(?:no|blank|missing) (?:access approver|provisioning owner)/i);
      assert.doesNotMatch(text, /@/);
    }
    await browser.screenshot(join(directory, `${capture}.png`));

    const side = await h.slack(browser, sideQuestion, false);
    checkClock(side.answer);
    assert.equal(side.answer.recognition, recognition);
    assert.equal(side.thread.id, initial.thread.id);
    const from = browser.records.length;
    await browser.clickSelector(`${selector} [data-testid="slack-handoff"]`);
    const handoff = await h.modelCalls(browser, '/api/slack/handoff', from, `the original IAC ${type} handoff`);
    const { ticket } = handoff.response;
    assert.ok(!ticketKeys.has(ticket.key));
    ticketKeys.add(ticket.key);
    assert.equal(ticket.question, question);
    assert.equal(ticket.latest_question, question);
    assert.match(ticket.application, /iac/i);
    assert.ok(ticket.slack_context.includes(question));
    assert.ok(!ticket.slack_context.includes(sideQuestion));
    assert.equal(ticket.routing.status, 'contact_only');
    assert.equal(ticket.routing.owner, null);
    assert.equal(ticket.routing.source, 'snapshot');
    assert.match(ticket.routing.source_label, /v1003/);
    assert.match(ticket.routing.rule.service, /iac/i);
    assert.equal(ticket.routing.contact.provisioning_owner_missing, true);
    if (check) {
      assert.equal(ticket.routing.contact.address, iacContact);
      assert.equal(ticket.routing.contact.purpose, 'support');
    }
    assert.equal(ticket.owner, 'Demo Service Desk');
    await browser.clickSelector('[data-testid="slack-ticket"] a');
    await h.contains(browser, question);
    assert.doesNotMatch(await browser.text('jira-latest-question'), /\btime\b/i);
    await browser.screenshot(join(directory, `${capture}-handoff.png`));
    h.passed(`IAC ${type} reads the local v1003 rule and retains its exact original question after ${JSON.stringify(sideQuestion)}`);
  }
}

async function resolvePlaceholder(browser, question, scope, steps, h) {
  const result = await h.jira(browser, question);
  const assigned = await clickPost(browser, 'jira-assign', '/api/jira/assign', `human assignment for ${scope}`, h);
  assert.equal(assigned.ticket.key, result.ticket.key);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  await browser.fillSelector(`${form} [name="steps"]`, steps);
  await browser.fillSelector(`${form} [name="kind"]`, 'reusable');
  await browser.fillSelector(`${form} [name="topic"]`, scope);
  await browser.fillSelector(`${form} [name="applicability"]`, `Fictional employee help with ${scope}.`);
  const resolved = await clickPost(browser, 'jira-resolve', '/api/jira/resolve', `${scope} placeholder resolution`, h);
  assert.equal(resolved.ticket.status, 'resolved');
  const flagged = await clickPost(browser, 'jira-flag', '/api/jira/flag', `${scope} reviewer flag`, h);
  assert.equal(flagged.proposal.source_key, result.ticket.key);
  assert.ok(flagged.proposal.reviewer);
  assert.equal(flagged.ticket.linked_proposal.id, flagged.proposal.id);
  assert.equal(flagged.proposal.review_status, 'awaiting_review');
  assert.equal(flagged.proposal.active_revision, null);
  return flagged.proposal;
}

async function askForEvidence(browser, proposal, action, detail, h) {
  await h.selectProposal(browser, proposal.key);
  await browser.click(action === 'return_to_analyst' ? 'proposal-return' : 'proposal-request-evidence');
  await browser.fill('proposal-evidence-request-notes', detail);
  const result = await clickPost(browser, 'proposal-evidence-request-submit', '/api/review/request-evidence', action, h);
  assert.equal(result.proposal.id, proposal.id);
  return result.proposal;
}

export async function reviewer(browser, { app, directory }, h) {
  const iac = await resolvePlaceholder(browser, 'i need IAC support', 'IAC', 'IAC is managed by Fictional Analyst', h);
  const bareAddress = process.env.GROUNDSWELL_TEST_BARE_ADDRESS || 'support-portal.example';
  const inform = await resolvePlaceholder(browser, 'How do I use Inform Okta?', 'Okta', bareAddress, h);
  assert.ok(iac.evidence_gaps.length && inform.evidence_gaps.length);
  assert.ok(iac.evidence_gaps.some(gap => /identifies a contact|contact.only/i.test(`${gap.code} ${gap.label} ${gap.detail}`)), JSON.stringify(iac.evidence_gaps));
  assert.ok(inform.evidence_gaps.some(gap => /link|url|domain|gives an address/i.test(`${gap.code} ${gap.label} ${gap.detail}`)), JSON.stringify(inform.evidence_gaps));
  assert.ok(iac.evidence_gaps.some(gap => /confirm/i.test(`${gap.code} ${gap.label}`)));
  assert.ok(inform.evidence_gaps.some(gap => /confirm/i.test(`${gap.code} ${gap.label}`)));
  await h.selectProposal(browser, inform.key);
  await h.contains(browser, inform.reviewer);
  assert.ok(await browser.text('proposal-blockers'));
  assert.ok(await browser.evaluate(`(() => {
    const button = document.querySelector('[data-testid="proposal-publish"]');
    return !!(button?.getClientRects().length && !button.disabled && button.textContent.trim() === 'Approve and publish');
  })()`));
  assert.ok(await browser.text('proposal-approval-reason'));
  for (const proposal of [iac, inform]) {
    await assert.rejects(request(app.base, '/api/review/approve', {id: proposal.id}), /409/);
  }
  if (await browser.evaluate("document.querySelector('.history')?.open")) await browser.clickSelector('.history summary');
  await browser.screenshot(join(directory, 'review-evidence-gaps.png'));
  h.passed('Flagging incomplete IAC and Inform Okta resolutions assigns a reviewer and shows different evidence gaps without publishing');

  const iacNeeds = await askForEvidence(browser, iac, 'request_evidence', 'Document the access request process and add employee confirmation.', h);
  assert.equal(iacNeeds.review_status, 'needs_evidence');
  const informNeeds = await askForEvidence(browser, inform, 'return_to_analyst', 'Record the steps the fictional employee followed and the result they confirmed.', h);
  assert.equal(informNeeds.review_status, 'returned_to_analyst');
  await chooseTicket(browser, inform.source_key, h);
  const evidence = 'Open the fictional Inform Okta portal with the assigned demo account.\nSelect the Test Dashboard under Apps.\nConfirm the Test Dashboard opens.';
  const confirmation = 'I signed in with the assigned demo account and confirmed the Test Dashboard opened.';
  await browser.fill('jira-evidence-steps', evidence);
  await browser.fill('jira-evidence-confirmation', confirmation);
  const submitted = await browser.evaluate(`Object.fromEntries(new FormData(document.querySelector('form[data-form="jira-resubmit"]')))`);
  assert.equal(submitted.steps.replaceAll('\r\n', '\n'), evidence);
  assert.equal(submitted.confirmation, confirmation);
  await browser.screenshot(join(directory, 'analyst-evidence-resubmit.png'));
  const resubmitted = await clickPost(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'Inform Okta evidence resubmission', h);
  assert.equal(resubmitted.proposal.id, inform.id);
  assert.equal(resubmitted.proposal.review_status, 'awaiting_review');
  assert.deepEqual(resubmitted.proposal.evidence_gaps, []);
  assert.equal(resubmitted.proposal.draft.steps, evidence);
  assert.equal(resubmitted.proposal.confirmation, confirmation);
  assert.equal(resubmitted.proposal.active_revision, null);
  assert.equal((await h.state(app)).proposals.filter(proposal => proposal.source_key === inform.source_key).length, 1);
  h.passed('Reviewer feedback returns to Jira and the analyst’s confirmed evidence updates the same proposal');

  await h.selectProposal(browser, inform.key);
  await h.contains(browser, confirmation);
  const approved = await clickPost(browser, 'proposal-publish', '/api/review/approve', 'approval of documented Inform Okta evidence', h);
  assert.equal(approved.proposal.review_status, 'approved');
  assert.equal(approved.proposal.revisions[0].steps, evidence);
  assert.equal(approved.proposal.revisions[0].approved_by, inform.reviewer);
  await chooseTicket(browser, iac.source_key, h);
  await browser.fill('jira-evidence-steps', 'Fictional Analyst is the contact for the demo service.');
  const stillIncomplete = await clickPost(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'IAC resubmission with remaining gaps', h);
  assert.equal(stillIncomplete.proposal.id, iac.id);
  assert.equal(stillIncomplete.proposal.review_status, 'awaiting_review');
  assert.ok(stillIncomplete.proposal.evidence_gaps.length);
  await h.selectProposal(browser, iac.key);
  const rejected = await clickPost(browser, 'proposal-reject', '/api/review/reject', 'rejection of incomplete IAC resolution', h);
  assert.equal(rejected.proposal.review_status, 'rejected');
  assert.equal(rejected.proposal.active_revision, null);
  assert.ok(rejected.proposal.review_history.some(entry => /reject/i.test(entry.action)));
  assert.ok(approved.proposal.review_history.some(entry => /review|approv|publish/i.test(entry.action)));
  await h.contains(browser, 'Rejected');
  await browser.screenshot(join(directory, 'review-decisions.png'));
  h.passed('Approval and rejection are recorded separately, and only the confirmed Inform Okta evidence publishes');
}

export async function walkthrough(browser, { app, directory }, h) {
  const rehearsalMarker = await h.jira(browser, 'Where can I find the fictional rehearsal marker app?');
  const rehearsal = await h.state(app);
  const rehearsalSources = await request(app.base, '/api/sources');
  const rehearsalFile = await readFile(rehearsalSources.storage_path);
  assert.ok(rehearsal.tickets.some(ticket => ticket.question === rehearsalMarker.ticket.question));
  await until(async () => (await browser.text('demo-mode')).trim() === 'Rehearsal', 'rehearsal to finish rendering');
  const started = await clickPost(browser, 'walkthrough-start', '/api/walkthrough/start', 'start independent walkthrough', h);
  assert.ok(started.workspace_id);
  assert.deepEqual(started.state.tickets, []);
  assert.ok(!started.state.tickets.some(ticket => ticket.question === rehearsalMarker.ticket.question));
  assert.deepEqual(started.state.proposals, []);
  assert.ok(started.state.slack_threads.every(thread => thread.messages.length === 0));
  assert.equal(started.state.schedule.enabled, false);
  await until(async () => /walkthrough/i.test(await browser.text('demo-mode')), 'the active walkthrough mode');
  await h.selectView(browser, 'knowledge');
  await h.contains(browser, '0 awaiting review');
  await h.contains(browser, 'paused');
  await browser.screenshot(join(directory, 'clean-before-scan.png'));
  const run = await h.runManualReview(browser);
  assert.equal(run.created, 0);
  assert.equal(run.eligible, 0);
  await h.contains(browser, 'Manual review');
  await browser.screenshot(join(directory, 'clean-manual-scan.png'));
  await request(app.base, '/api/jira/settings', { auto_dottie: false }, {'X-Groundswell-Workspace': started.workspace_id});
  const clean = await h.jira(browser, 'Where can I get access to Claude?');
  assert.ok(clean.ticket.key);
  const saved = await request(app.base, '/api/sources', undefined, {'X-Groundswell-Workspace': started.workspace_id});
  assert.notEqual(saved.storage_path, rehearsalSources.storage_path);
  assert.equal(saved.workspace, 'walkthrough');
  const cleanState = await request(app.base, '/api/state', undefined, {'X-Groundswell-Workspace': started.workspace_id});
  const savedState = cleanState.state || cleanState;
  assert.ok(savedState.tickets.some(ticket => ticket.question === clean.ticket.question));
  assert.equal(savedState.schedule.enabled, false);
  assert.equal(savedState.proposals.length, 0);
  await browser.click('walkthrough-return');
  await until(async () => (await browser.text('demo-mode')).trim() === 'Rehearsal', 'return to rehearsal state');
  assert.deepEqual(await h.state(app), rehearsal);
  assert.deepEqual(await readFile(rehearsalSources.storage_path), rehearsalFile);
  h.passed('Clean walkthrough starts empty with a paused schedule, stays empty after review, and leaves rehearsal byte-for-byte unchanged');
}
