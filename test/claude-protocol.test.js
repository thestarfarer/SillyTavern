import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addClaudeSubscriptionIdentity, applyClaudeModelOptions, claudeSubscriptionHeaders, resolveClaudeModel } from '../src/endpoints/backends/claude-protocol.js';

// Expected values from thestarfarer/claude-c at 15282e5 (tests/protocol.py).
function prepare(options) {
    const model = resolveClaudeModel(options, true);
    const body = { messages: [{ role: 'user', content: 'Hello' }], ...options, model: model.id };
    addClaudeSubscriptionIdentity(body, 'test');
    applyClaudeModelOptions(body, model, options, true);
    const headers = claudeSubscriptionHeaders(body, model, 'session');
    return { body, betas: headers['anthropic-beta'].split(',') };
}

test('default subscription settings and beta order match claude-c', () => {
    const { body, betas } = prepare({});
    assert.equal(body.model, 'claude-opus-5-5');
    assert.deepEqual(body.output_config, { effort: 'medium' });
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'omitted' });
    assert.deepEqual(body.context_management, { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] });
    assert.deepEqual(betas, [
        'claude-code-20250219', 'oauth-2025-04-20', 'interleaved-thinking-2025-05-14',
        'context-management-2025-06-27', 'per-turn-control-2026-07-01',
        'mid-conversation-tool-changes-2026-07-01', 'thinking-token-count-2026-05-13',
        'effort-2025-11-24', 'extended-cache-ttl-2025-04-11',
    ]);
});

test('thinking rules, aliases and dated model IDs follow the selected family', () => {
    for (const [model, effort, supplied, expected] of [
        ['opus', 'low', 'disabled', 'adaptive'],
        ['sonnet', 'medium', 'disabled', 'between_tools'],
        ['sonnet', 'max', 'between_tools', 'adaptive'],
        ['haiku', 'high', 'disabled', 'disabled'],
        ['haiku', 'xhigh', 'disabled', 'adaptive'],
        ['claude-opus-5', 'max', 'disabled', 'adaptive'],
        ['fable', 'high', 'disabled', 'adaptive'],
        ['claude-mythos-5-2', 'xhigh', 'disabled', 'adaptive'],
        ['claude-opus-4-8', 'high', 'enabled', 'adaptive'],
        ['claude-sonnet-4-6', 'high', 'disabled', 'disabled'],
    ]) {
        const { body } = prepare({ model, thinking: { type: supplied }, output_config: { effort } });
        assert.equal(body.thinking.type, expected, model);
        assert.equal(body.output_config.effort, effort, model);
    }
    const dated = 'claude-opus-4-6-20260101';
    const { body, betas } = prepare({ model: dated, reasoning_effort: 'xhigh' });
    assert.equal(body.model, dated);
    assert.equal(body.output_config.effort, 'high');
    assert.ok(!betas.includes('per-turn-control-2026-07-01'));
    assert.equal(prepare({ model: 'fable' }).body.model, 'claude-fable-5-2');
    assert.equal(prepare({ model: 'claude-3-7-sonnet-latest', output_config: { effort: 'xhigh' } }).body.output_config.effort, 'high');
});

test('preserve schemas and explicit context management while normalizing incompatible options', () => {
    const format = { type: 'json_schema', schema: { type: 'object' } };
    const tools = [{ name: 'calc', input_schema: { type: 'object' } }];
    const { body, betas } = prepare({
        messages: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'prefix' }],
        tools, tool_choice: { type: 'tool', name: 'calc' },
        thinking: { type: 'enabled', budget_tokens: 2048 }, include_reasoning: true,
        output_config: { effort: 'max', format }, reasoning_effort: 'low',
        context_management: { edits: [] }, temperature: 1, top_k: 2, top_p: 1,
    });
    assert.deepEqual(body.output_config, { effort: 'max', format });
    assert.deepEqual(body.context_management, { edits: [] });
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(body.tool_choice, { type: 'auto' });
    assert.deepEqual(body.tools, tools);
    assert.equal(body.messages.at(-1).role, 'user');
    assert.ok(betas.includes('structured-outputs-2025-12-15'));
    for (const field of ['temperature', 'top_k', 'top_p']) assert.ok(!(field in body));
    assert.deepEqual(prepare({ model: 'haiku', tool_choice: { type: 'any' } }).body.tool_choice, { type: 'any' });
});

test('billing text uses the first user text block and UTF-16 offsets', () => {
    for (const [text, hash] of [['Hello', 'bca'], ['1234\u{1D11E} Café good morning!', '44c']]) {
        const messages = [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text }] }];
        const { body } = prepare({ messages });
        assert.equal(body.system[0].text, `x-anthropic-billing-header: cc_version=2.1.353.${hash}; cc_entrypoint=sdk-cli;`);
    }
});
