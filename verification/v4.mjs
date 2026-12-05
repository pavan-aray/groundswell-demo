import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const sourceExport = new URL('../routing-data/sheet-rows.json', import.meta.url);
const product = 'Informatica';
const fixture = {
  applicability: 'Fictional employees who already have a demo Informatica account and can see the demo app launcher.',
  steps: 'Open the fictional Informatica Sandbox from the demo app launcher.\nSelect Sample Workspace.\nVerify that the training dashboard opens.',
  confirmation: 'I opened Sample Workspace and saw the fictional training dashboard with my demo account.',
};

async function guideRows() {
  const { rows } = JSON.parse(await readFile(sourceExport, 'utf8'));
  return rows;
}

function guideRow(rows, service) {
  const row = rows.find(candidate => candidate[0] === service);
  assert.ok(row && String(row[8]) === '1003', `Expected version 1003 row for ${service}`);
  return row;
}

async function action(browser, id, route, description, h) {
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
    await until(selected, `selected Jira ticket ${key}`);
  }
}

function slackReplySelector(result, question) {
  const employee = result.thread.messages.find(message => message.author === 'employee' && message.text === question);
  assert.ok(employee, `Employee message missing for ${question}`);
  return `[data-testid="slack-reply"][data-in-reply-to="${employee.id}"]`;
}

async function slackHandoff(browser, result, question, h) {
  const selector = slackReplySelector(result, question);
  const from = browser.records.length;
  await browser.clickSelector(`${selector} [data-testid="slack-handoff"]`);
  return (await h.modelCalls(browser, '/api/slack/handoff', from, 'handoff anchored to the chosen Slack message')).response.ticket;
}

function recordRoute(result, question, h) {
  const { answer } = result;
  h.observe('guide reply', {
    question, thread: result.thread.id, text: answer.text, kind: answer.kind,
    routingOwner: answer.routing?.owner ?? null, provisioningOwner: answer.routing?.rule?.provisioning_owner ?? null,
    supportOwner: answer.routing?.rule?.support_owner ?? null, notes: answer.routing?.rule?.conditions ?? null,
    source: answer.routing?.source_label ?? null,
  });
}

export async function routingV4(browser, { directory }, h) {
  const rows = await guideRows();
  const informatica = guideRow(rows, product);
  const iac = guideRow(rows, 'IAC Support');
  const mailbox = iac[3]?.match(/[\w.+-]+@[\w.-]+\.[a-z]+/i)?.[0];
  assert.ok(mailbox, 'Expected IAC support contact in the ignored version 1003 guide export');

  const first = await h.slack(browser, 'I need Informatica', false);
  assert.equal(first.answer.kind, 'clarify');
  assert.equal(first.answer.text, 'Do you need access to Informatica, or help using it?');
  assert.equal(first.answer.article, null);
  recordRoute(first, 'I need Informatica', h);
  const access = await h.slack(browser, 'I need access', false);
  assert.equal(access.thread.id, first.thread.id);
  assert.ok(['guide', 'handoff'].includes(access.answer.kind));
  assert.ok(access.answer.text.includes(informatica[1]));
  assert.equal(access.answer.routing.source, 'snapshot');
  assert.match(access.answer.routing.source_label, /v1003/);
  assert.equal(access.answer.routing.rule.row, 185);
  assert.equal(access.answer.routing.owner, informatica[1]);
  assert.equal(access.answer.routing.rule.provisioning_owner, informatica[1]);
  assert.equal(access.answer.routing.rule.support_owner, informatica[2]);
  assert.equal(access.answer.routing.rule.conditions, informatica[5]);
  await h.contains(browser, informatica[1]);
  recordRoute(access, 'I need access', h);
  await browser.screenshot(join(directory, 'informatica-access-guide.png'));
  const routed = await slackHandoff(browser, access, 'I need access', h);
  assert.equal(routed.owner, informatica[1]);
  assert.equal(routed.latest_question, 'I need access');
  assert.ok(routed.slack_context.includes('I need Informatica'));
  await browser.clickSelector('[data-testid="slack-ticket"] a');
  await until(() => browser.evaluate(`location.hash === '#jira/${routed.key}'`), 'the Informatica handoff ticket');
  if (informatica[5]) await h.contains(browser, informatica[5]);
  await browser.screenshot(join(directory, 'informatica-routed-ticket.png'));
  h.observe('Informatica handoff', { key: routed.key, owner: routed.owner, originalQuestion: routed.question, latestQuestion: routed.latest_question });
  h.passed('Informatica asks the exact clarification and the follow-up uses the verbatim v1003 provisioning rule and notes');

  const turns = [
    'i need iac access',
    'who do i contact for IAC access',
    'who is support contact for IAC Support',
    'tell me all information you can about IAC',
  ];
  let thread;
  for (const [index, question] of turns.entries()) {
    const result = await h.slack(browser, question, index === 0);
    thread ??= result.thread.id;
    assert.equal(result.thread.id, thread);
    if (index === 0) assert.ok(['handoff', 'guide'].includes(result.answer.kind));
    else assert.equal(result.answer.kind, 'guide');
    assert.equal(result.answer.article, null);
    assert.equal(result.answer.routing.source, 'snapshot');
    assert.equal(result.answer.routing.owner, null);
    assert.equal(result.answer.routing.rule.provisioning_owner, null);
    if (index === 0) {
      assert.match(result.answer.text, /provisioning|access owner|approver/i);
      assert.doesNotMatch(result.answer.text, /@/);
      const realized = await browser.evaluate(`document.querySelector(${JSON.stringify(slackReplySelector(result, question))})?.innerText || ''`);
      assert.doesNotMatch(realized, /@/);
    } else if (index === 1) {
      assert.match(result.answer.text, /no access contact|no access approver|provisioning owner.*blank/i);
      assert.ok(result.answer.text.includes(mailbox));
      assert.match(result.answer.text, /for support|support contact/i);
      assert.equal(result.answer.routing.contact.purpose, 'support');
    } else {
      assert.ok(result.answer.text.includes(mailbox), result.answer.text);
      assert.match(result.answer.text, /support/i);
    }
    recordRoute(result, question, h);
  }
  await browser.screenshot(join(directory, 'iac-four-turn-guide.png'));
  h.passed('One IAC thread preserves both access questions, the support-contact question, and the all-information question without inventing an owner');

  const appStore = guideRow(rows, 'Apple App Store Connect');
  const notesQuestion = 'Tell me all information you can about Apple App Store Connect.';
  const notes = await h.slack(browser, notesQuestion);
  assert.equal(notes.answer.kind, 'guide');
  assert.equal(notes.answer.routing.rule.conditions, appStore[5]);
  await h.contains(browser, appStore[5]);
  recordRoute(notes, notesQuestion, h);
  const notesAccessQuestion = 'I need access to Apple App Store Connect';
  const notesAccess = await h.slack(browser, notesAccessQuestion);
  assert.equal(notesAccess.answer.kind, 'guide');
  assert.equal(notesAccess.answer.article, null);
  assert.equal(notesAccess.answer.text, appStore[5]);
  assert.equal(notesAccess.answer.handoff_available, true);
  recordRoute(notesAccess, notesAccessQuestion, h);
  await browser.screenshot(join(directory, 'guide-notes-verbatim.png'));
  const notesTicket = await slackHandoff(browser, notesAccess, notesAccessQuestion, h);
  assert.equal(notesTicket.owner, appStore[1]);
  assert.equal(notesTicket.routing.rule.conditions, appStore[5]);
  h.observe('Notes-only guide handoff', { ticket: notesTicket.key, owner: notesTicket.owner, question: notesTicket.question, notes: notesTicket.routing.rule.conditions });
  h.passed('Apple App Store Connect access shows the exact Guide notes as its answer and Get IT help preserves the provisioning owner');
}

export async function evidenceV4(browser, { app, directory }, h) {
  const informatica = guideRow(await guideRows(), product);
  const opened = await h.jira(browser, 'I am blocked when trying to open the Informatica application.');
  const assigned = await action(browser, 'jira-assign', '/api/jira/assign', 'Informatica human assignment', h);
  assert.equal(assigned.ticket.key, opened.ticket.key);
  assert.equal(assigned.ticket.owner, informatica[2]);
  h.observe('Informatica technical assignment', {key: assigned.ticket.key, owner: assigned.ticket.owner, match: assigned.ticket.routing?.rule?.row});
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const fields = 'form[data-form="jira-resolve"]';
  await browser.fillSelector(`${fields} [name="topic"]`, product);
  await browser.fillSelector(`${fields} [name="kind"]`, 'reusable');
  await browser.fillSelector(`${fields} [name="steps"]`, 'Go to salesforce');
  const resolved = await action(browser, 'jira-resolve', '/api/jira/resolve', 'record the incomplete Informatica resolution', h);
  assert.equal(resolved.ticket.status, 'resolved');
  const flagged = await action(browser, 'jira-flag', '/api/jira/flag', 'flag the incomplete Informatica resolution', h);
  const original = flagged.proposal;
  assert.equal(original.active_revision, null);
  await h.selectProposal(browser, original.key);
  assert.ok(await browser.evaluate(`(() => {
    const button = document.querySelector('[data-testid="proposal-publish"]');
    return !!(button?.getClientRects().length && !button.disabled && button.textContent.trim() === 'Approve and publish');
  })()`));
  assert.ok(await browser.text('proposal-approval-reason'));
  assert.ok(await browser.text('proposal-add-evidence'));
  await assert.rejects(request(app.base, '/api/review/approve', {id: original.id}), /409/);
  await browser.screenshot(join(directory, 'informatica-approval-gaps.png'));
  await browser.click('proposal-add-evidence');
  await until(() => browser.evaluate(`location.hash === '#jira/${resolved.ticket.key}/evidence'`), 'Add missing evidence opens the original Jira ticket');
  await until(() => browser.text('jira-evidence-submit'), 'the editable evidence form');
  h.passed('Incomplete Informatica notes show the approval gaps and Add missing evidence, and normal approval rejects them');

  await h.selectProposal(browser, original.key);
  await browser.click('proposal-request-evidence');
  await browser.fill('proposal-evidence-request-notes', 'Document who can follow the fix, the steps used, and the employee’s confirmed result.');
  const requested = await action(browser, 'proposal-evidence-request-submit', '/api/review/request-evidence', 'request Informatica evidence', h);
  assert.equal(requested.proposal.id, original.id);
  assert.equal(requested.proposal.review_status, 'needs_evidence');
  await h.selectView(browser, 'jira');
  const queueLink = `[data-testid="jira-evidence-ticket"][href="#jira/${resolved.ticket.key}/evidence"]`;
  await until(() => browser.text('jira-evidence-queue'), 'the analyst evidence queue');
  await browser.clickSelector(queueLink);
  await until(() => browser.evaluate(`location.hash === '#jira/${resolved.ticket.key}/evidence'`), 'the focused evidence form');
  await browser.fill('jira-evidence-topic', product);
  await browser.fill('jira-evidence-applicability', fixture.applicability);
  await browser.fill('jira-evidence-steps', fixture.steps);
  await browser.fill('jira-evidence-confirmation', fixture.confirmation);
  await browser.screenshot(join(directory, 'informatica-analyst-evidence.png'));
  const returned = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'resubmit the same Informatica proposal', h);
  assert.equal(returned.proposal.id, original.id);
  assert.equal(returned.proposal.review_status, 'awaiting_review');
  assert.equal(returned.proposal.draft.steps, fixture.steps);
  assert.equal(returned.proposal.draft.applicability, fixture.applicability);
  assert.equal(returned.proposal.confirmation, fixture.confirmation);
  assert.equal(returned.proposal.active_revision, null);
  assert.deepEqual(returned.proposal.evidence_gaps, []);
  assert.equal((await h.state(app)).proposals.filter(item => item.source_key === resolved.ticket.key).length, 1);
  h.passed('Reviewer request reaches the analyst queue and scoped instructions, applicability, and confirmation resubmit on the same proposal');

  const before = await h.slack(browser, 'How do I open Informatica?');
  assert.equal(before.answer.article, null);
  assert.ok(!before.answer.text.includes(fixture.steps));
  await h.selectProposal(browser, original.key);
  const published = await action(browser, 'proposal-publish', '/api/review/approve', 'approve the confirmed fictional Informatica fixture', h);
  assert.equal(published.proposal.id, original.id);
  assert.equal(published.proposal.revisions[0].steps, fixture.steps);
  const freshRequests = [
    () => h.slack(browser, 'How do I open the Informatica app?'),
    () => h.jira(browser, 'Where can I open Informatica?'),
  ];
  for (const fresh of freshRequests) {
    const approved = await fresh();
    assert.equal(approved.answer.text, fixture.steps);
    assert.equal(approved.answer.article.key, original.key);
    assert.equal(approved.answer.article.revision, 1);
    for (const line of fixture.steps.split('\n')) await h.contains(browser, line);
  }
  await browser.screenshot(join(directory, 'informatica-approved-dottie.png'));
  h.passed('Only the confirmed fictional Informatica revision supplies the exact steps to fresh Slack and explicit Jira requests');
}

async function postJiraUse(base, body) {
  const reply = await fetch(`${base}/api/jira/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(50_000),
  });
  const payload = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(payload));
  return payload;
}

async function closeProxy(proxy) {
  if (!proxy) return;
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
}

function assertUnchanged(before, after) {
  for (const key of ['key', 'owner', 'status', 'history', 'replies', 'jira_response']) assert.deepEqual(after[key], before[key], key);
}

export async function jiraOptIn(browser, { app, modelPort, directory }, h) {
  let calls = 0;
  const countCall = () => { calls++; };
  let proxy = await h.forwardOllama(modelPort, countCall);
  try {
    const first = await h.jiraIntake(browser, 'Where do I find Groundswell?');
    assert.equal(first.ticket.owner, 'Jira Intake');
    assert.equal(first.ticket.jira_response.simulated, true);
    assert.ok(first.ticket.jira_response.text);
    assert.ok(await browser.text('jira-agent-simulated'));
    assert.equal(await browser.text('jira-suggestion'), '');
    assert.equal(calls, 0);
    await browser.screenshot(join(directory, 'jira-intake-zero-qwen.png'));
    const firstUse = await h.jiraUse(browser, first);
    assert.equal(firstUse.answer.model_status, 'completed');
    assert.equal(firstUse.answer.match_status, 'no_published_article');
    assert.equal(firstUse.ticket.model_requests.length, 1);
    assertUnchanged(first.ticket, firstUse.ticket);
    assert.equal(calls, 1);
    assert.ok(await browser.text('jira-agent-simulated'));
    await browser.screenshot(join(directory, 'jira-comparison-no-article.png'));
    const repeated = await postJiraUse(app.base, JSON.parse(firstUse.record.request));
    assert.equal(repeated.ticket.model_requests.length, 1);
    assert.equal(calls, 1);
    h.passed('New Jira intake makes zero chat calls, explicit Use Dottie records one, and reusing the same event records none');

    const concurrent = await h.jiraIntake(browser, 'Where can I find the donation matching app?');
    const body = { key: concurrent.ticket.key, event_id: randomUUID() };
    const results = await Promise.all([postJiraUse(app.base, body), postJiraUse(app.base, body)]);
    assert.ok(results.some(result => result.ticket?.suggestion));
    assert.equal(calls, 2);
    const concurrentFinal = (await h.state(app)).tickets.find(ticket => ticket.key === concurrent.ticket.key);
    assert.equal(concurrentFinal.model_requests.length, 1);
    h.inference('Concurrent Jira consultation', concurrentFinal.question, concurrentFinal.suggestion);
    assertUnchanged(concurrent.ticket, concurrentFinal);
    h.passed('Concurrent Use Dottie requests for the same Jira event call Qwen once and preserve the ticket');

    await chooseTicket(browser, 'GW-101', h);
    const seeded = await action(browser, 'jira-flag', '/api/jira/flag', 'flag the fictional historical resolution', h);
    await h.selectProposal(browser, seeded.proposal.key);
    const published = await action(browser, 'proposal-publish', '/api/review/approve', 'publish the confirmed historical fixture', h);
    const article = await h.jiraIntake(browser, 'How do I open Groundswell for donation matching?');
    assert.equal(calls, 2);
    const comparison = await h.jiraUse(browser, article);
    assert.equal(calls, 3);
    assert.equal(comparison.answer.kind, 'article');
    assert.equal(comparison.answer.text, published.proposal.revisions[0].steps);
    assert.equal(comparison.answer.article.key, published.proposal.key);
    assertUnchanged(article.ticket, comparison.ticket);
    assert.ok(await browser.text('jira-agent-simulated'));
    await browser.screenshot(join(directory, 'jira-comparison-approved-article.png'));

    await closeProxy(proxy);
    proxy = undefined;
    const disconnected = await h.jiraIntake(browser, 'Where do I access Groundswell?');
    const failed = await h.jiraUse(browser, disconnected);
    assert.equal(calls, 3);
    assert.equal(failed.answer.model_status, 'connection_error');
    assert.equal(failed.answer.match_status, 'not_attempted');
    assertUnchanged(disconnected.ticket, failed.ticket);
    assert.ok(await browser.text('jira-agent-simulated'));
    await browser.screenshot(join(directory, 'jira-comparison-ollama-outage.png'));
    proxy = await h.forwardOllama(modelPort, countCall);
    const retried = await action(browser, 'jira-ask', '/api/jira/ask', 'retry the original Jira request', h);
    h.inference('Jira Retry', retried.ticket.question, retried.ticket.suggestion);
    assert.equal(retried.ticket.suggestion.kind, 'article');
    assert.equal(retried.ticket.suggestion.article.key, published.proposal.key);
    assert.equal(retried.ticket.model_requests.length, 2);
    assert.equal(calls, 4);
    assertUnchanged(disconnected.ticket, retried.ticket);
    h.passed('The two private Jira panels remain independent for approved, no-article, and outage states, and Retry preserves the ticket');

    const slackQuestion = 'I don’t see the Groundswell tile.';
    const slack = await h.slack(browser, slackQuestion, false);
    const afterSlack = calls;
    assert.equal(afterSlack, 5);
    const handed = await slackHandoff(browser, slack, slackQuestion, h);
    assert.equal(calls, afterSlack);
    assert.equal(handed.origin, 'slack');
    assert.equal(handed.suggestion, null);
    assert.deepEqual(handed.model_requests, []);
    assert.deepEqual(handed.replies, []);
    h.observe('Counted Ollama requests', {intakeBeforeOptIn: 0, totalChatRequests: calls, slackHandoffChatRequests: calls - afterSlack});
    h.passed('A Slack-created Jira handoff causes no extra Qwen request or Jira reply');
  } finally {
    await closeProxy(proxy);
  }
}
