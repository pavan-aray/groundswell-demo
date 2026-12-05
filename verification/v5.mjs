import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const guideExport = new URL('../routing-data/sheet-rows.json', import.meta.url);
const claudeQuestion = 'i need access to Claude Ai';
const fixture = {
  followUp: 'I found the fictional Claude intake in the demo portal. Is there another step?',
  confirmation: 'I followed these steps in the fictional demo and saw the Claude access request confirmation.',
  steps: 'Open the fictional Claude Access form in the demo portal.\nSelect Demo Workspace and choose Submit.\nVerify that the demo request confirmation appears.',
  applicability: 'Fictional employees with a demo account who are requesting access to the Claude training workspace.',
};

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
    await until(selected, `Jira ticket ${key} to render`);
  }
}

function assertEmpty(state) {
  assert.equal(state.tickets.length, 0);
  assert.equal(state.proposals.length, 0);
  assert.ok(state.slack_threads.every(thread => thread.messages.length === 0));
}

async function setSchedule(browser, enabled, h) {
  await h.selectView(browser, 'knowledge');
  if (!await browser.evaluate("document.querySelector('.schedule-details')?.open")) {
    await browser.clickSelector('.schedule-details summary');
  }
  const checked = await browser.evaluate("document.querySelector('[data-testid=\"schedule-enabled\"]')?.checked");
  if (checked !== enabled) await browser.click('schedule-enabled');
  await browser.fill('schedule-interval', '2');
  const changed = await action(browser, 'schedule-save', '/api/review/schedule', 'change the isolated review timer', h);
  assert.equal(changed.state.schedule.enabled, enabled);
}

async function verifyFreshDatabase(browser, control, h) {
  assertEmpty(await h.state(control.app));
  const review = await h.runManualReview(browser);
  assert.equal(review.created, 0);
  assert.equal(review.eligible, 0);
  await setSchedule(browser, true, h);
  const afterTick = await until(async () => {
    const current = await h.state(control.app);
    return current.schedule.last_run?.trigger === 'timer' && current;
  }, 'an actual timed review of the fresh database');
  assertEmpty(afterTick);
  assert.equal(afterTick.schedule.last_run.created, 0);
  assert.equal(afterTick.schedule.last_run.eligible, 0);
  await h.contains(browser, 'Scheduled review');
  await browser.screenshot(join(control.directory, 'empty-after-scheduled-review.png'));
  await setSchedule(browser, false, h);
  await control.restart();
  await browser.navigate(`${control.app.base}/?empty-restart=1#jira`);
  assertEmpty(await h.state(control.app));
  assert.match(await until(() => browser.text('jira-empty'), 'the fresh Jira empty state'), /Create your first Jira request/i);
  await browser.screenshot(join(control.directory, 'empty-jira-first-request.png'));
  h.passed('Fresh Jira and knowledge state stay empty after manual review, an actual timer tick and restart, and Jira exposes a first-request CTA');
}

function assertRouting(answer, row) {
  assert.equal(answer.article, null);
  assert.equal(answer.routing.status, 'matched');
  assert.equal(answer.routing.source, 'snapshot');
  assert.match(answer.routing.source_label, /v1003/);
  assert.equal(answer.routing.owner, row[1]);
  assert.equal(answer.routing.rule.service, row[0]);
  assert.equal(answer.routing.rule.provisioning_owner, row[1]);
  assert.ok(Number.isInteger(answer.routing.rule.row) && answer.routing.rule.row > 0);
}

function assertUnassignedText(text) {
  assert.ok(text.trim());
  assert.doesNotMatch(text, /\b(?:i(?:['’]ve| have)|we(?:['’]ve| have))\s+(?:already |now )?(?:assigned|routed|transferred|sent)\b|\b(?:has been|was already|is now)\s+(?:assigned|routed|transferred|sent)\b/i);
}

async function employeeUpdate(browser, id, kind, text, h) {
  await browser.click(id);
  await browser.fill('jira-employee-text', text);
  const result = await action(browser, 'jira-employee-submit', '/api/jira/employee', `record a simulated employee ${kind}`, h);
  const entry = result.ticket.employee_messages.at(-1);
  assert.equal(entry.kind, kind);
  assert.equal(entry.text, text);
  return { ticket: result.ticket, entry };
}

async function resolveAndFlag(browser, fields, h) {
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const prefix = 'form[data-form="jira-resolve"]';
  for (const [field, value] of Object.entries(fields)) await browser.fillSelector(`${prefix} [name="${field}"]`, value);
  const result = await action(browser, 'jira-resolve-flag', '/api/jira/resolve', 'resolve and flag the same Jira ticket', h);
  assert.equal(result.ticket.status, 'resolved');
  assert.equal(result.ticket.flagged, true);
  assert.equal(result.proposal.source_key, result.ticket.key);
  return result;
}

function textValue(browser, id) {
  return browser.evaluate(`document.querySelector('[data-testid="${id}"]')?.value`);
}

async function approvalShowsGaps(browser) {
  assert.ok(await browser.evaluate(`(() => {
    const button = document.querySelector('[data-testid="proposal-publish"]');
    return !!(button?.getClientRects().length && !button.disabled && button.textContent.trim() === 'Approve and publish');
  })()`));
  await until(() => browser.text('proposal-approval-reason'), 'the missing evidence for approval');
}

export async function freshLearning(browser, control, h) {
  const { directory } = control;
  const { rows } = JSON.parse(await readFile(guideExport, 'utf8'));
  const claude = rows.find(row => /claude/i.test(row[0]) && row[1] && String(row[8]) === '1003');
  assert.ok(claude, 'The isolated walkthrough needs the local approved Guide export');
  await verifyFreshDatabase(browser, control, h);

  const intake = await h.jiraIntake(browser, claudeQuestion, {fromEmpty: true});
  assert.equal(intake.ticket.key, 'GW-101');
  assert.equal(intake.ticket.owner, 'Jira Intake');
  assert.equal(intake.ticket.status, 'open');
  const consulted = await h.jiraUse(browser, intake);
  assert.equal(consulted.ticket.model_requests.length, 1);
  assertRouting(consulted.answer, claude);
  assert.equal(consulted.answer.match_status, 'no_published_article');
  await until(async () => (await browser.text('jira-preview-owner')).includes(claude[1]), 'the visible Jira routing preview');
  assert.match(await browser.text('jira-preview-source'), /v1003/);
  assert.ok((await browser.text('jira-preview-row')).includes(String(consulted.answer.routing.rule.row)));
  assert.match(await browser.text('jira-published-status'), /no.*(?:article|guidance|instructions)/i);
  await browser.screenshot(join(directory, 'jira-claude-route-no-article.png'));

  const slack = await h.slack(browser, claudeQuestion, false);
  assertRouting(slack.answer, claude);
  assert.equal(slack.answer.routing.owner, consulted.answer.routing.owner);
  assert.equal(slack.answer.routing.rule.row, consulted.answer.routing.rule.row);
  h.observe('Routing before an analyst acts', {
    request: claudeQuestion, actualJiraOwner: intake.ticket.owner, previewOwner: consulted.answer.routing.owner,
    snapshot: consulted.answer.routing.source_label, row: consulted.answer.routing.rule.row,
    slackReply: slack.answer.text, jiraReply: consulted.answer.text,
  });
  h.passed('Claude routing in Slack and Jira uses the same verified snapshot row, with a distinct missing-instructions state and no assignment');

  await chooseTicket(browser, intake.ticket.key, h);
  await browser.click('jira-reply-open');
  const draft = await until(() => textValue(browser, 'jira-reply-text'), 'a prefilled employee-safe draft');
  const savedDraft = consulted.answer.employee_draft;
  assert.equal(draft, typeof savedDraft === 'string' ? savedDraft : savedDraft.text);
  assertUnassignedText(draft);
  const edited = `${draft}\nPlease let me know what you see in the fictional demo portal.`;
  await browser.fill('jira-reply-text', edited);
  const sent = await action(browser, 'jira-send-reply', '/api/jira/send', 'send the exact edited draft in the simulation', h);
  assert.equal(sent.ticket.replies.at(-1).text, edited);
  assert.equal(sent.ticket.key, intake.ticket.key);
  assert.equal(sent.ticket.status, 'open');
  assert.equal(sent.ticket.owner, 'Jira Intake');
  assert.deepEqual(sent.ticket.history, intake.ticket.history);

  const follow = await employeeUpdate(browser, 'jira-follow-up-open', 'follow_up', fixture.followUp, h);
  assert.equal(follow.ticket.key, intake.ticket.key);
  const confirmation = await employeeUpdate(browser, 'jira-confirmation-open', 'confirmation', fixture.confirmation, h);
  assert.equal(confirmation.ticket.key, intake.ticket.key);
  assert.equal(confirmation.ticket.status, 'open');
  assert.equal(confirmation.ticket.owner, 'Jira Intake');
  assert.equal(confirmation.ticket.employee_messages.length, 2);
  await h.contains(browser, fixture.confirmation);
  await browser.screenshot(join(directory, 'jira-employee-conversation.png'));
  h.passed('The exact edited employee reply, simulated follow-up and confirmation stay on the original open Jira Intake ticket');

  const flagged = await resolveAndFlag(browser, {
    topic: 'Claude', kind: 'reusable', steps: fixture.steps, confirmation: fixture.confirmation,
    confirmation_message_id: confirmation.entry.id, applicability: '',
  }, h);
  assert.equal(flagged.ticket.key, intake.ticket.key);
  assert.equal(flagged.ticket.owner, 'Jira Intake');
  assert.deepEqual(flagged.ticket.history, intake.ticket.history);
  assert.equal(flagged.proposal.active_revision, null);
  assert.deepEqual(flagged.proposal.evidence_gaps.map(gap => gap.code), ['applicability']);
  assert.equal(flagged.proposal.draft.steps, fixture.steps);
  assert.equal(flagged.proposal.confirmation, fixture.confirmation);
  assert.equal(flagged.ticket.resolution.confirmation_message_id, confirmation.entry.id);
  await h.selectProposal(browser, flagged.proposal.key);
  await approvalShowsGaps(browser);
  await h.contains(browser, 'Which requests does this fix apply to?');
  await assert.rejects(request(control.app.base, '/api/review/approve', {id: flagged.proposal.id}), /409/);
  await browser.screenshot(join(directory, 'claude-applicability-approval-gaps.png'));

  await browser.click('proposal-add-evidence');
  await until(() => browser.evaluate(`location.hash === '#jira/${intake.ticket.key}/evidence'`), 'the original ticket evidence form');
  const prefilled = await until(() => textValue(browser, 'jira-evidence-steps'), 'the existing verified steps to prefill');
  assert.equal(prefilled, fixture.steps);
  assert.equal(await textValue(browser, 'jira-evidence-confirmation'), fixture.confirmation);
  assert.equal(await textValue(browser, 'jira-evidence-confirmation-record'), confirmation.entry.id);
  assert.match(await textValue(browser, 'jira-evidence-topic'), /claude/i);
  await browser.fill('jira-evidence-applicability', fixture.applicability);
  const resubmitted = await action(browser, 'jira-evidence-submit', '/api/jira/resubmit', 'resubmit applicability on the same Claude proposal', h);
  assert.equal(resubmitted.ticket.key, intake.ticket.key);
  assert.equal(resubmitted.ticket.owner, 'Jira Intake');
  assert.equal(resubmitted.proposal.id, flagged.proposal.id);
  assert.equal(resubmitted.proposal.draft.applicability, fixture.applicability);
  assert.equal(resubmitted.proposal.active_revision, null);
  assert.deepEqual(resubmitted.proposal.evidence_gaps, []);
  assert.equal((await h.state(control.app)).proposals.filter(item => item.source_key === intake.ticket.key).length, 1);
  await until(() => browser.evaluate(`location.hash === '#knowledge/${flagged.proposal.key}'`), 'return to the same proposal in Knowledge review');
  h.passed('Resolve and flag keeps Jira Intake history, and only applicability blocks the prefilled evidence form until the same proposal is resubmitted');

  const approval = await action(browser, 'proposal-publish', '/api/review/approve', 'approve the verified fictional Claude article', h);
  assert.equal(approval.proposal.active_revision, 1);
  assert.equal(approval.proposal.revisions[0].steps, fixture.steps);
  const afterSlack = await h.slack(browser, claudeQuestion);
  const afterJira = await h.jira(browser, 'How can I request access to Claude in the demo?');
  for (const result of [afterSlack, afterJira]) {
    assert.equal(result.answer.kind, 'article');
    assert.equal(result.answer.text, fixture.steps);
    assert.equal(result.answer.article.key, approval.proposal.key);
    assert.equal(result.answer.article.revision, 1);
  }
  assert.deepEqual(afterSlack.answer.article, afterJira.answer.article);
  h.passed('After approval, fresh Slack and explicit Jira requests return exact reviewed steps and the same revision');

  const inf = rows.find(row => row[0] === 'Informatica');
  assert.ok(inf?.[1]);
  const unassigned = await h.jira(browser, 'I need access to Informatica');
  assert.equal(unassigned.ticket.owner, 'Jira Intake');
  assert.equal(unassigned.answer.routing.owner, inf[1]);
  const routed = await action(browser, 'jira-assign', '/api/jira/assign', 'explicitly route the Informatica ticket', h);
  assert.equal(routed.ticket.key, unassigned.ticket.key);
  assert.equal(routed.ticket.status, 'open');
  assert.equal(routed.ticket.owner, inf[1]);
  assert.equal(routed.ticket.resolution, null);
  assert.deepEqual(routed.ticket.replies, []);
  assert.ok(routed.ticket.employee_route_draft);
  await browser.screenshot(join(directory, 'explicitly-routed-ticket-still-open.png'));

  const routingOnly = await resolveAndFlag(browser, {
    topic: 'Informatica', kind: 'reusable', steps: 'Routed to the listed team only.',
    confirmation: '', applicability: 'Fictional employees with an Informatica access question.',
  }, h);
  assert.ok(routingOnly.proposal.evidence_gaps.some(gap => gap.code === 'procedure'));
  await h.selectProposal(browser, routingOnly.proposal.key);
  await approvalShowsGaps(browser);
  await assert.rejects(request(control.app.base, '/api/review/approve', {id: routingOnly.proposal.id}), /409/);
  h.passed('Explicit team routing leaves the ticket open, and normal approval rejects routing-only evidence');
}
