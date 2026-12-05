import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request, until } from './chrome.mjs';

const groundswell = {
  topic: 'groundswell_access', name: 'Groundswell', jiraQuestion: 'wheres groundswell',
  slackQuestion: 'Where do I find the donation matching app?',
  steps: 'Sign in to Okta using your work account.\nSelect People Incorporated Apps.\nOpen Groundswell.',
};
const claude = {
  topic: 'claude', name: 'Claude', jiraQuestion: 'Where can I get access to Claude?',
  slackQuestion: 'What should I do to request access to Claude?',
  steps: 'Ask your manager to approve the fictional Claude access request.\nOpen the fictional Software Library and search for Claude.\nChoose Request access.',
};
const products = [groundswell, claude];

async function selectTicket(browser, key, h) {
  await h.selectView(browser, 'jira');
  const hash = `#jira/${key}`;
  if (!await browser.evaluate(`location.hash === ${JSON.stringify(hash)}`)) {
    await browser.clickSelector(`[data-testid="jira-ticket"][href="${hash}"]`);
    await until(() => browser.evaluate(`location.hash === ${JSON.stringify(hash)}`), `Jira ticket ${key}`);
  }
}

async function assign(browser, ticket, h) {
  const from = browser.records.length;
  await browser.click('jira-assign');
  const assigned = (await h.modelCalls(browser, '/api/jira/assign', from, 'human queue assignment')).response.ticket;
  assert.equal(assigned.key, ticket.key);
  assert.notEqual(assigned.owner, 'Dottie');
  const event = assigned.history.at(-1);
  assert.equal(event.from, ticket.owner);
  assert.equal(event.to, assigned.owner);
  assert.ok(event.reason && Date.parse(event.at));
  await h.contains(browser, assigned.owner);
  return assigned;
}

async function createClaudeResolution(browser, h) {
  const result = await h.jira(browser, claude.jiraQuestion);
  assertMissing(result.answer);
  assert.equal(result.answer.topic, claude.topic);
  await assign(browser, result.ticket, h);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const form = 'form[data-form="jira-resolve"]';
  await browser.fillSelector(`${form} [name="steps"]`, 'Get your manager’s approval for Claude access.\nOpen the fictional Software Library and request access.');
  await browser.fillSelector(`${form} [name="confirmation"]`, 'I found Claude and sent the access request successfully.');
  await browser.fillSelector(`${form} [name="kind"]`, 'reusable');
  await browser.fillSelector(`${form} [name="topic"]`, claude.topic);
  await browser.fillSelector(`${form} [name="applicability"]`, 'Fictional employees requesting access to the demo Claude application.');
  const from = browser.records.length;
  await browser.click('jira-resolve');
  const { ticket } = (await h.modelCalls(browser, '/api/jira/resolve', from, 'Claude resolution')).response;
  assert.equal(ticket.status, 'resolved');
  assert.equal(ticket.flagged, false);
  assert.equal(ticket.resolution.topic, claude.topic);
  return ticket.key;
}

async function flag(browser, key, h) {
  await selectTicket(browser, key, h);
  const from = browser.records.length;
  await browser.click('jira-flag');
  const { ticket, proposal } = (await h.modelCalls(browser, '/api/jira/flag', from, `${key} resolution flag`)).response;
  assert.equal(ticket.flagged, true);
  assert.equal(proposal.source_key, key);
  return proposal;
}

export function assertMissing(answer) {
  assert.equal(answer.kind, 'handoff');
  assert.equal(answer.article, null);
  assert.equal(answer.model_status, 'completed');
  assert.equal(answer.match_status, 'no_published_article');
}

function proposalsFor(state, sources) {
  return sources.map((key, index) => {
    const matches = state.proposals.filter(proposal => proposal.source_key === key);
    assert.equal(matches.length, 1, `one proposal for ${key}`);
    assert.equal(matches[0].topic, products[index].topic);
    return matches[0];
  });
}

async function checkArticleVisible(browser, result, product, proposal, h, isJira) {
  const answer = result.answer;
  assert.equal(answer.kind, 'article');
  assert.equal(answer.model_status, 'completed');
  assert.equal(answer.match_status, 'matched');
  assert.equal(answer.topic, product.topic);
  assert.equal(answer.text, product.steps);
  assert.equal(answer.article.key, proposal.key);
  assert.equal(answer.article.revision, 1);
  for (const line of product.steps.split('\n')) await h.contains(browser, line);
  await h.contains(browser, `${proposal.key} · Revision 1`);
  if (isJira) {
    assert.equal(result.ticket.question, product.jiraQuestion);
    assert.match(result.ticket.title, new RegExp(product.name, 'i'));
    assert.equal(result.ticket.replies.length, 0);
    assert.match(await browser.text('jira-suggestion'), /private/i);
    assert.equal(await browser.text('jira-employee-reply'), '');
  } else {
    await h.contains(browser, 'Employee-visible');
  }
}

async function publish(browser, proposal, h) {
  await h.selectProposal(browser, proposal.key);
  const from = browser.records.length;
  await browser.click('proposal-publish');
  return (await h.modelCalls(browser, '/api/review/approve', from, `approval of ${proposal.key}`)).response.proposal;
}

export async function flaggedLearning(browser, control, h) {
  const { directory } = control;
  const before = await h.jira(browser, groundswell.jiraQuestion);
  assert.equal(before.ticket.question, groundswell.jiraQuestion);
  assert.match(before.ticket.title, /groundswell/i);
  assertMissing(before.answer);
  assert.ok(before.ticket.model_requests.length);
  assert.match(await browser.text('jira-suggestion'), /private/i);
  await h.jiraDiagnostics(browser, 'Classified by local Qwen', 'No matching approved article');
  h.passed('Jira’s literal wheres groundswell request reaches Qwen and separately reports no published match');

  const claudeSource = await createClaudeResolution(browser, h);
  const sources = ['GW-101', claudeSource];
  for (const source of sources) {
    assert.equal((await flag(browser, source, h)).trigger, 'flag');
  }
  const [groundProposal, claudeProposal] = proposalsFor(await h.state(control.app), sources);
  assert.match(claudeProposal.title, /manager approval.*claude/i);
  const repeat = await h.runManualReview(browser);
  assert.equal(repeat.created, 0);
  assert.equal(repeat.already_present, 2);
  h.passed('Manual flagging creates one proposal for each app and a later review creates zero duplicates');

  for (const [product, proposal] of [[groundswell, groundProposal], [claude, claudeProposal]]) {
    const edit = await h.saveProposal(browser, product.steps, proposal.key);
    assert.equal(edit.draft.steps, product.steps);
    assert.equal(edit.active_revision, null);
    const [slack, jira] = [await h.slack(browser, product.slackQuestion), await h.jira(browser, product.jiraQuestion)];
    for (const result of [slack, jira]) assertMissing(result.answer);
    const published = await publish(browser, proposal, h);
    assert.equal(published.revisions[0].steps, product.steps);
    assert.equal(published.revisions[0].approved_by, 'Jordan Lee');
    assert.ok(Date.parse(published.revisions[0].approved_at));
    h.passed(`${product.name} draft is withheld in both channels and the reviewer approves the exact edit`);
  }

  let groundswellThread;
  for (const [product, proposal] of [[groundswell, groundProposal], [claude, claudeProposal]]) {
    const slack = await h.slack(browser, product.slackQuestion);
    await checkArticleVisible(browser, slack, product, proposal, h, false);
    if (product === groundswell) groundswellThread = slack.thread.id;
    await browser.screenshot(join(directory, `${product.name.toLowerCase()}-slack.png`));
    const jira = await h.jira(browser, product.jiraQuestion);
    await checkArticleVisible(browser, jira, product, proposal, h, true);
    if (product === groundswell) assert.ok(jira.ticket.model_requests.length);
    assert.deepEqual(jira.answer.article, slack.answer.article);
    await h.jiraDiagnostics(browser, 'Classified by local Qwen', 'Approved article matched');
    await browser.screenshot(join(directory, `${product.name.toLowerCase()}-jira.png`));
    h.passed(`${product.name} returns the exact approved wording and one revision in both channels, with Jira still private`);
  }

  await h.selectView(browser, 'slack');
  await browser.clickSelector(`[data-testid="slack-thread"][href="#slack/${groundswellThread}"]`);
  await until(() => browser.evaluate(`location.hash === '#slack/${groundswellThread}'`), 'the answered Groundswell thread');
  const blockedText = 'I don’t see People Incorporated Apps.';
  const blocked = await h.slack(browser, blockedText, false);
  assert.equal(blocked.answer.intent, 'blocked');
  assert.equal(blocked.answer.attempted_step, blockedText);
  const from = browser.records.length;
  await browser.click('slack-handoff');
  const handoff = await h.modelCalls(browser, '/api/slack/handoff', from, 'Slack handoff with blocked step');
  const ticket = handoff.response.ticket;
  assert.equal(ticket.attempted_steps, blockedText);
  assert.equal(ticket.question, groundswell.slackQuestion);
  assert.equal(ticket.suggestion, null);
  assert.deepEqual(ticket.replies, []);
  const repeatedHandoff = await request(control.app.base, handoff.route, JSON.parse(handoff.request));
  assert.equal(repeatedHandoff.ticket.key, ticket.key);
  await browser.clickSelector('[data-testid="slack-ticket"] a');
  await h.contains(browser, blockedText);
  h.passed('Blocked-step handoff preserves the exact employee text, reuses the local ticket and sends no second reply');

  await h.selectProposal(browser, groundProposal.key);
  const retireFrom = browser.records.length;
  await browser.click('article-retire');
  await h.modelCalls(browser, '/api/review/retire', retireFrom, 'Groundswell retirement');
  await control.restart();
  await browser.navigate(`${control.app.base}/?restart=1#knowledge`);
  const next = (await h.state(control.app)).proposals.find(item => item.key === groundProposal.key);
  assert.equal(next.status, 'retired');
  assert.equal(next.revisions[0].steps, groundswell.steps);
  assertMissing((await h.jira(browser, groundswell.jiraQuestion)).answer);
  assert.equal((await h.slack(browser, claude.slackQuestion)).answer.kind, 'article');
  assert.equal((await h.runManualReview(browser)).created, 0);
  h.passed('Retiring Groundswell survives restart and Claude remains independently active');
}

export async function scheduledLearning(browser, control, h) {
  const { app, directory } = control;
  assert.equal((await h.state(app)).proposals.length, 0);
  const sources = ['GW-101', await createClaudeResolution(browser, h)];
  await h.selectView(browser, 'knowledge');
  const from = browser.records.length;
  await browser.clickSelector('.schedule-details summary');
  await browser.fill('schedule-interval', '2');
  await browser.click('schedule-save');
  await h.modelCalls(browser, '/api/review/schedule', from, 'configured review timer');
  const current = await until(async () => {
    const read = await h.state(app);
    return read.schedule.last_run?.trigger === 'timer' && read.proposals.length === 2 && read;
  }, 'scheduled discoveries for both apps');
  assert.ok(!browser.records.some(record => record.route === '/api/review/run'));
  const found = proposalsFor(current, sources);
  assert.ok(found.every(proposal => proposal.trigger === 'timer' && proposal.status === 'draft'));
  assert.ok(current.tickets.filter(ticket => sources.includes(ticket.key)).every(ticket => !ticket.flagged));
  await h.contains(browser, 'Scheduled review');
  await browser.screenshot(join(directory, 'both-scheduled-proposals.png'));
  h.passed('The real timer discovers the two unflagged app resolutions through recorded intake handoffs');

  const repeated = await until(async () => {
    const read = await h.state(app);
    return read.schedule.last_run?.trigger === 'timer' && read.schedule.last_run.already_present === 2 && read;
  }, 'a recurring tick with zero duplicate proposals');
  assert.equal(repeated.schedule.last_run.created, 0);
  for (const proposal of found) assert.equal((await flag(browser, proposal.source_key, h)).key, proposal.key);
  assert.equal((await h.state(app)).proposals.length, 2);
  h.passed('Repeated timer ticks and analyst flags keep exactly one proposal per ticket resolution');

  await h.selectProposal(browser, found[1].key);
  const fromReject = browser.records.length;
  await browser.click('proposal-reject');
  const rejected = (await h.modelCalls(browser, '/api/review/reject', fromReject, 'Claude proposal rejection')).response.proposal;
  assert.equal(rejected.status, 'rejected');
  assertMissing((await h.slack(browser, claude.slackQuestion)).answer);
  assertMissing((await h.jira(browser, claude.jiraQuestion)).answer);
  h.passed('A rejected Claude proposal remains unavailable in both channels');
}

export async function conversation(browser, _control, h) {
  const minutes = value => {
    const match = value.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
    if (!match) return null;
    const [, hours, part, period] = match;
    return (period ? (Number(hours) % 12) + (period.toLowerCase() === 'pm' ? 12 : 0) : Number(hours)) * 60 + Number(part);
  };
  const greeting = await h.slack(browser, 'hi there', false);
  assert.match(greeting.answer.text, /hello|hey|hi|help/i);
  assert.equal(greeting.answer.article, null);
  assert.ok(!['handoff', 'unavailable'].includes(greeting.answer.kind));
  const time = await h.slack(browser, 'what’s the time now?', false);
  const reported = minutes(time.answer.text);
  const clock = new Date();
  const local = clock.getHours() * 60 + clock.getMinutes();
  assert.notEqual(reported, null);
  assert.ok(Math.min(Math.abs(local - reported), 1440 - Math.abs(local - reported)) <= 2, time.answer.text);
  assert.ok(!['handoff', 'unavailable'].includes(time.answer.kind));
  assert.equal(time.answer.article, null);
  h.passed('Slack handles a greeting and reports local time without an IT handoff or procedural source');

  const firstAam = await h.slack(browser, 'i need AAM access');
  assert.equal(firstAam.answer.article, null);
  const aam = await h.slack(browser, '(Media Intelligence Center)', false);
  assert.equal(aam.answer.article, null);
  assert.equal(aam.thread.messages.filter(message => message.author === 'employee').length, 2);
  assert.notEqual(aam.answer.topic, groundswell.topic);
  const from = browser.records.length;
  await browser.click('slack-handoff');
  const aamTicket = (await h.modelCalls(browser, '/api/slack/handoff', from, 'AAM contextual handoff')).response.ticket;
  assert.ok(aamTicket.slack_context.includes('i need AAM access'));
  assert.ok(aamTicket.slack_context.includes('(Media Intelligence Center)'));
  h.passed('AAM’s follow-up remains attached to the original access request and survives local handoff');

  const ambiguous = await h.slack(browser, 'i need claude');
  assert.equal(ambiguous.answer.kind, 'clarify');
  assert.equal(ambiguous.answer.article, null);
  assert.match(ambiguous.answer.text, /access/i);
  assert.match(ambiguous.answer.text, /us(e|ing)/i);
  h.passed('An ambiguous Claude request asks whether the employee needs access or help using Claude');

  await h.selectView(browser, 'sources');
  const database = await until(() => browser.text('source-storage-path'), 'the isolated SQLite path in Data sources');
  assert.match(database, /verification[\\/]runs[\\/]/i);
  assert.match(database, /\.sqlite(?:3)?\b/i);
  h.passed('Data sources exposes the actual isolated SQLite storage path');
}
