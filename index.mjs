import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const info = {
    id: 'ntfy-notifier',
    name: 'Ntfy Notifier',
    description: '在收到回复或生成失败时向 ntfy 服务器发送推送通知',
};

const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    serverUrl: 'https://ntfy.sh',
    topic: '',
    token: '',
    title: 'Luker',
    priority: 3,
    notifyOnSuccess: true,
    notifyOnFailure: true,
    successMessage: '成功收到消息！',
    failureMessage: '失败了',
    failureDelayMs: 5000,
});

const CONFIG_FILE_NAME = 'config.json';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_TITLE_LENGTH = 120;
const MAX_DETAIL_LENGTH = 300;
const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Only main chat reply generations should notify. Server events carry the
// request type (OpenAI body `type`, or `luker_generation.type` for the other
// text backends); quiet/extension/impersonation calls are ignored.
const TEXT_GENERATION_ENDPOINTS = new Set(['chat-completions', 'text-completions', 'kobold', 'novelai']);
const MAIN_REPLY_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue', 'append', 'appendfinal']);

let configPath = null;
let logPrefix = `[${info.id}]`;
const pendingFailures = new Map();
let eventDisposers = [];

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function resolveOwner(req, context) {
    const owner = context?.users?.fromRequest?.(req);
    if (owner?.handle) {
        return owner;
    }
    if (context?.users && context.users.accountsEnabled === false) {
        return { handle: 'default-user', directories: null, profile: null };
    }
    return null;
}

function readStore() {
    try {
        if (!configPath || !fs.existsSync(configPath)) {
            return { version: 1, users: {} };
        }
        const raw = fs.readFileSync(configPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
            return { version: 1, users: parsed.users };
        }
        return { version: 1, users: {} };
    } catch (error) {
        console.error(`${logPrefix} Failed to read config:`, error?.message || error);
        return { version: 1, users: {} };
    }
}

function writeStore(store) {
    if (!configPath) {
        throw new Error('Plugin config path is not initialized');
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const payload = JSON.stringify(store, null, 2);
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, configPath);
    } catch (error) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        fs.writeFileSync(configPath, payload, { encoding: 'utf8', mode: 0o600 });
    }
}

function getUserConfig(handle) {
    const store = readStore();
    const stored = store.users[handle];
    const merged = { ...DEFAULT_CONFIG, ...(stored && typeof stored === 'object' ? stored : {}) };
    merged.priority = clampPriority(merged.priority);
    merged.failureDelayMs = clampFailureDelay(merged.failureDelayMs);
    return merged;
}

function saveUserConfig(handle, config) {
    const store = readStore();
    store.users[handle] = config;
    writeStore(store);
}

function clampPriority(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_CONFIG.priority;
    return Math.min(5, Math.max(1, Math.round(n)));
}

function clampFailureDelay(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_CONFIG.failureDelayMs;
    return Math.min(60_000, Math.max(0, Math.round(n)));
}

function toPublicConfig(cfg) {
    return {
        enabled: Boolean(cfg.enabled),
        serverUrl: String(cfg.serverUrl || ''),
        topic: String(cfg.topic || ''),
        title: String(cfg.title || ''),
        priority: clampPriority(cfg.priority),
        notifyOnSuccess: Boolean(cfg.notifyOnSuccess),
        notifyOnFailure: Boolean(cfg.notifyOnFailure),
        successMessage: String(cfg.successMessage || ''),
        failureMessage: String(cfg.failureMessage || ''),
        failureDelayMs: clampFailureDelay(cfg.failureDelayMs),
        hasToken: Boolean(cfg.token),
        configured: Boolean(String(cfg.serverUrl || '').trim() && String(cfg.topic || '').trim()),
    };
}

function normalizeConfigPatch(body, current) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'Invalid request body');
    }
    const next = { ...current };

    if ('enabled' in body) next.enabled = Boolean(body.enabled);
    if ('notifyOnSuccess' in body) next.notifyOnSuccess = Boolean(body.notifyOnSuccess);
    if ('notifyOnFailure' in body) next.notifyOnFailure = Boolean(body.notifyOnFailure);

    if ('serverUrl' in body) {
        const raw = String(body.serverUrl ?? '').trim();
        if (raw) {
            let parsed;
            try {
                parsed = new URL(raw);
            } catch {
                throw new HttpError(400, '服务器地址不是有效的 URL');
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new HttpError(400, '服务器地址必须以 http:// 或 https:// 开头');
            }
            next.serverUrl = raw.replace(/\/+$/, '');
        } else {
            next.serverUrl = '';
        }
    }

    if ('topic' in body) {
        const topic = String(body.topic ?? '').trim();
        if (topic && !TOPIC_PATTERN.test(topic)) {
            throw new HttpError(400, 'Topic 只能包含字母、数字、下划线和连字符，长度 1-64');
        }
        next.topic = topic;
    }

    if ('token' in body) {
        next.token = String(body.token ?? '').trim();
    }

    if ('title' in body) {
        next.title = String(body.title ?? '').trim().slice(0, MAX_TITLE_LENGTH);
    }

    if ('priority' in body) {
        next.priority = clampPriority(body.priority);
    }

    if ('successMessage' in body) {
        const value = String(body.successMessage ?? '').trim().slice(0, MAX_MESSAGE_LENGTH);
        next.successMessage = value || DEFAULT_CONFIG.successMessage;
    }

    if ('failureMessage' in body) {
        const value = String(body.failureMessage ?? '').trim().slice(0, MAX_MESSAGE_LENGTH);
        next.failureMessage = value || DEFAULT_CONFIG.failureMessage;
    }

    if ('failureDelayMs' in body) {
        next.failureDelayMs = clampFailureDelay(body.failureDelayMs);
    }

    return next;
}

function sanitizeInline(value, maxLength = 120) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function renderMessage(template, variables) {
    return String(template || '').replace(/\{\{\s*(character|chat|error|time)\s*\}\}/g, (_, key) => {
        const value = variables[key];
        return value == null ? '' : String(value);
    });
}

/**
 * HTTP header values must be ASCII in fetch; ntfy decodes RFC 2047 encoded
 * words, so non-ASCII titles are encoded as =?UTF-8?B?...?=.
 */
function encodeHeaderValue(value) {
    const text = String(value ?? '');
    if (/^[\x20-\x7E]*$/.test(text)) {
        return text;
    }
    return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

async function publishNtfy(cfg, { message, title }) {
    const baseUrl = String(cfg.serverUrl || '').trim().replace(/\/+$/, '');
    const topic = String(cfg.topic || '').trim();
    if (!baseUrl || !topic) {
        throw new HttpError(400, 'ntfy 服务器地址或 Topic 尚未配置');
    }

    const targetUrl = `${baseUrl}/${encodeURIComponent(topic)}`;
    const headers = {
        'Content-Type': 'text/plain; charset=utf-8',
    };
    const token = String(cfg.token || '').trim();
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const priority = clampPriority(cfg.priority);
    if (priority) {
        headers.Priority = String(priority);
    }
    const titleText = String(title ?? '').trim();
    if (titleText) {
        headers.Title = encodeHeaderValue(titleText);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body: String(message ?? ''),
            signal: controller.signal,
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            const suffix = detail ? `: ${detail.replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';
            throw new Error(`ntfy 返回 HTTP ${response.status}${suffix}`);
        }
        return { status: response.status };
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error(`请求 ntfy 超时（${REQUEST_TIMEOUT_MS / 1000}s）`);
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function isMainChatGeneration(payload) {
    if (!payload || typeof payload !== 'object') {
        return false;
    }
    if (payload.transient) {
        return false;
    }
    if (!TEXT_GENERATION_ENDPOINTS.has(String(payload.endpoint || ''))) {
        return false;
    }
    const type = String(payload.type || '').trim().toLowerCase();
    if (MAIN_REPLY_TYPES.has(type)) {
        return true;
    }
    // Older clients / untagged requests: fall back to the server-persist
    // marker that only normal/regenerate chat replies carry.
    return !type && Boolean(payload.hasPersistTarget);
}

async function deliverOutcome(outcome, payload) {
    try {
        const handle = String(payload?.handle || '');
        if (!handle) {
            return;
        }
        const cfg = getUserConfig(handle);
        if (!cfg.enabled) {
            return;
        }
        if (outcome === 'success' && !cfg.notifyOnSuccess) {
            return;
        }
        if (outcome === 'failure' && !cfg.notifyOnFailure) {
            return;
        }
        if (!String(cfg.serverUrl || '').trim() || !String(cfg.topic || '').trim()) {
            return;
        }

        const variables = {
            character: sanitizeInline(payload.characterName),
            chat: sanitizeInline(payload.chatName),
            error: sanitizeInline(payload.error, MAX_DETAIL_LENGTH),
            time: new Date().toLocaleString(),
        };
        const template = outcome === 'success' ? cfg.successMessage : cfg.failureMessage;
        const fallback = outcome === 'success' ? DEFAULT_CONFIG.successMessage : DEFAULT_CONFIG.failureMessage;
        const message = renderMessage(template, variables).trim() || fallback;

        const result = await publishNtfy(cfg, { message, title: cfg.title || DEFAULT_CONFIG.title });
        console.log(`${logPrefix} Sent ${outcome} notification for ${variables.character || handle} (HTTP ${result.status})`);
    } catch (error) {
        console.error(`${logPrefix} Failed to send ${outcome} notification:`, error?.message || error);
    }
}

function cancelPendingFailure(key) {
    const entry = pendingFailures.get(key);
    if (!entry) {
        return;
    }
    clearTimeout(entry.timer);
    for (const k of entry.keys) {
        pendingFailures.delete(k);
    }
}

function cancelPendingFailuresFor(payload) {
    const jobId = String(payload?.jobId || '');
    const handle = String(payload?.handle || '');
    const chatKey = String(payload?.chatKey || '');
    if (jobId) {
        cancelPendingFailure(`job:${jobId}`);
    }
    if (handle && chatKey) {
        cancelPendingFailure(`chat:${handle}:${chatKey}`);
    }
}

function scheduleFailureNotification(payload) {
    cancelPendingFailuresFor(payload);
    const handle = String(payload?.handle || '');
    const delay = clampFailureDelay(getUserConfig(handle).failureDelayMs);
    const keys = new Set();
    if (payload?.jobId) {
        keys.add(`job:${payload.jobId}`);
    }
    if (handle && payload?.chatKey) {
        keys.add(`chat:${handle}:${payload.chatKey}`);
    }
    if (keys.size === 0) {
        keys.add(`job:${handle}:${Date.now()}:${Math.random()}`);
    }
    const entry = { timer: null, keys };
    entry.timer = setTimeout(() => {
        for (const k of keys) {
            pendingFailures.delete(k);
        }
        void deliverOutcome('failure', payload);
    }, delay);
    entry.timer.unref?.();
    for (const k of keys) {
        pendingFailures.set(k, entry);
    }
}

function handleGenerationStarted(payload) {
    // A retry reuses the same job id (or starts a new generation for the same
    // chat), so any failure still waiting to be reported is superseded.
    cancelPendingFailuresFor(payload);
}

function handleGenerationSucceeded(payload) {
    if (!isMainChatGeneration(payload)) {
        return;
    }
    cancelPendingFailuresFor(payload);
    void deliverOutcome('success', payload);
}

function handleGenerationFailed(payload) {
    if (!isMainChatGeneration(payload)) {
        return;
    }
    scheduleFailureNotification(payload);
}

function cleanupServerEventListeners() {
    for (const dispose of eventDisposers) {
        try { dispose(); } catch { /* ignore */ }
    }
    eventDisposers = [];
    for (const entry of new Set(pendingFailures.values())) {
        clearTimeout(entry.timer);
    }
    pendingFailures.clear();
}

function registerServerEventListeners(context) {
    cleanupServerEventListeners();
    const events = context?.events;
    if (!events || typeof events.on !== 'function') {
        console.warn(`${logPrefix} context.events is unavailable; server-side notifications disabled.`);
        return;
    }
    const names = events.EVENT_NAMES || {};
    const startedEvent = names.GENERATION_STARTED || 'generation-started';
    const succeededEvent = names.GENERATION_SUCCEEDED || 'generation-succeeded';
    const failedEvent = names.GENERATION_FAILED || 'generation-failed';

    const onStarted = (payload) => {
        try { handleGenerationStarted(payload); } catch (error) { console.warn(`${logPrefix} started handler failed:`, error); }
    };
    const onSucceeded = (payload) => {
        try { handleGenerationSucceeded(payload); } catch (error) { console.warn(`${logPrefix} succeeded handler failed:`, error); }
    };
    const onFailed = (payload) => {
        try { handleGenerationFailed(payload); } catch (error) { console.warn(`${logPrefix} failed handler failed:`, error); }
    };

    events.on(startedEvent, onStarted);
    events.on(succeededEvent, onSucceeded);
    events.on(failedEvent, onFailed);
    eventDisposers = [
        () => events.off?.(startedEvent, onStarted),
        () => events.off?.(succeededEvent, onSucceeded),
        () => events.off?.(failedEvent, onFailed),
    ];
    if (typeof context.onExit === 'function') {
        context.onExit(cleanupServerEventListeners);
    }
}

/**
 * @param {import('express').Router} router
 * @param {import('@funnycups/luker').ServerPluginContext} context
 */
export async function init(router, context) {
    logPrefix = `[${context?.plugin?.id || info.id}]`;
    const baseDir = context?.plugin?.dir || path.dirname(fileURLToPath(import.meta.url));
    configPath = path.join(baseDir, CONFIG_FILE_NAME);

    registerServerEventListeners(context);

    router.get('/config', (req, res) => {
        const owner = resolveOwner(req, context);
        if (!owner) {
            return res.status(401).json({ ok: false, error: 'Authentication required' });
        }
        const cfg = getUserConfig(owner.handle);
        return res.json({ ok: true, config: toPublicConfig(cfg), defaults: DEFAULT_CONFIG });
    });

    router.post('/config', (req, res) => {
        const owner = resolveOwner(req, context);
        if (!owner) {
            return res.status(401).json({ ok: false, error: 'Authentication required' });
        }
        try {
            const current = getUserConfig(owner.handle);
            const next = normalizeConfigPatch(req.body, current);
            saveUserConfig(owner.handle, next);
            return res.json({ ok: true, config: toPublicConfig(next) });
        } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;
            if (status >= 500) {
                console.error(`${logPrefix} Failed to save config:`, error);
            }
            return res.status(status).json({ ok: false, error: String(error?.message || error) });
        }
    });

    // Notifications are triggered exclusively by server-side generation events
    // above. There is intentionally no client-callable /notify endpoint: a
    // stale browser tab still running an older frontend extension must not be
    // able to send a second notification after the page comes back online.

    router.post('/test', async (req, res) => {
        const owner = resolveOwner(req, context);
        if (!owner) {
            return res.status(401).json({ ok: false, error: 'Authentication required' });
        }
        const cfg = getUserConfig(owner.handle);
        if (!String(cfg.serverUrl || '').trim() || !String(cfg.topic || '').trim()) {
            return res.status(400).json({ ok: false, error: '请先填写并保存 ntfy 服务器地址和 Topic' });
        }
        try {
            const result = await publishNtfy(cfg, {
                message: '测试通知：Luker ntfy 通知已配置成功。',
                title: cfg.title || 'Luker',
            });
            return res.json({ ok: true, status: result.status });
        } catch (error) {
            return res.status(502).json({ ok: false, error: String(error?.message || error) });
        }
    });

    console.log(`${logPrefix} Plugin loaded. Config file: ${configPath}`);
}

export async function exit() {
    cleanupServerEventListeners();
    console.log(`${logPrefix} Plugin unloaded.`);
}
