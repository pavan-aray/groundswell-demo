import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function until(check, description, timeout = 15_000) {
  const end = Date.now() + timeout;
  let lastError;
  do {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(180);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${description}${lastError ? ` (${lastError.message})` : ''}`);
}

export async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function request(base, route, payload, headers = {}) {
  const options = { signal: AbortSignal.timeout(4000), headers };
  if (payload !== undefined) {
    Object.assign(options, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  }
  const response = await fetch(base + route, options);
  const body = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${route}: ${JSON.stringify(body)}`);
  return body;
}

async function startChild(command, args, cwd, directory, name) {
  const temp = join(directory, 'temp');
  await mkdir(temp, { recursive: true });
  const log = createWriteStream(join(directory, `${name}.log`), { flags: 'a' });
  const child = spawn(command, args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp },
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.once('error', error => log.write(`${error.stack}\n`));
  child.once('close', () => log.end());
  return child;
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await until(() => child.exitCode !== null || child.signalCode !== null, 'child process shutdown', 20_000);
}

export async function launchApp(root, directory, { ollamaUrl, port = undefined, extraArgs = [], legacyFixture = false }) {
  port ??= await freePort();
  const base = `http://127.0.0.1:${port}`;
  const python = process.env.GROUNDSWELL_TEST_PYTHON || (process.platform === 'win32' ? 'C:\\Python312\\python.exe' : 'python3');
  const child = await startChild(python, ['-B', 'app.py', '--port', String(port),
    '--state-dir', join(directory, 'state'), '--ollama-url', ollamaUrl, ...extraArgs], root, directory, 'app');
  try {
    await until(() => request(base, '/api/state'), 'the demo server to start');
    if (legacyFixture) {
      const fixture = await startChild(python, ['-B', 'verification/seed_legacy_fixture.py', join(directory, 'state', 'demo.sqlite3')], root, directory, 'fixture');
      await until(() => fixture.exitCode !== null || fixture.signalCode !== null, 'the isolated legacy fixture');
      if (fixture.exitCode !== 0) throw new Error(await readFile(join(directory, 'fixture.log'), 'utf8'));
    }
    return { base, port, stop: () => stopChild(child), child };
  } catch (error) {
    await stopChild(child);
    const log = await readFile(join(directory, 'app.log'), 'utf8');
    throw new Error(`${error.message}\n${log}`);
  }
}

class DevTools {
  #socket;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        clearTimeout(pending.timeout);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      }
      for (const listener of this.#listeners.get(message.method) || []) listener(message.params);
    });
    socket.addEventListener('close', () => {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Chrome closed the DevTools connection'));
      }
      this.#pending.clear();
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    return new DevTools(socket);
  }

  on(method, callback) {
    this.#listeners.set(method, [...(this.#listeners.get(method) || []), callback]);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Chrome DevTools ${method} timed out`));
      }, 12_000);
      this.#pending.set(id, { resolve, reject, timeout });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.#socket.close();
  }
}

const literal = JSON.stringify;

export async function launchChrome(root, directory, { width = 1440, height = 1000 } = {}) {
  const executable = process.env.GROUNDSWELL_TEST_CHROME || (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/usr/bin/chromium');
  const profile = join(directory, 'chrome-profile');
  const child = await startChild(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--disk-cache-dir=${join(directory, 'chrome-cache')}`, `--window-size=${width},${height}`,
    '--no-first-run', '--no-default-browser-check', '--disable-breakpad', '--disable-crash-reporter',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--disable-default-apps', '--disable-domain-reliability', '--disable-gpu',
    ...(process.env.GROUNDSWELL_TEST_NO_CHROME_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank',
  ], root, directory, 'chrome');
  let cdp;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const port = await until(async () => {
      if (!existsSync(portFile)) return false;
      return (await readFile(portFile, 'utf8')).split(/\r?\n/)[0];
    }, 'Chrome DevTools port');
    const [page] = await request(`http://127.0.0.1:${port}`, '/json/list');
    cdp = await DevTools.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  } catch (error) {
    await stopChild(child);
    throw new Error(`${error.message}\n${await readFile(join(directory, 'chrome.log'), 'utf8')}`);
  }

  const records = [];
  const exceptions = [];
  const inFlight = new Map();
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    exceptions.push(exceptionDetails.exception?.description || exceptionDetails.text);
  });
  cdp.on('Network.requestWillBeSent', ({ request, requestId, timestamp }) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      inFlight.set(requestId, { route: url.pathname, method: request.method, request: request.postData, timestamp });
    }
  });
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const record = inFlight.get(requestId);
    if (record) record.httpStatus = response.status;
  });
  cdp.on('Network.loadingFinished', async ({ requestId, timestamp }) => {
    const record = inFlight.get(requestId);
    if (!record) return;
    inFlight.delete(requestId);
    record.durationMs = Math.round((timestamp - record.timestamp) * 1000);
    delete record.timestamp;
    try {
      const { body } = await cdp.send('Network.getResponseBody', { requestId });
      record.response = JSON.parse(body);
    } catch (error) {
      record.captureError = error.message;
    }
    records.push(record);
  });

  async function evaluate(expression) {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  const selectorFor = id => `[data-testid=${literal(id)}]`;

  async function point(expression, description) {
    return until(() => evaluate(`(() => {
      const el = (${expression});
      if (!el || el.disabled || el.hidden || !el.getClientRects().length) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`), description);
  }

  async function clickPoint({ x, y }) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async function fillSelector(selector, value) {
    await until(() => evaluate(`(() => {
      const el = document.querySelector(${literal(selector)});
      if (!el || el.disabled || !el.getClientRects().length) return false;
      el.focus();
      el.value = ${literal(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value === ${literal(value)};
    })()`), selector);
  }

  async function pressKey(key, { control = false } = {}) {
    const codes = { Tab: ['Tab', 9], Home: ['Home', 36], ArrowUp: ['ArrowUp', 38], a: ['KeyA', 65] };
    const [code, windowsVirtualKeyCode] = codes[key];
    const event = { key, code, windowsVirtualKeyCode, modifiers: control ? 2 : 0 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }

  return {
    records, exceptions, evaluate,
    navigate: async url => {
      const { errorText } = await cdp.send('Page.navigate', { url });
      if (errorText) throw new Error(errorText);
      await until(() => evaluate(`location.href === ${literal(url)} && document.readyState !== 'loading'`), `navigation to ${url}`);
    },
    reload: () => cdp.send('Page.reload', { ignoreCache: true }),
    click: async id => clickPoint(await point(`document.querySelector(${literal(selectorFor(id))})`, id)),
    clickSelector: async selector => clickPoint(await point(`document.querySelector(${literal(selector)})`, selector)),
    clickText: async (text, selector = 'button, a') => clickPoint(await point(
      `[...document.querySelectorAll(${literal(selector)})].find(el => el.textContent.trim() === ${literal(text)})`, text)),
    fill: (id, value) => fillSelector(selectorFor(id), value),
    fillSelector,
    pressKey,
    insertText: text => cdp.send('Input.insertText', { text }),
    text: id => evaluate(`document.querySelector(${literal(selectorFor(id))})?.innerText || ''`),
    read: () => evaluate('document.body.innerText'),
    screenshot: async file => {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(file, Buffer.from(data, 'base64'));
    },
    close: async () => {
      try {
        await cdp.send('Browser.close');
      } catch (error) {
        if (!error.message.includes('Chrome closed')) throw error;
      } finally {
        cdp.close();
        await stopChild(child);
      }
    },
  };
}
