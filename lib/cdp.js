import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Minimal Chrome DevTools Protocol client with zero dependencies.
 * Uses the native `WebSocket` of Node >= 22 and the DevTools HTTP endpoints
 * (`/json/new`, `/json/close`) for page-target management, so no flattened
 * sessions are needed: every page gets its own page-level WebSocket.
 *
 * Two ways to get a browser:
 *   - `HeadlessBrowser.launch()`  spawns a dedicated headless Chrome.
 *   - `HeadlessBrowser.attach()`  attaches to an already-running Chrome whose
 *     browser WebSocket URL is known (for example the ego-local backing browser),
 *     creating and closing its own page targets only.
 * @module lib/cdp
 */

/** Chrome 145 desktop Linux UA; the same string the ego-local browser reports. */
export const DEFAULT_UA =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

/** Error carrying a stable code so callers can route on the failure kind. */
export class CdpError extends Error {
	/**
	 * @param message - human-readable detail.
	 * @param code - stable machine-routable code.
	 * @param options - forwarded to `Error` (for example `{ cause }`).
	 */
	constructor(message, code, options) {
		super(message, options);
		this.name = 'CdpError';
		this.code = code;
	}
}

/** Sleep for `ms` milliseconds; resolves early when `signal` aborts. */
export function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener?.('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new CdpError('aborted', 'ABORTED', { cause: signal.reason }));
		};
		if (signal?.aborted) return onAbort();
		signal?.addEventListener?.('abort', onAbort, { once: true });
	});
}

/** Reject a never-settling promise after `ms`; `label` names the step in the error. */
export function withTimeout(promise, ms, label, signal) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new CdpError(`${label} timed out after ${ms} ms`, 'TIMEOUT')), ms);
	});
	const abort = new Promise((_, reject) => {
		if (signal?.aborted) reject(new CdpError(`${label} aborted`, 'ABORTED', { cause: signal.reason }));
		signal?.addEventListener?.('abort', () => reject(new CdpError(`${label} aborted`, 'ABORTED', { cause: signal.reason })), { once: true });
	});
	return Promise.race([promise, timeout, abort]).finally(() => clearTimeout(timer));
}

/** Page-level CDP connection over one WebSocket. */
export class CdpConnection {
	constructor(socket) {
		this.socket = socket;
		this.nextId = 1;
		this.pending = new Map();
		this.listeners = new Map();
		socket.addEventListener('message', (event) => this.onMessage(event));
		socket.addEventListener('close', () => this.rejectAll(new CdpError('DevTools connection closed', 'CLOSED')));
		socket.addEventListener('error', () => this.rejectAll(new CdpError('DevTools connection error', 'CLOSED')));
	}

	/**
	 * Open a page-level connection.
	 * @param url - the target's `webSocketDebuggerUrl`.
	 * @param timeoutMs - handshake timeout.
	 * @returns the connected client.
	 */
	static connect(url, timeoutMs = 10000) {
		return withTimeout(
			new Promise((resolve, reject) => {
				const socket = new WebSocket(url);
				socket.addEventListener('open', () => resolve(new CdpConnection(socket)), { once: true });
				socket.addEventListener('error', () => reject(new CdpError(`cannot connect to ${url}`, 'CONNECT')), { once: true });
			}),
			timeoutMs,
			'DevTools connect',
		);
	}

	/** @returns {boolean} true while the socket is open. */
	get isOpen() {
		return this.socket.readyState === WebSocket.OPEN;
	}

	/** Send one command and await its result; protocol errors reject with `CdpError`. */
	send(method, params = {}) {
		if (!this.isOpen) return Promise.reject(new CdpError(`cannot send ${method}: connection closed`, 'CLOSED'));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, method });
			this.socket.send(JSON.stringify({ id, method, params }));
		});
	}

	/** Register an event listener; returns its disposer. */
	on(event, handler) {
		const set = this.listeners.get(event) ?? new Set();
		set.add(handler);
		this.listeners.set(event, set);
		return () => set.delete(handler);
	}

	/** Resolve on the next `event`, or reject after `timeoutMs`. */
	waitEvent(event, timeoutMs, signal) {
		const dispose = this.on(event, () => {
			dispose();
			resolve();
		});
		let resolve;
		const promise = new Promise((r) => {
			resolve = r;
		});
		return withTimeout(promise, timeoutMs, `${event} event`, signal).finally(dispose);
	}

	/** Close the socket; pending commands reject. */
	close() {
		try {
			this.socket.close();
		} catch {
			// already closed
		}
		this.rejectAll(new CdpError('connection closed by client', 'CLOSED'));
	}

	onMessage(event) {
		let message;
		try {
			message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
		} catch {
			return;
		}
		if (message.id !== undefined) {
			const entry = this.pending.get(message.id);
			if (entry === undefined) return;
			this.pending.delete(message.id);
			if (message.error) entry.reject(new CdpError(`${entry.method}: ${message.error.message}`, message.error.code === -32001 ? 'CLOSED' : 'PROTOCOL'));
			else entry.resolve(message.result ?? {});
			return;
		}
		for (const handler of this.listeners.get(message.method) ?? []) {
			try {
				handler(message.params ?? {});
			} catch {
				// listener errors never affect the connection
			}
		}
	}

	rejectAll(error) {
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			entry.reject(error);
		}
	}
}

/** One page target: navigate, evaluate, close. */
export class Page {
	/**
	 * @param connection - page-level CDP connection.
	 * @param targetId - DevTools target id used by `/json/close`.
	 * @param closeUrl - HTTP endpoint that closes this target.
	 */
	constructor(connection, targetId, closeUrl) {
		this.connection = connection;
		this.targetId = targetId;
		this.closeUrl = closeUrl;
	}

	/**
	 * Enable domains and apply the UA override.
	 * @param options - `userAgent` overrides `navigator.userAgent` and the request UA; omit to keep the browser's own.
	 */
	async init({ userAgent, acceptLanguage = 'en-US,en;q=0.9,ko;q=0.8', platform = 'Linux x86_64', blockUrls = [] } = {}) {
		await this.connection.send('Page.enable');
		await this.connection.send('Runtime.enable');
		if (blockUrls.length > 0) {
			// Never fetch images, fonts, media, or trackers: SERP text does not need them, and
			// skipping them cuts both page weight and renderer memory.
			await this.connection.send('Network.enable').catch(() => {});
			await this.connection.send('Network.setBlockedURLs', { urls: blockUrls }).catch(() => {});
		}
		if (userAgent !== undefined) {
			await this.connection.send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage, platform });
		}
	}

	/**
	 * Navigate and wait until the page settled.
	 * Resolves after `Page.loadEventFired` (or a frame-stopped-loading fallback), then
	 * polls up to `waitForMs` for `waitSelector` to appear, and finally sleeps `settleMs`.
	 * @returns the final `location.href`.
	 */
	async goto(url, { timeoutMs = 15000, waitSelector, waitForMs = 4000, settleMs = 500, signal } = {}) {
		const loaded = this.connection.waitEvent('Page.loadEventFired', timeoutMs, signal).catch((error) => {
			if (error.code === 'ABORTED') throw error;
			return undefined; // navigation may finish without the event (same-document, timeout): keep going
		});
		const result = await this.connection.send('Page.navigate', { url });
		if (result.errorText) throw new CdpError(`navigation failed: ${result.errorText}`, 'NAVIGATION', { cause: signal?.aborted ? signal.reason : undefined });
		await loaded;
		if (waitSelector) {
			const deadline = Date.now() + waitForMs;
			while (Date.now() < deadline) {
				if ((await this.evaluate(`!!document.querySelector(${JSON.stringify(waitSelector)})`)) === true) break;
				await sleep(150, signal);
			}
		}
		if (settleMs > 0) await sleep(settleMs, signal);
		return this.evaluate('location.href');
	}

	/**
	 * Evaluate `expression` in the page and return its by-value result.
	 * Exceptions inside the page reject with `CdpError` code `EVAL`.
	 */
	async evaluate(expression) {
		const result = await this.connection.send('Runtime.evaluate', {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (result.exceptionDetails) {
			const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluation failed';
			throw new CdpError(`page evaluation failed: ${text.split('\n')[0]}`, 'EVAL');
		}
		return result.result?.value;
	}

	/**
	 * Resolve a redirector URL (for example Google's `/goto?url=…`) to its final target
	 * without rendering the destination: capture the redirect that answers exactly this
	 * navigation and stop loading. The page can be reused for the next call.
	 * @returns the final URL, or undefined when no redirect was observed within `timeoutMs`.
	 */
	async resolveRedirect(url, { timeoutMs = 8000, signal } = {}) {
		await this.connection.send('Network.enable');
		let resolveRedirected;
		const redirected = new Promise((resolve) => {
			resolveRedirected = resolve;
		});
		const dispose = this.connection.on('Network.requestWillBeSent', (params) => {
			if (params.redirectResponse !== undefined && params.redirectResponse.url.startsWith(url.split('?')[0]) && params.request?.url?.startsWith('http')) resolveRedirected(params.request.url);
		});
		await this.connection.send('Page.navigate', { url }).catch(() => {});
		try {
			return await withTimeout(redirected, timeoutMs, 'redirect resolution', signal).catch(() => undefined);
		} finally {
			dispose();
			await this.connection.send('Page.stopLoading').catch(() => {});
		}
	}

	/** Close this page target; never throws. */
	async close() {
		this.connection.close();
		if (this.closeUrl) {
			try {
				await fetch(this.closeUrl);
			} catch {
				// the browser may already be gone
			}
		}
	}
}

/** A Chrome instance to create page targets in. */
export class HeadlessBrowser {
	constructor({ httpBase, browserWsUrl, process = undefined, profileDir = undefined, logger = undefined, own = true }) {
		this.httpBase = httpBase;
		this.browserWsUrl = browserWsUrl;
		this.process = process;
		this.profileDir = profileDir;
		this.logger = logger;
		this.own = own;
		this.browser = undefined;
		this.lastUsed = Date.now();
	}

	/**
	 * Spawn a dedicated headless Chrome.
	 * @param options - `chromePath`, `profileDir`, `userAgent`, `extraArgs`, `timeoutMs`, `logger`.
	 * @returns the started browser.
	 * @throws {CdpError} `LAUNCH` when Chrome exits before the DevTools endpoint appears.
	 */
	static async launch({ chromePath, profileDir, userAgent = DEFAULT_UA, extraArgs = [], timeoutMs = 15000, logger }) {
		const dir = profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-web-search-router-'));
		const args = [
			'--headless=new',
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-dev-shm-usage',
			'--disable-background-networking',
			'--window-size=1366,900',
			'--remote-debugging-port=0',
			`--user-data-dir=${dir}`,
			...(userAgent ? [`--user-agent=${userAgent}`] : []),
			'about:blank',
			...extraArgs,
		];
		const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		// Safety net: never leave a spawned Chrome behind when this process exits without disposing.
		process.once('exit', killOnExit);
		function killOnExit() {
			try {
				child.kill('SIGKILL');
			} catch {
				// already gone
			}
		}
		const wsUrl = await new Promise((resolve, reject) => {
			let buffer = '';
			const timer = setTimeout(() => finish(new CdpError(`Chrome did not expose DevTools within ${timeoutMs} ms`, 'LAUNCH')), timeoutMs);
			const finish = (error, url) => {
				clearTimeout(timer);
				error ? reject(error) : resolve(url);
			};
			child.stderr.on('data', (chunk) => {
				buffer += chunk.toString();
				const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
				if (match) finish(undefined, match[1]);
			});
			child.on('exit', (code, signal) => finish(new CdpError(`Chrome exited early (code ${code}, signal ${signal})`, 'LAUNCH')));
			child.on('error', (error) => finish(new CdpError(`Chrome spawn failed: ${String(error)}`, 'LAUNCH', { cause: error })));
		}).catch((error) => {
			child.kill('SIGKILL');
			throw error;
		});
		const url = new URL(wsUrl);
		return new HeadlessBrowser({
			httpBase: `http://${url.host}`,
			browserWsUrl: wsUrl,
			process: child,
			profileDir: profileDir ? undefined : dir,
			logger,
			own: true,
		});
	}

	/**
	 * Attach to a running Chrome from its browser WebSocket URL (for example the ego-local backing browser).
	 * Only page targets created through `newPage()` are touched.
	 */
	static async attach({ browserWsUrl, logger, timeoutMs = 10000 }) {
		const url = new URL(browserWsUrl);
		const httpBase = `http://${url.host}`;
		const response = await withTimeout(fetch(`${httpBase}/json/version`), timeoutMs, 'DevTools version probe');
		if (!response.ok) throw new CdpError(`DevTools endpoint ${httpBase} answered HTTP ${response.status}`, 'CONNECT');
		return new HeadlessBrowser({ httpBase, browserWsUrl, logger, own: false });
	}

	/**
	 * Open a new page target and connect to it.
	 * @returns {Promise<Page>} a connected page with domains enabled.
	 */
	async newPage(init = {}, signal) {
		this.lastUsed = Date.now();
		const response = await withTimeout(fetch(`${this.httpBase}/json/new?about:blank`, { method: 'PUT' }), 10000, 'DevTools new target', signal);
		if (!response.ok) throw new CdpError(`DevTools new target answered HTTP ${response.status}`, 'CONNECT');
		const target = await response.json();
		const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
		const page = new Page(connection, target.id, `${this.httpBase}/json/close/${target.id}`);
		try {
			await page.init(init);
		} catch (error) {
			await page.close();
			throw error;
		}
		return page;
	}

	/**
	 * Run `fn(page)` in a fresh page that is always closed afterwards.
	 * `init` is forwarded to `Page.init()` (`userAgent` undefined keeps the browser's own).
	 */
	async withPage(fn, init = {}, signal) {
		const page = await this.newPage(init, signal);
		try {
			return await fn(page);
		} finally {
			await page.close();
		}
	}

	/** Close the browser connection and, when this instance spawned Chrome, the process and its temp profile. */
	async close() {
		if (this.own && this.process) {
			const child = this.process;
			await new Promise((resolve) => {
				const timer = setTimeout(() => resolve(), 3000);
				child.once('exit', () => {
					clearTimeout(timer);
					resolve();
				});
				try {
					CdpConnection.connect(this.browserWsUrl, 2000).then((c) => c.send('Browser.close').catch(() => {}).finally(() => c.close())).catch(() => {});
				} catch {
					// fall through to kill
				}
				child.kill('SIGTERM');
			});
			if (child.exitCode === null) child.kill('SIGKILL');
		}
		if (this.own && this.profileDir) removeProfileDir(this.profileDir);
	}
}

/**
 * Remove a spawned Chrome's temp profile; renderer children may briefly recreate
 * files after the browser process exits, so retry once after a short delay.
 */
function removeProfileDir(dir) {
	const options = { recursive: true, force: true };
	try {
		fs.rmSync(dir, options);
	} catch {
		// retried below
	}
	const retry = setTimeout(() => {
		try {
			fs.rmSync(dir, options);
		} catch {
			// best effort: the OS temp cleaner removes the rest
		}
	}, 1500);
	retry.unref?.();
}
