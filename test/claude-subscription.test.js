import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { serializeClaudeContent } from '../public/scripts/claude-thinking.js';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
const { router: chat } = await import('../src/endpoints/backends/chat-completions.js');
const { router: oauth, OAUTH_FILE } = await import('../src/endpoints/claude-oauth.js');

const sessionId = '11b9089d-1659-4051-8640-f0e31924c459';
const reply = { content: [{ type: 'text', text: 'OK' }] };

async function setup(t, replies, admin = true) {
    const root = fs.mkdtempSync(path.resolve('.claude-subscription-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(os, 'homedir', () => root);
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'claude-c.json'), JSON.stringify({
        userId: 'a'.repeat(64), accountUuid: 'account', sessionId,
        oauth: { accessToken: 'old', refreshToken: 'stub', expiresAt: Date.now() + 3600000 },
    }));

    const app = express();
    app.use((req, res, next) => {
        req.user = { directories: { root }, profile: { admin } };
        next();
    });
    app.use('/oauth', express.json(), oauth);
    app.use('/chat', express.json(), chat);

    // Keep the actual node-fetch transport and capture the exact bytes it sends.
    const requests = [];
    app.use(express.text({ type: 'application/json' }), (req, res) => {
        requests.push({ url: 'https://' + req.headers.host + req.url, headers: req.headers, payload: req.body });
        const [status, response] = replies.shift() ?? [500, {}];
        if (typeof response === 'string') return res.status(status).type('text/event-stream').send(response);
        res.status(status).json(response);
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    t.mock.method(https, 'request', (url, options) => http.request(origin, {
        ...options, headers: { ...options.headers, host: new URL(url).host },
    }));

    const post = async (route, body) => {
        const response = await fetch(origin + route, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        return body.stream ? response.text() : response.json();
    };
    if (admin) assert.equal((await post('/oauth/import', {})).success, true);
    const generate = (options = {}) => post('/chat/generate', {
        chat_completion_source: 'claude', max_tokens: 2048,
        messages: [{ role: 'user', content: 'Hello' }], stream: false, ...options,
    });
    return { generate, requests, origin, root };
}

test('non-admin users cannot import the server’s claude-c credentials', async t => {
    const { origin, root } = await setup(t, [], false);
    const response = await fetch(origin + '/oauth/import', { method: 'POST' });
    assert.equal(response.status, 403);
    assert.equal(fs.existsSync(path.join(root, OAUTH_FILE)), false);
});

test('a claude-c import supplies the session and retries a rejected request once', async t => {
    const { generate, requests } = await setup(t, [
        [401, {}], [200, { access_token: 'new', expires_in: 3600 }], [200, reply],
    ]);
    const result = await generate();
    assert.equal(result.choices[0].message.content, 'OK');
    const messagesUrl = 'https://api.anthropic.com/v1/messages?beta=true';
    assert.deepEqual(requests.map(r => r.url), [messagesUrl, 'https://platform.claude.com/v1/oauth/token', messagesUrl]);
    const [first, refresh, retry] = requests;
    assert.equal(JSON.parse(refresh.payload).refresh_token, 'stub');
    assert.equal(first.headers.authorization, 'Bearer old');
    assert.equal(first.headers['x-api-key'], undefined);
    assert.equal(first.headers['user-agent'], 'claude-cli/2.1.353 (external, sdk-cli)');
    assert.equal(first.headers['x-stainless-package-version'], '0.128.0');
    assert.equal(first.headers['x-claude-code-session-id'], sessionId);
    assert.ok(first.headers['anthropic-beta'].split(',').includes('oauth-2025-04-20'));
    const body = JSON.parse(first.payload);
    assert.equal(body.system[0].text, 'x-anthropic-billing-header: cc_version=2.1.353.bca; cc_entrypoint=sdk-cli;');
    assert.deepEqual(JSON.parse(body.metadata.user_id), {
        device_id: 'a'.repeat(64), account_uuid: 'account', session_id: sessionId, cc_entrypoint: 'sdk-cli',
    });
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(body.output_config.effort, 'medium');
    assert.equal(body.max_tokens, 2048);
    assert.equal(retry.payload, first.payload);
    assert.equal(retry.headers.authorization, 'Bearer new');
    assert.ok(first.headers['x-client-request-id']);
    assert.equal(retry.headers['x-client-request-id'], first.headers['x-client-request-id']);
    assert.equal(first.headers['x-stainless-retry-count'], '0');
    assert.equal(retry.headers['x-stainless-retry-count'], '1');
});

test('selected Opus 5.6 keeps adaptive thinking and uses automatic tool choice', async t => {
    const { generate, requests } = await setup(t, [[200, reply]]);
    await generate({
        model: 'claude-opus-5-6', thinking: { type: 'disabled' },
        temperature: 0.7, top_p: 0.9, top_k: 40, tool_choice: 'required',
        tools: [{ type: 'function', function: { name: 'calc', parameters: { type: 'object', properties: {} } } }],
    });
    assert.equal(requests.length, 1);
    const [{ headers, payload }] = requests;
    const body = JSON.parse(payload);
    assert.equal(body.model, 'claude-opus-5-6');
    assert.equal(body.output_config.effort, 'medium');
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'omitted' });
    assert.equal(body.tools[0].name, 'calc');
    assert.deepEqual(body.tool_choice, { type: 'auto' });
    for (const field of ['temperature', 'top_p', 'top_k']) assert.ok(!(field in body), field);
    const betas = headers['anthropic-beta'].split(',');
    for (const beta of ['oauth-2025-04-20', 'per-turn-control-2026-07-01', 'mid-conversation-tool-changes-2026-07-01', 'effort-2025-11-24']) {
        assert.ok(betas.includes(beta), beta);
    }
});

test('Opus 5.6 preserves signed history and lets the service drop mismatched thinking after edits', async t => {
    const { generate, requests } = await setup(t, [[200, reply], [200, reply]]);
    const content = [{ type: 'thinking', thinking: '', signature: 'saved' }, { type: 'text', text: 'Previous reply' }];
    const messages = [
        { role: 'user', content: 'Edited prompt' },
        { role: 'assistant', content: 'Previous reply', signature: serializeClaudeContent(content) },
        { role: 'user', content: 'Continue' },
    ];
    await generate({ model: 'claude-opus-5-6', messages, reasoning_effort: 'xhigh' });
    await generate({ model: 'claude-fable-5-2', messages });
    const [opus, fable] = requests.map(request => JSON.parse(request.payload));
    assert.deepEqual(opus.messages[1].content, content);
    assert.equal(opus.output_config.effort, 'xhigh');
    assert.equal(opus.thinking.block_binding.prefix_mismatch_behavior, 'drop_block');
    assert.match(requests[0].headers['anthropic-beta'], /thinking-binding-controls-2026-08-01/);
    assert.equal(fable.model, 'claude-fable-5-2');
    assert.equal(fable.thinking.block_binding, undefined);
    assert.doesNotMatch(requests[1].headers['anthropic-beta'], /thinking-binding-controls/);
});

test('Sonnet switches to adaptive thinking when effort changes across turns', async t => {
    const { generate, requests } = await setup(t, [[200, reply], [200, reply]]);
    for (const effort of ['medium', 'low']) {
        await generate({
            model: 'claude-sonnet-5-5', use_sysprompt: true,
            thinking: { type: 'disabled' }, output_config: { effort: 'medium' },
            messages: [
                { role: 'system', content: 'Prompt', output_config: { effort } },
                { role: 'user', content: 'Hello' },
            ],
        });
    }
    const [unchanged, changed] = requests.map(request => JSON.parse(request.payload));
    assert.equal(unchanged.thinking.type, 'between_tools');
    assert.equal(changed.thinking.type, 'adaptive');
    assert.equal(changed.output_config.effort, 'medium');
});

test('streamed Haiku requests preserve prompt caching and explicit effort', async t => {
    const events = 'data: {"type":"message_start"}\n\ndata: {"type":"message_stop"}\n\n';
    const { generate, requests } = await setup(t, [[200, events]]);
    const result = await generate({
        model: 'claude-haiku-5-5', stream: true, reasoning_effort: 'xhigh', use_sysprompt: true,
        messages: [{ role: 'system', content: 'Prompt' }, { role: 'user', content: 'Hello' }],
        claude_cache_system: true, claude_cache_depth: 0, claude_cache_extended_ttl: true,
    });
    assert.equal(result, events);
    assert.equal(requests.length, 1);
    const body = JSON.parse(requests[0].payload);
    assert.equal(body.stream, true);
    assert.equal(body.output_config.effort, 'xhigh');
    assert.equal(body.system[0].cache_control, undefined);
    assert.equal(body.system.at(-1).cache_control.ttl, '1h');
    assert.equal(body.messages.at(-1).content.at(-1).cache_control.ttl, '1h');
    assert.ok(requests[0].headers['anthropic-beta'].split(',').includes('claude-code-20250219'));
});

test('a reverse proxy receives no subscription credentials or session metadata', async t => {
    const { generate, requests } = await setup(t, [[200, reply]]);
    await generate({ model: 'claude-opus-5-5', reverse_proxy: 'https://proxy.invalid/v1', proxy_password: 'proxy-key' });
    assert.equal(requests.length, 1);
    const [{ url, headers, payload }] = requests;
    assert.equal(url, 'https://proxy.invalid/v1/messages');
    assert.equal(headers['x-api-key'], 'proxy-key');
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['x-claude-code-session-id'], undefined);
    assert.doesNotMatch(headers['anthropic-beta'], /oauth-|claude-code-/);
    assert.equal(JSON.parse(payload).metadata, undefined);
    assert.doesNotMatch(payload, /x-anthropic-billing-header/);
});

test('failed subscription refresh never switches to a saved API key', async t => {
    const { origin, requests, root, generate } = await setup(t, [[400, { error: 'invalid_grant' }], [200, reply]]);
    const { writeSecret, SECRET_KEYS } = await import('../src/endpoints/secrets.js');
    writeSecret({ root }, SECRET_KEYS.CLAUDE, 'test-key');
    const file = path.join(root, OAUTH_FILE);
    const expired = { ...JSON.parse(fs.readFileSync(file, 'utf8')), expiresAt: 1 };
    fs.writeFileSync(file, JSON.stringify(expired));
    const response = await fetch(origin + '/chat/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_completion_source: 'claude', messages: [{ role: 'user', content: 'Hello' }] }),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(requests.map(r => r.url), ['https://platform.claude.com/v1/oauth/token']);

    // The API key is used only after explicitly removing the subscription.
    assert.equal((await fetch(origin + '/oauth/tokens', { method: 'DELETE' })).status, 200);
    await generate({ model: 'claude-opus-5-5' });
    const { url, headers, payload } = requests[1];
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(headers['x-api-key'], 'test-key');
    assert.equal(headers.authorization, undefined);
    assert.doesNotMatch(headers['anthropic-beta'], /oauth-|claude-code-/);
    assert.equal(JSON.parse(payload).metadata, undefined);
});
