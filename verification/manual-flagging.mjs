import assert from 'node:assert/strict';
import { join } from 'node:path';
import { until } from './chrome.mjs';

const question = 'How do I find Groundswell for donation matching?';
const steps = 'got to the fictional demo launcher > Demo Apps > Groundswell';

async function action(browser, id, route, description, h) {
  const from = browser.records.length;
  await browser.click(id);
  return (await h.modelCalls(browser, route, from, description)).response;
}

async function resolveStep(browser, fixture, flag, h) {
  const intake = await h.jiraIntake(browser, fixture.question);
  await browser.clickSelector('[data-testid="jira-resolution"] summary');
  const values = {
    kind: 'reusable', topic: fixture.topic, steps: fixture.steps,
    applicability: `Fictional employees looking for ${fixture.topic} in the demo launcher.`,
    confirmation: `I followed the fictional menu and saw the ${fixture.topic} training page open.`,
  };
  for (const [name, value] of Object.entries(values)) {
    await browser.fillSelector(`form[data-form="jira-resolve"] [name="${name}"]`, value);
  }
  const id = flag ? 'jira-resolve-flag' : 'jira-resolve';
  const result = await action(browser, id, '/api/jira/resolve', `the local ${flag ? 'resolve-and-flag' : 'unflagged resolution'}`, h);
  assert.equal(result.ticket.key, intake.ticket.key);
  assert.equal(result.ticket.status, 'resolved');
  assert.equal(result.ticket.flagged, flag);
  assert.equal(result.ticket.resolution.steps, fixture.steps);
  assert.equal(result.ticket.resolution.kind, 'reusable');
  return result;
}

function assertLinkedDraft({ticket, proposal}) {
  assert.equal(ticket.flagged, true);
  assert.equal(ticket.linked_proposal.key, proposal.key);
  assert.equal(proposal.source_key, ticket.key);
  assert.equal(proposal.resolution_id, ticket.resolution.id);
  assert.equal(proposal.trigger, 'flag');
  assert.equal(proposal.review_status, 'awaiting_review');
  assert.equal(proposal.status, 'draft');
  assert.equal(proposal.active_revision, null);
  assert.deepEqual(proposal.revisions, []);
  assert.deepEqual(proposal.evidence_gaps, []);
  assert.equal(proposal.publishable, true);
  assert.equal(proposal.draft.steps, ticket.resolution.steps);
}

async function assertJiraFeedback(browser, ticket, proposal) {
  const feedback = `${proposal.key} linked · Awaiting review.`;
  await until(() => browser.evaluate(`document.querySelector('#notice')?.innerText.includes(${JSON.stringify(feedback)})`),
    'visible linked proposal feedback');
  await until(async () => (await browser.text('jira-evidence')).includes('becomes available to Dottie after publication.'),
    'the ticket explanation about publication');
  const link = `[data-testid="jira-evidence"] a[href="#knowledge/${proposal.key}"]`;
  assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(link)})?.innerText.trim()`), proposal.key);
  assert.equal(await browser.evaluate('location.hash'), `#jira/${ticket.key}`);
}

export async function manualFlagging(browser, {app, directory}, h) {
  assert.deepEqual((await h.state(app)).proposals, []);
  const prior = await resolveStep(browser, {question, topic:'Groundswell', steps}, false, h);
  assert.ok(!prior.proposal);
  assert.ok(!prior.ticket.linked_proposal);
  assert.deepEqual((await h.state(app)).proposals, []);
  assert.match(await browser.text('jira-flag'), /Flag resolution for Dottie/i);

  const manually = await action(browser, 'jira-flag', '/api/jira/flag', 'click Flag resolution for Dottie', h);
  assert.equal(manually.ticket.key, prior.ticket.key);
  assert.deepEqual(manually.ticket.resolution, prior.ticket.resolution);
  assert.deepEqual(manually.ticket.history, prior.ticket.history);
  assertLinkedDraft(manually);
  await assertJiraFeedback(browser, manually.ticket, manually.proposal);
  assert.ok(!browser.records.some(record => record.route === '/api/review/run'));
  await browser.screenshot(join(directory, 'manually-flagged-before-review-run.png'));
  h.passed('Flag resolution for Dottie creates a linked draft and visible Awaiting review feedback on the same Jira ticket before any scanner runs');

  const before = await h.slack(browser, question, false);
  assert.equal(before.answer.model_status, 'completed');
  assert.equal(before.answer.article, null);
  assert.ok(!before.answer.text.includes(steps));
  const scan = await h.runManualReview(browser);
  assert.equal(scan.trigger, 'manual');
  assert.equal(scan.created, 0);
  assert.equal(scan.already_present, 1);
  const keep = (await h.state(app)).proposals;
  assert.equal(keep.length, 1);
  assert.equal(keep[0].id, manually.proposal.id);
  assert.equal(keep[0].trigger, 'flag');
  assert.equal(keep[0].active_revision, null);
  h.passed('A flagged draft stays out of Dottie’s responses and Run review now adds no duplicate');

  await h.selectProposal(browser, manually.proposal.key);
  const approved = (await action(browser, 'proposal-publish', '/api/review/approve', 'publish breadcrumbs through ordinary review', h)).proposal;
  assert.equal(approved.id, manually.proposal.id);
  assert.equal(approved.active_revision, 1);
  assert.equal(approved.revisions[0].steps, steps);
  assert.ok(!approved.revisions[0].approval_override);
  const slack = await h.slack(browser, question);
  await h.contains(browser, steps);
  const jira = await h.jira(browser, 'Where do I open the Groundswell donation matching app?');
  await h.contains(browser, steps);
  for (const result of [slack, jira]) {
    assert.equal(result.answer.model_status, 'completed');
    assert.equal(result.answer.kind, 'article');
    assert.equal(result.answer.text, steps);
    assert.equal(result.answer.article.key, approved.key);
    assert.equal(result.answer.article.revision, 1);
  }
  assert.deepEqual(slack.answer.article, jira.answer.article);
  assert.deepEqual(jira.ticket.replies, []);
  await browser.screenshot(join(directory, 'published-breadcrumbs-in-private-jira.png'));
  h.passed('Ordered breadcrumbs beginning with “got to” qualify normally and publish exact text in fresh Slack and private Jira replies');

  const direct = await resolveStep(browser, {
    question: 'Where can I find Claude in the fictional launcher?', topic:'Claude',
    steps:'go to the fictional demo launcher > Training Tools > Claude',
  }, true, h);
  assertLinkedDraft(direct);
  await assertJiraFeedback(browser, direct.ticket, direct.proposal);
  assert.equal((await h.state(app)).proposals.length, 2);
  h.observe('Flagging and publication', {
    manual: {ticket:manually.ticket.key, proposal:manually.proposal.key, trigger:manually.proposal.trigger},
    laterScan:scan, publishedRevision:slack.answer.article,
    direct: {ticket:direct.ticket.key, proposal:direct.proposal.key, trigger:direct.proposal.trigger},
  });
  h.passed('Resolve and flag creates its own linked Awaiting review draft and shows the same confirmation');
}
