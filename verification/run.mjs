import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { constants } from 'node:fs';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, launchApp, launchChrome, request, until } from './chrome.mjs';
import { assertMissing, conversation, flaggedLearning, scheduledLearning } from './workflows.mjs';
import { reviewer, routingAndClock, walkthrough } from './v3.mjs';
import { evidenceV4, jiraOptIn, routingV4 } from './v4.mjs';
import { freshLearning } from './v5.mjs';
import { jiraAutomationV6, slackEvidenceV6 } from './v6.mjs';
import { reviewerOverrideV7 } from './v7.mjs';
import { incompleteReview } from './incomplete-review.mjs';
import { convertPolicyDraft, supportPolicy } from './support-policy.mjs';
import { manualFlagging } from './manual-flagging.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runDirectory = join(root, 'verification', 'runs', `workflow-${Date.now()}`);
const ollamaEndpoint = new URL(process.argv[2] || 'http://127.0.0.1:11434');
assert.ok(ollamaEndpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(ollamaEndpoint.hostname)
  && !ollamaEndpoint.username && !ollamaEndpoint.password, 'Verification only connects to loopback Ollama');
const ollamaUrl = ollamaEndpoint.origin;
const requestedCases = process.argv.slice(3);
const report = {
  createdAt: new Date().toISOString(),
  platform: `${os.platform()} ${os.release()}`, cpu: os.cpus()[0]?.model,
  logicalProcessors: os.availableParallelism(), memoryGiB: Math.round(os.totalmem() / 1024 ** 3),
  assertions: [], inferences: [], observations: [], errors: [],
};
await mkdir(runDirectory, { recursive: true });

function passed(label) {
  report.assertions.push(label);
  console.log(`PASS  ${label}`);
}

function observe(label, result) {
  report.observations.push({ label, result });
}

async function modelCalls(browser, route, from, description) {
  const result = await until(() => browser.records.slice(from).find(record => record.route === route && record.method === 'POST'
    && (record.response || record.captureError)), description, 55_000);
  assert.equal(result.httpStatus, 200, `${description} failed: ${JSON.stringify(result.response)}`);
  assert.ok(result.response, result.captureError);
  return result;
}

function inference(channel, question, answer, record = {}) {
  if (answer.model_status === 'not_needed') {
    assert.equal(answer.elapsed_ms, null);
  } else {
    assert.equal(answer.model, 'qwen3:1.7b');
    assert.ok(Number.isInteger(answer.elapsed_ms) || answer.kind === 'unavailable');
  }
  const result = { channel, question, kind: answer.kind, intent: answer.intent, topic: answer.topic,
    elapsedMs: answer.elapsed_ms, loadMs: answer.load_ms, inferenceMs: answer.inference_ms, browserMs: record.durationMs,
    article: answer.article, modelStatus: answer.model_status, matchStatus: answer.match_status,
    requestId: answer.request_id, recognition: answer.recognition };
  report.inferences.push(result);
  const resultTiming = Number.isInteger(answer.elapsed_ms) ? `${answer.elapsed_ms} ms` : answer.model_status;
  console.log(`CALL  ${channel} ${JSON.stringify(question)} → ${answer.kind} (${resultTiming})`);
  return answer;
}

async function workspace(browser) {
  return browser.evaluate("document.querySelector('#workspace')?.innerText || ''");
}

async function contains(browser, piece) {
  return until(async () => (await workspace(browser)).includes(piece), `visible text ${JSON.stringify(piece)}`);
}

async function state(app) {
  const result = await request(app.base, '/api/state');
  return result.state || result;
}

async function selectView(browser, view) {
  const selected = () => browser.evaluate(`document.querySelector('[data-testid="nav-${view}"]')?.getAttribute('aria-current') === 'page'`);
  if (!await selected()) {
    await browser.click(`nav-${view}`);
    await until(selected, `navigation to ${view}`);
  }
  await workspaceIdle(browser);
}

async function workspaceIdle(browser) {
  await until(() => browser.evaluate("!document.querySelector('#workspace')?.hasAttribute('aria-busy')"), 'the workspace to finish rendering');
}

async function slack(browser, text, fresh = true) {
  await selectView(browser, 'slack');
  if (fresh) {
    const from = browser.records.length;
    await browser.click('slack-new');
    const created = await modelCalls(browser, '/api/slack/thread', from, 'a clean Slack thread');
    await until(() => browser.evaluate(`location.hash === '#slack/${created.response.thread.id}'`), 'the new Slack thread to open');
    await workspaceIdle(browser);
  }
  const from = browser.records.length;
  await browser.fill('slack-input', text);
  await browser.click('slack-send');
  const record = await modelCalls(browser, '/api/slack/send', from, 'Slack employee reply');
  const { thread } = record.response;
  const reply = thread.messages.findLast(message => message.author === 'dottie');
  const answer = inference('Slack', text, reply.answer, record);
  await contains(browser, answer.text.split('\n')[0]);
  return { thread, answer, record };
}

async function jiraIntake(browser, text, { fromEmpty = false, automatic = false } = {}) {
  await selectView(browser, 'jira');
  if (fromEmpty) await browser.clickSelector('[data-testid="jira-empty"] [data-testid="jira-new"]');
  else await browser.click('jira-new');
  const from = browser.records.length;
  await browser.fill('jira-input', text);
  await browser.click('jira-create');
  const record = await modelCalls(browser, '/api/jira/create', from, 'new simulated Jira intake');
  const { ticket } = record.response;
  await until(() => browser.evaluate(`location.hash === '#jira/${ticket.key}'`), `selected Jira ticket ${ticket.key}`);
  await workspaceIdle(browser);
  if (automatic) assert.ok(ticket.dottie_automation, 'Automatic Jira intake must track its own job');
  else {
    assert.equal(ticket.suggestion, null);
    assert.equal(ticket.model_requests.length, 0);
  }
  assert.equal(ticket.replies.length, 0);
  return { ticket, record };
}

async function jiraUse(browser, intake) {
  const from = browser.records.length;
  await browser.click('jira-use-dottie');
  const record = await modelCalls(browser, '/api/jira/ask', from, 'an explicit Use Dottie request');
  const { ticket } = record.response;
  const answer = inference('Jira', intake.ticket.question, ticket.suggestion, record);
  await until(() => browser.text('jira-suggestion'), `private Dottie suggestion for ${ticket.key}`);
  await contains(browser, answer.text.split('\n')[0]);
  assert.equal(ticket.key, intake.ticket.key);
  assert.equal(ticket.owner, intake.ticket.owner);
  assert.equal(ticket.status, intake.ticket.status);
  assert.equal(ticket.replies.length, 0);
  return { ticket, answer, record };
}

async function jira(browser, text) {
  return jiraUse(browser, await jiraIntake(browser, text));
}

async function jiraDiagnostics(browser, model, match) {
  await browser.click('jira-diagnostics');
  await until(async () => (await browser.text('diagnostic-request-status')).includes(model), `request diagnostics showing ${model}`);
  assert.equal(await browser.text('diagnostic-match-status'), match);
  await browser.clickSelector('dialog [data-action="modal-close"]');
}

async function runManualReview(browser) {
  const from = browser.records.length;
  await selectView(browser, 'knowledge');
  await browser.click('review-run');
  return (await modelCalls(browser, '/api/review/run', from, 'the manual knowledge review')).response.run;
}

async function selectProposal(browser, key) {
  await selectView(browser, 'knowledge');
  const hash = `#knowledge/${key}`;
  if (!await browser.evaluate(`location.hash === ${JSON.stringify(hash)}`)) {
    await browser.clickSelector(`[data-testid="proposal-link"][href="${hash}"]`);
    await until(() => browser.evaluate(`location.hash === ${JSON.stringify(hash)}`), `opened proposal ${key}`);
  }
}

async function saveProposal(browser, steps, key) {
  await selectProposal(browser, key);
  await browser.click('proposal-edit');
  await browser.fill('proposal-steps', steps);
  const from = browser.records.length;
  await browser.click('proposal-save');
  return (await modelCalls(browser, '/api/review/edit', from, 'saved article draft')).response.proposal;
}

async function forwardOllama(port, onChat = undefined) {
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      if (!['/api/tags', '/api/chat'].includes(incoming.url)) {
        outgoing.writeHead(404).end();
        return;
      }
      const parts = [];
      for await (const part of incoming) parts.push(part);
      if (incoming.url === '/api/chat' && incoming.method === 'POST') await onChat?.();
      const response = await fetch(ollamaUrl + incoming.url, {
        method: incoming.method, body: parts.length ? Buffer.concat(parts) : undefined,
        headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(40_000),
      });
      outgoing.writeHead(response.status, { 'Content-Type': 'application/json' });
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      outgoing.writeHead(502, { 'Content-Type': 'application/json' });
      outgoing.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(port, '127.0.0.1', resolve);
  });
  return proxy;
}

async function outage(browser, { app, modelPort, directory }) {
  const question = 'wheres groundswell';
  const jiraOutage = await jira(browser, question);
  assert.equal(jiraOutage.ticket.question, question);
  assert.equal(jiraOutage.answer.kind, 'unavailable');
  assert.equal(jiraOutage.answer.model_status, 'connection_error');
  assert.equal(jiraOutage.answer.match_status, 'not_attempted');
  assert.ok(jiraOutage.ticket.model_requests.length);
  await browser.screenshot(join(directory, 'jira-ollama-unavailable.png'));
  await jiraDiagnostics(browser, 'Could not connect to Ollama', 'Article match skipped');

  const result = await slack(browser, 'Where can I get to the matching gift app?', false);
  assert.equal(result.answer.kind, 'unavailable');
  assert.equal(result.answer.model_status, 'connection_error');
  assert.equal(result.answer.match_status, 'not_attempted');
  assert.equal(result.answer.elapsed_ms, null);
  assert.match(result.answer.reason, new RegExp(`127\\.0\\.0\\.1:${modelPort}`));
  await browser.click('model-open');
  await until(async () => (await browser.read()).includes(`127.0.0.1:${modelPort}`), 'actual dead endpoint in diagnostics');
  await browser.screenshot(join(directory, 'outage-diagnostics.png'));
  await browser.clickSelector('dialog [data-action="modal-close"]');
  const from = browser.records.length;
  await browser.click('slack-handoff');
  const ticket = (await modelCalls(browser, '/api/slack/handoff', from, 'human handoff during outage')).response.ticket;
  assert.equal(ticket.origin, 'slack');
  assert.equal(ticket.suggestion, null);
  passed('A disconnected Ollama is distinct from no published match in Jira, and Slack keeps human handoff');

  const proxy = await forwardOllama(modelPort);
  try {
    const retryFrom = browser.records.length;
    await browser.click('slack-retry');
    const retry = await modelCalls(browser, '/api/slack/retry', retryFrom, 'Slack model retry after connection recovery');
    const { thread } = retry.response;
    assert.equal(thread.messages.length, 2);
    assert.equal(thread.ticket_key, ticket.key);
    const answer = inference('Slack Retry', thread.messages[0].text, thread.messages[1].answer, retry);
    assertMissing(answer);
    assert.equal(answer.topic, 'groundswell_access');
    assert.equal((await request(app.base, '/api/model')).available, true);
    passed('Retry reaches real Qwen after recovery without duplicating the Slack message or handoff');

    await selectView(browser, 'jira');
    await browser.clickSelector(`[data-testid="jira-ticket"][href="#jira/${jiraOutage.ticket.key}"]`);
    await until(() => browser.evaluate(`location.hash === '#jira/${jiraOutage.ticket.key}'`), 'the original Jira request');
    const jiraFrom = browser.records.length;
    await browser.click('jira-ask');
    const jiraRetry = await modelCalls(browser, '/api/jira/ask', jiraFrom, 'same Jira ticket retry with restored Ollama');
    const updated = jiraRetry.response.ticket;
    assert.equal(updated.key, jiraOutage.ticket.key);
    assert.equal(updated.question, question);
    assert.equal(updated.model_requests.length, jiraOutage.ticket.model_requests.length + 1);
    assert.equal(updated.replies.length, 0);
    assertMissing(inference('Jira Retry', question, updated.suggestion, jiraRetry));
    assert.match(await browser.text('jira-suggestion'), /private/i);
    await jiraDiagnostics(browser, 'Classified by local Qwen', 'No matching approved article');
    assert.equal((await state(app)).tickets.filter(row => row.question === question).length, 1);
    passed('Jira retries the same literal request and logs both attempts without sending an employee reply');
  } finally {
    await new Promise(resolve => proxy.close(resolve));
  }
}

async function timeout(browser, { modelPort }) {
  const delayed = createServer((_request, _response) => {});
  await new Promise((resolve, reject) => {
    delayed.once('error', reject);
    delayed.listen(modelPort, '127.0.0.1', resolve);
  });
  try {
    const result = await slack(browser, 'Where can I find Groundswell?', false);
    assert.equal(result.answer.kind, 'unavailable');
    assert.equal(result.answer.elapsed_ms, null);
    assert.equal(result.answer.model_status, 'timeout');
    assert.equal(result.answer.match_status, 'not_attempted');
    assert.match(result.answer.reason, /timed out/i);
    await browser.click('model-open');
    await until(async () => (await browser.read()).includes('Local Ollama timed out'), 'the true model timeout in diagnostics');
    assert.equal(await browser.text('slack-retry'), 'Retry');
    assert.equal(await browser.text('slack-handoff'), 'Get IT help');
    passed('An actual HTTP read timeout is visible with Retry and human handoff');
  } finally {
    delayed.closeAllConnections();
    await new Promise(resolve => delayed.close(resolve));
  }
}

async function runCase(name, test) {
  if (requestedCases.length && !requestedCases.includes(name)) return;
  const directory = join(runDirectory, name);
  await mkdir(directory, { recursive: true });
  const clone = join(root, 'verification', 'runs', 'v6-evidence-source', 'demo.sqlite3');
  const usesEvidenceClone = name === 'v6-evidence' && process.env.GROUNDSWELL_TEST_RECREATE_EVIDENCE !== '1'
    && await stat(clone).then(file => file.isFile(), () => false);
  if (usesEvidenceClone) {
    await mkdir(join(directory, 'state'), { recursive: true });
    await copyFile(clone, join(directory, 'state', 'demo.sqlite3'), constants.COPYFILE_EXCL);
  }
  const modelPort = ['outage', 'timeout', 'jira-opt-in', 'v6-automation'].includes(name) ? await freePort() : undefined;
  const config = { ollamaUrl: modelPort ? `http://127.0.0.1:${modelPort}` : ollamaUrl,
    extraArgs: name === 'timeout' ? ['--no-sheet', '--model-timeout', '0.8'] : ['--no-sheet'],
    legacyFixture: ['acceptance', 'timer', 'jira-opt-in'].includes(name) };
  const control = {
    directory, modelPort, usesEvidenceClone, app: await launchApp(root, directory, config),
    async restart() {
      await this.app.stop();
      this.app = await launchApp(root, directory, { ...config, port: this.app.port, legacyFixture: false });
    },
  };
  let browser;
  try {
    if (!name.startsWith('v6-')) await request(control.app.base, '/api/jira/settings', { auto_dottie: false });
    browser = await launchChrome(root, directory);
    report.browser ??= await browser.evaluate('navigator.userAgent');
    await browser.navigate(`${control.app.base}/`);
    await until(() => browser.evaluate("Boolean(document.querySelector('.nav a[aria-current=\"page\"]'))"),
      'the browser workspace to finish initializing');
    await test(browser, control);
    assert.deepEqual(browser.exceptions, []);
  } catch (error) {
    report.errors.push({ case: name, error: error.stack, browserExceptions: browser?.exceptions });
    console.error(`FAIL  ${name}\n${error.stack}`);
    if (browser) {
      await browser.screenshot(join(directory, 'failure.png')).catch(() => {});
      await writeFile(join(directory, 'failure-ui.txt'), await browser.read().catch(() => ''), 'utf8');
    }
  } finally {
    try {
      if (browser) {
        await writeFile(join(directory, 'browser-posts.json'), JSON.stringify(
          browser.records.filter(record => record.method === 'POST'), null, 2), 'utf8');
        await browser.close();
      }
    } finally {
      await control.app.stop();
    }
  }
}

if (!requestedCases.length || requestedCases.some(name => !['timeout', 'incomplete-review', 'support-policy-conversion'].includes(name))) {
  const tags = await request(ollamaUrl, '/api/tags');
  assert.ok(tags.models.some(model => (model.name || model.model) === 'qwen3:1.7b'), 'Qwen3 1.7B must be available');
}

const helpers = { passed, observe, inference, modelCalls, contains, state, selectView, workspaceIdle,
  slack, jira, jiraIntake, jiraUse, jiraDiagnostics, runManualReview, selectProposal, saveProposal, forwardOllama };
const withHelpers = test => (browser, control) => test(browser, control, helpers);
const workflows = {
  acceptance: withHelpers(flaggedLearning), timer: withHelpers(scheduledLearning),
  conversation: withHelpers(conversation), outage, timeout,
  'routing-clock': withHelpers(routingAndClock), reviewer: withHelpers(reviewer), walkthrough: withHelpers(walkthrough),
  'v4-routing': withHelpers(routingV4), 'v4-evidence': withHelpers(evidenceV4), 'jira-opt-in': withHelpers(jiraOptIn),
  'v5-fresh': withHelpers(freshLearning),
  'v6-evidence': withHelpers(slackEvidenceV6), 'v6-automation': withHelpers(jiraAutomationV6),
  'v7-override': withHelpers(reviewerOverrideV7),
  'incomplete-review': withHelpers(incompleteReview),
  'support-policy': withHelpers(supportPolicy),
  'support-policy-conversion': withHelpers(convertPolicyDraft),
  'manual-flagging': withHelpers(manualFlagging),
};
for (const caseName of requestedCases) assert.ok(Object.hasOwn(workflows, caseName), `Unknown verification case ${caseName}`);
for (const [name, test] of Object.entries(workflows)) {
  try {
    await runCase(name, test);
  } catch (error) {
    report.errors.push({ case: name, error: error.stack });
    console.error(error.stack);
  }
}

await writeFile(join(runDirectory, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`Browser report ${join(runDirectory, 'report.json')}`);
if (report.errors.length) process.exitCode = 1;
