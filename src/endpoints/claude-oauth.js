/**
 * claude-oauth.js - OAuth token management for Claude API
 *
 * Manages OAuth tokens independently, supporting:
 * - One-time import from claude-c's ~/.claude/claude-c.json
 * - Automatic token refresh
 * - Per-user token storage
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import fetch from 'node-fetch';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { color, uuidv4 } from '../util.js';
import { CLAUDE_CODE_ENTRYPOINT } from './backends/claude-protocol.js';

// Shared across manager instances so concurrent requests cannot rotate the same token twice.
const refreshes = new Map();
const revisions = new Map();

function scopeList(scopes) {
    const values = Array.isArray(scopes) ? scopes : [scopes];
    return [...new Set(values.filter(value => typeof value === 'string').join(' ').split(/\s+/).filter(Boolean))];
}

export const OAUTH_FILE = 'claude-oauth.json';

// OAuth configuration - must match Claude Code
const OAUTH_CONFIG = {
    TOKEN_URL: 'https://platform.claude.com/v1/oauth/token',
    PROFILE_URL: 'https://api.anthropic.com/api/oauth/profile',
    CLIENT_ID: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    SCOPES: 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins',
    OPTIONAL_SCOPES: ['user:privacy_consents:write', 'org:desktop_config', 'user:projects:read', 'user:projects:write'],
    REFRESH_BUFFER_MS: 5 * 60 * 1000, // Refresh 5 minutes before expiry
};

/**
 * @typedef {object} OAuthTokens
 * @property {string} accessToken The OAuth access token
 * @property {string} [refreshToken] The OAuth refresh token, if issued
 * @property {number} expiresAt Token expiry timestamp in milliseconds
 * @property {string|string[]} [scopes] OAuth scopes
 * @property {number} [refreshTokenExpiresAt] Refresh-token expiry timestamp
 * @property {string} [sessionId] Persistent fallback session ID
 * @property {string} [clientId] OAuth client that issued the imported credentials
 * @property {string} [userId] Persistent 64-char hex user ID
 * @property {string} [accountUuid] Account UUID from OAuth profile
 */

function validToken(value) {
    return typeof value === 'string' && value.length > 0 && !/[^\x21-\x7e]|["\\]/.test(value);
}

// Older exports may contain an ISO timestamp or a decimal string instead of milliseconds.
function expiryMs(value) {
    if (typeof value === 'string') {
        value = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    }
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function expiryFromSeconds(now, seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return expiryMs(now + seconds * 1000);
}

/**
 * Read the same fields from claude-c's nested grant and our per-user flat file.
 * @returns {OAuthTokens|null}
 */
function parseTokens(oauth, state = oauth) {
    if (!validToken(oauth?.accessToken)) return null;
    if (oauth.refreshToken !== undefined && !validToken(oauth.refreshToken)) return null;
    if (oauth.clientId && !validToken(oauth.clientId)) return null;
    return {
        accessToken: oauth.accessToken,
        refreshToken: oauth.refreshToken,
        expiresAt: expiryMs(oauth.expiresAt),
        scopes: scopeList(oauth.scopes).join(' '),
        refreshTokenExpiresAt: expiryMs(oauth.refreshTokenExpiresAt) || undefined,
        clientId: oauth.clientId || undefined,
        sessionId: validToken(state.sessionId) && state.sessionId.length <= 220 ? state.sessionId : undefined,
        userId: typeof state.userId === 'string' ? state.userId : undefined,
        accountUuid: typeof state.accountUuid === 'string' ? state.accountUuid : '',
    };
}

function canRefresh(tokens) {
    return Boolean(tokens?.refreshToken) && (!tokens.refreshTokenExpiresAt || tokens.refreshTokenExpiresAt > Date.now());
}

/**
 * @typedef {object} OAuthState
 * @property {boolean} hasTokens Whether OAuth tokens are configured
 * @property {boolean} isExpired Whether the access token is expired
 * @property {boolean} [canRefresh] Whether a usable refresh grant is stored
 * @property {number} [expiresAt] Token expiry timestamp
 */

/**
 * Claude OAuth Manager class
 */
export class ClaudeOAuthManager {
    /**
     * @param {import('../users.js').UserDirectoryList} directories
     * @param {typeof fetch} [fetchImpl] HTTP transport
     */
    constructor(directories, fetchImpl = fetch) {
        this.directories = directories;
        this.fetch = fetchImpl;
        this.filePath = path.join(directories.root, OAUTH_FILE);
    }

    /**
     * Reads OAuth tokens from file
     * @returns {OAuthTokens|null}
     */
    readTokens() {
        if (!fs.existsSync(this.filePath)) {
            return null;
        }

        try {
            const content = fs.readFileSync(this.filePath, 'utf-8');
            return parseTokens(JSON.parse(content));
        } catch {
            // JSON parse errors can include the original credentials.
            console.warn(color.yellow('Failed to read Claude OAuth tokens.'));
            return null;
        }
    }

    /**
     * Writes OAuth tokens to file
     * @param {OAuthTokens} tokens
     */
    writeTokens(tokens) {
        // Refresh and profile updates pass the complete current state. A new import
        // must never inherit the previous account's identity or grants.
        writeFileAtomicSync(this.filePath, JSON.stringify(tokens, null, 2), { encoding: 'utf-8', mode: 0o600 });
    }

    /**
     * Deletes OAuth tokens
     */
    deleteTokens() {
        revisions.set(this.filePath, (revisions.get(this.filePath) || 0) + 1);
        if (fs.existsSync(this.filePath)) {
            fs.unlinkSync(this.filePath);
        }
    }

    /**
     * Checks if token needs refresh
     * @param {number} expiresAt
     * @returns {boolean}
     */
    needsRefresh(expiresAt) {
        if (!expiresAt) return true;
        const now = Date.now();
        return now + OAUTH_CONFIG.REFRESH_BUFFER_MS >= expiresAt;
    }

    /**
     * Refreshes the OAuth token
     * @param {string|undefined} refreshToken
     * @returns {Promise<OAuthTokens|null>}
     */
    async refreshToken(refreshToken) {
        if (!refreshToken) return null;
        const revision = revisions.get(this.filePath) || 0;
        const pending = refreshes.get(this.filePath);
        if (pending?.revision === revision) return pending.promise;
        const entry = { revision, promise: this.performRefresh(refreshToken, revision) };
        refreshes.set(this.filePath, entry);
        try {
            return await entry.promise;
        } finally {
            if (refreshes.get(this.filePath) === entry) refreshes.delete(this.filePath);
        }
    }

    /** Refresh once, retaining granted scopes and never overwriting a newer login or logout. */
    async performRefresh(refreshToken, revision) {
        const previous = this.readTokens();
        if (!previous) return null;
        if (previous.refreshToken !== refreshToken) return previous;
        if (!canRefresh(previous)) return null;
        const originalScopes = scopeList(previous.scopes);
        // Preserve optional grants only when the original client already had them.
        const defaultClient = !previous.clientId || previous.clientId === OAUTH_CONFIG.CLIENT_ID;
        const scopes = defaultClient && (!originalScopes.length || originalScopes.includes('user:inference'))
            ? [...scopeList(OAUTH_CONFIG.SCOPES), ...OAUTH_CONFIG.OPTIONAL_SCOPES.filter(scope => originalScopes.includes(scope))]
            : originalScopes;
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const requestedScopes = attempt ? originalScopes : scopes;
                const response = await this.fetch(OAUTH_CONFIG.TOKEN_URL, {
                    method: 'POST',
                    redirect: 'error',
                    signal: AbortSignal.timeout(30000),
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        grant_type: 'refresh_token',
                        refresh_token: refreshToken,
                        client_id: previous.clientId || OAUTH_CONFIG.CLIENT_ID,
                        scope: requestedScopes.join(' '),
                    }),
                });
                const data = await response.json().catch(() => null);
                if ((revisions.get(this.filePath) || 0) !== revision) return null;
                const current = this.readTokens();
                if (!current || current.refreshToken !== refreshToken || current.accessToken !== previous.accessToken) return current;
                if (!response.ok) {
                    const errorCode = typeof data?.error === 'string' ? data.error : data?.error?.type;
                    if (attempt === 0 && errorCode === 'invalid_scope' && originalScopes.length
                        && requestedScopes.join(' ') !== originalScopes.join(' ')) continue;
                    // Never log a token response body: OAuth error payloads may contain credentials.
                    console.error(color.red(`Claude OAuth refresh failed (HTTP ${response.status}).`));
                    return null;
                }
                const now = Date.now();
                const expiresAt = expiryFromSeconds(now, data?.expires_in);
                if (!validToken(data?.access_token) || !expiresAt
                    || (data.refresh_token !== undefined && !validToken(data.refresh_token))) {
                    console.error(color.red('Claude OAuth returned invalid refresh credentials.'));
                    return null;
                }
                const tokens = {
                    ...current,
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token || refreshToken,
                    expiresAt,
                    refreshTokenExpiresAt: expiryFromSeconds(now, data.refresh_token_expires_in) || current.refreshTokenExpiresAt,
                    scopes: scopeList(data.scope ?? requestedScopes).join(' '),
                    accountUuid: data.account?.uuid || current.accountUuid,
                };
                this.writeTokens(tokens);
                console.info(color.green('Claude OAuth token refreshed successfully'));
                return tokens;
            }
        } catch (error) {
            console.error(color.red('Claude OAuth refresh request failed:'), error.name);
        }
        return null;
    }

    /** Recover a rejected token once, first adopting credentials another request refreshed. */
    async recoverUnauthorized(accessToken) {
        const current = this.readTokens();
        if (!current) return null;
        if (current.accessToken !== accessToken) return this.getValidAccessToken();
        const refreshed = await this.refreshToken(current.refreshToken);
        return refreshed?.accessToken || null;
    }

    /**
     * Gets a valid access token, refreshing if necessary
     * @returns {Promise<string|null>}
     */
    async getValidAccessToken() {
        const tokens = this.readTokens();
        if (!tokens) {
            return null;
        }

        // claude-c can save an access token without a refresh grant. Use it until
        // its actual expiry, without sending a refresh or falling back to an API key.
        if (!canRefresh(tokens)) {
            return tokens.expiresAt && tokens.expiresAt <= Date.now() ? null : tokens.accessToken;
        }

        if (this.needsRefresh(tokens.expiresAt)) {
            console.info(color.blue('Claude OAuth token expired or expiring soon, refreshing...'));
            const refreshed = await this.refreshToken(tokens.refreshToken);
            if (!refreshed) {
                console.error(color.red('Token refresh failed. Refresh or re-import your Claude credentials.'));
                return null;
            }
            return refreshed.accessToken;
        }

        return tokens.accessToken;
    }

    /**
     * Gets the OAuth state for the UI
     * @returns {OAuthState}
     */
    getState() {
        const tokens = this.readTokens();

        if (!tokens) {
            return { hasTokens: false, isExpired: false };
        }

        return {
            hasTokens: true,
            isExpired: Boolean(tokens.expiresAt && tokens.expiresAt <= Date.now()),
            canRefresh: canRefresh(tokens),
            expiresAt: tokens.expiresAt,
        };
    }

    /**
     * Fetches OAuth profile to get accountUuid, generates userId if missing.
     * Caches both in the token file.
     * @param {string} accessToken
     * @returns {Promise<void>}
     */
    async fetchProfile(accessToken) {
        const tokens = this.readTokens();
        if (!tokens || tokens.accessToken !== accessToken) return;
        const revision = revisions.get(this.filePath) || 0;

        let changed = false;

        // Generate persistent userId if missing
        if (!tokens.userId) {
            tokens.userId = crypto.randomBytes(32).toString('hex');
            changed = true;
        }

        // Fetch accountUuid if missing
        if (!tokens.accountUuid) {
            try {
                const response = await this.fetch(OAUTH_CONFIG.PROFILE_URL, {
                    signal: AbortSignal.timeout(10000),
                    redirect: 'error',
                    // Match the official client's profile fetch: Bearer +
                    // Content-Type + Cache-Control, and NO anthropic-beta.
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache',
                    },
                });
                if (response.ok) {
                    /** @type {any} */
                    const data = await response.json();
                    if (typeof data?.account?.uuid === 'string' && data.account.uuid) {
                        tokens.accountUuid = data.account.uuid;
                        changed = true;
                    }
                }
            } catch {
                console.warn(color.yellow('Failed to fetch OAuth profile.'));
            }
        }

        if (changed && (revisions.get(this.filePath) || 0) === revision) {
            const current = this.readTokens();
            if (current && current.accessToken === tokens.accessToken) {
                this.writeTokens({ ...current, userId: tokens.userId, accountUuid: tokens.accountUuid });
            }
        }
    }

    /**
     * Gets or creates a persistent session ID stored in the token file.
     * @returns {string}
     */
    getSessionId() {
        const tokens = this.readTokens();
        if (tokens?.sessionId) return tokens.sessionId;

        if (!tokens) throw new Error('Claude OAuth credentials are not configured.');
        const sessionId = uuidv4();
        this.writeTokens({ ...tokens, sessionId });
        return sessionId;
    }

    /**
     * Builds metadata user_id JSON string for API requests.
     * @returns {string}
     */
    buildMetadataUserId() {
        const tokens = this.readTokens();
        const userId = tokens?.userId || '';
        const accountUuid = tokens?.accountUuid || '';
        const sessionId = this.getSessionId();
        return JSON.stringify({ device_id: userId, account_uuid: accountUuid, session_id: sessionId, cc_entrypoint: CLAUDE_CODE_ENTRYPOINT });
    }

    /**
     * Imports tokens from claude-c's storage (~/.claude/claude-c.json)
     * @returns {boolean} Whether import was successful
     */
    importFromClaudeC() {
        const claudeCPath = path.join(os.homedir(), '.claude', 'claude-c.json');

        if (!fs.existsSync(claudeCPath)) {
            console.warn(color.yellow('claude-c config not found at:'), claudeCPath);
            return false;
        }

        try {
            const content = fs.readFileSync(claudeCPath, 'utf-8');
            const data = JSON.parse(content);

            const tokens = parseTokens(data?.oauth, data);
            if (!tokens || (!canRefresh(tokens) && tokens.expiresAt && tokens.expiresAt <= Date.now())) {
                console.warn(color.yellow('No valid OAuth tokens found in claude-c config'));
                return false;
            }

            tokens.userId ||= crypto.randomBytes(32).toString('hex');
            tokens.sessionId ||= uuidv4();
            this.writeTokens(tokens);
            revisions.set(this.filePath, (revisions.get(this.filePath) || 0) + 1);
            console.info(color.green('Claude OAuth tokens imported from claude-c'));

            return true;
        } catch {
            console.error(color.red('Failed to import from claude-c.'));
            return false;
        }
    }

    /**
     * Manually sets OAuth tokens
     * @param {string} accessToken
     * @param {string} refreshToken
     * @param {number} [expiresIn] Expiry time in seconds
     */
    setTokens(accessToken, refreshToken, expiresIn) {
        revisions.set(this.filePath, (revisions.get(this.filePath) || 0) + 1);
        const tokens = {
            accessToken,
            refreshToken,
            expiresAt: expiresIn ? Date.now() + (expiresIn * 1000) : 0,
            scopes: OAUTH_CONFIG.SCOPES,
            accountUuid: '',
        };

        this.writeTokens(tokens);
    }
}

/**
 * Factory function for getting OAuth manager
 * @param {import('../users.js').UserDirectoryList} directories
 * @returns {ClaudeOAuthManager}
 */
export function getOAuthManager(directories) {
    return new ClaudeOAuthManager(directories);
}

export const router = express.Router();
router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
});

// Get OAuth state
router.get('/state', (request, response) => {
    try {
        const manager = new ClaudeOAuthManager(request.user.directories);
        return response.send({ ...manager.getState(), canImportServer: Boolean(request.user.profile?.admin) });
    } catch (error) {
        console.error('Error getting OAuth state:', error);
        return response.status(500).send({ error: error.message });
    }
});

// Import tokens from claude-c
router.post('/import', (request, response) => {
    if (!request.user.profile?.admin) {
        return response.status(403).send({ success: false, message: 'Only administrators can import the server’s Claude credentials.' });
    }
    try {
        const manager = new ClaudeOAuthManager(request.user.directories);
        const success = manager.importFromClaudeC();

        if (success) {
            return response.send({ success: true, message: 'OAuth tokens imported successfully' });
        } else {
            return response.status(400).send({ success: false, message: 'Could not import ~/.claude/claude-c.json. Sign in with claude-c --login on the server and try again.' });
        }
    } catch (error) {
        console.error('Error importing OAuth tokens:', error);
        return response.status(500).send({ error: error.message });
    }
});

// Manually set tokens
router.post('/set', (request, response) => {
    try {
        const { accessToken, refreshToken, expiresIn } = request.body;

        if (!validToken(accessToken) || !validToken(refreshToken)) {
            return response.status(400).send({ error: 'Valid accessToken and refreshToken are required' });
        }

        const manager = new ClaudeOAuthManager(request.user.directories);
        manager.setTokens(accessToken, refreshToken, expiresIn);

        return response.send({ success: true });
    } catch (error) {
        console.error('Error setting OAuth tokens:', error);
        return response.status(500).send({ error: error.message });
    }
});

// Delete tokens
router.delete('/tokens', (request, response) => {
    try {
        const manager = new ClaudeOAuthManager(request.user.directories);
        manager.deleteTokens();
        return response.send({ success: true });
    } catch (error) {
        console.error('Error deleting OAuth tokens:', error);
        return response.status(500).send({ error: error.message });
    }
});

// Force refresh tokens
router.post('/refresh', async (request, response) => {
    try {
        const manager = new ClaudeOAuthManager(request.user.directories);
        const tokens = manager.readTokens();

        if (!tokens || !canRefresh(tokens)) {
            return response.status(400).send({ success: false, message: 'No valid refresh token. Sign in with claude-c and import again.' });
        }

        const refreshed = await manager.refreshToken(tokens.refreshToken);

        if (refreshed) {
            return response.send({ success: true, expiresAt: refreshed.expiresAt });
        } else {
            return response.status(400).send({ success: false, message: 'Token refresh failed' });
        }
    } catch (error) {
        console.error('Error refreshing OAuth tokens:', error);
        return response.status(500).send({ error: error.message });
    }
});
