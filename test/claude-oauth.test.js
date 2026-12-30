import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeOAuthManager } from '../src/endpoints/claude-oauth.js';

const grant = { accessToken: 'old', refreshToken: 'stub', expiresAt: 4102444800000 };
const refreshed = { access_token: 'new', expires_in: 3600 };
const baseScopes = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins';

function setup(t, replies = []) {
    const root = fs.mkdtempSync(path.resolve('.claude-oauth-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(os, 'homedir', () => root);
    fs.mkdirSync(path.join(root, '.claude'));
    const source = path.join(root, '.claude', 'claude-c.json');
    const requests = [];
    const manager = new ClaudeOAuthManager({ root }, async (url, options) => {
        requests.push(JSON.parse(options.body));
        const [status, data] = replies.shift();
        return { status, ok: status === 200, json: async () => data };
    });
    const load = (oauth, state = {}) => {
        fs.writeFileSync(source, JSON.stringify({ ...state, oauth }));
        assert.equal(manager.importFromClaudeC(), true);
    };
    return { manager, source, load, requests };
}

test('legacy expiry strings and optional grants survive a single shared 401 refresh', async t => {
    const { manager, load, requests, source } = setup(t, [[200, refreshed]]);
    const scopes = ['user:inference', 'user:projects:read', 'org:desktop_config', 'user:privacy_consents:write'];
    const sessionId = '11b9089d-1659-4051-8640-f0e31924c459';
    load({ ...grant, scopes, expiresAt: '2100-01-01T00:00:00Z', refreshTokenExpiresAt: '4102444800001' }, { sessionId });
    const original = fs.readFileSync(source, 'utf8');
    assert.deepEqual(manager.getState(), { hasTokens: true, isExpired: false, expiresAt: grant.expiresAt, canRefresh: true });
    const sibling = new ClaudeOAuthManager(manager.directories, manager.fetch);
    assert.deepEqual(await Promise.all([manager, sibling].map(m => m.recoverUnauthorized('old'))), ['new', 'new']);
    assert.equal(await sibling.recoverUnauthorized('old'), 'new');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].scope, baseScopes + ' user:privacy_consents:write org:desktop_config user:projects:read');
    const saved = sibling.readTokens();
    assert.equal(saved.sessionId, sessionId);
    assert.equal(saved.refreshToken, 'stub');
    assert.equal(saved.refreshTokenExpiresAt, 4102444800001);
    assert.equal(saved.scopes, requests[0].scope);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
});

test('an older grant falls back to its original scopes only on invalid_scope', async t => {
    const { manager, load, requests } = setup(t, [
        [400, { error: { type: 'invalid_scope' } }],
        [200, { ...refreshed, refresh_token: 'rotated', refresh_token_expires_in: 7200 }],
    ]);
    load({ ...grant, expiresAt: Date.now() + 60000, scopes: 'user:inference user:projects:write' });
    assert.equal(await manager.getValidAccessToken(), 'new');
    assert.deepEqual(requests.map(r => r.scope), [baseScopes + ' user:projects:write', 'user:inference user:projects:write']);
    const saved = manager.readTokens();
    assert.equal(saved.refreshToken, 'rotated');
    assert.ok(saved.refreshTokenExpiresAt > saved.expiresAt);
});

test('custom clients and non-inference grants never acquire default scopes', async t => {
    const { manager, load, requests } = setup(t, [[200, refreshed], [200, refreshed], [200, refreshed]]);
    for (const [clientId, scopes] of [['custom', 'user:inference custom:read'], ['custom', undefined], [undefined, 'user:profile']]) {
        load({ ...grant, clientId, scopes });
        assert.equal(await manager.recoverUnauthorized('old'), 'new');
        assert.equal(requests.at(-1).scope, scopes ?? '');
        if (clientId) assert.equal(requests.at(-1).client_id, clientId);
    }
});

test('reimport discards old identity and grants even while a refresh is pending', async t => {
    const { manager, load } = setup(t, [[200, refreshed]]);
    load({ ...grant, scopes: 'custom:read', clientId: 'custom' }, { sessionId: 'old', userId: 'old', accountUuid: 'old' });
    const pending = manager.recoverUnauthorized('old');
    load({ ...grant, accessToken: 'other' }, { sessionId: 'unsafe\r\nheader' });
    assert.equal(await pending, null);
    assert.equal(await manager.getValidAccessToken(), 'other');
    const saved = manager.readTokens();
    assert.equal(saved.clientId, undefined);
    assert.equal(saved.scopes, '');
    assert.equal(saved.accountUuid, '');
    assert.match(saved.userId, /^[0-9a-f]{64}$/);
    assert.match(saved.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(manager.getSessionId(), saved.sessionId);
});

test('invalid exports and refresh responses leave working credentials intact without logging secrets', async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const { manager, source, load, requests } = setup(t, [
        [400, { error: 'invalid_grant', message: 'sensitive' }],
        [200, { ...refreshed, refresh_token: 'sensitive\n' }],
    ]);
    load({ ...grant, scopes: 'user:inference' });
    fs.writeFileSync(source, 'sensitive invalid JSON');
    assert.equal(manager.importFromClaudeC(), false);
    fs.writeFileSync(source, JSON.stringify({ oauth: { ...grant, accessToken: 'sensitive\r\n' } }));
    assert.equal(manager.importFromClaudeC(), false);
    assert.equal(await manager.recoverUnauthorized('old'), null);
    assert.equal(requests.length, 1);
    assert.equal(await manager.recoverUnauthorized('old'), null);
    assert.equal(await manager.getValidAccessToken(), 'old');
    assert.doesNotMatch(JSON.stringify(errors.mock.calls.map(call => call.arguments)), /sensitive/);
});

test('expired refresh grants are rejected locally', async t => {
    const { manager, load, requests } = setup(t);
    load({ ...grant, refreshTokenExpiresAt: '2000-01-01T00:00:00Z' });
    assert.equal(await manager.recoverUnauthorized('old'), null);
    assert.equal(requests.length, 0);
});

test('access-only exports work until expiry and never issue a refresh request', async t => {
    const { manager, load, requests, source } = setup(t);
    const now = Date.now();
    load({ accessToken: 'access-only', expiresAt: now + 60000 });
    assert.equal(manager.getState().canRefresh, false);
    assert.equal(await manager.getValidAccessToken(), 'access-only');
    assert.equal(await manager.recoverUnauthorized('access-only'), null);
    t.mock.method(Date, 'now', () => now + 60001);
    assert.equal(await manager.getValidAccessToken(), null);
    assert.equal(manager.getState().isExpired, true);
    fs.writeFileSync(source, JSON.stringify({ oauth: { accessToken: 'expired', expiresAt: now } }));
    assert.equal(manager.importFromClaudeC(), false);
    assert.equal(manager.readTokens().accessToken, 'access-only');
    assert.equal(requests.length, 0);
});
