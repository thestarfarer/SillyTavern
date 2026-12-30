# Import a Claude subscription

1. On the SillyTavern server, sign in with `claude-c --login` as the OS user that runs SillyTavern.
2. Open **Chat Completion → Claude → Claude OAuth → Import**. The server reads `~/.claude/claude-c.json`. On shared servers only SillyTavern administrators can import the server's credentials.
3. Choose a model and connect. Existing model, reasoning and prompt-cache settings stay in effect.

Import copies the OAuth grant and the device, account and session identifiers
into this SillyTavern profile. It leaves the source file untouched. Direct
Claude requests use the subscription first. A failed refresh stops the request
before it can use a saved API key. A reverse proxy uses its own password.

SillyTavern refreshes a grant within five minutes of expiry and can retry a
rejected request once. An access-only grant works until it expires. **Delete**
removes the local copy. It leaves the original login in place.

## Updating an existing installation

Existing imports keep working with their saved session ID. To copy a session
ID or scopes missing from an older import, sign in again with `claude-c` and
import the fresh file. The two programs manage separate copies. Refreshing a
shared grant in one can leave the other with an obsolete refresh token.

## Verification

The subscription request format tracks
[claude-c at 15282e5](https://github.com/thestarfarer/claude-c/commit/15282e554eda8dc82a3b9598fdac8d997c4a958a)
and Claude Code 2.1.353. Run `node --test test/claude-*.test.js` from the
repository root after installing dependencies. Tests use temporary profiles,
dummy credentials and a local HTTP server.
