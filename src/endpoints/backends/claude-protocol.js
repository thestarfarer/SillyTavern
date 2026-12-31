import crypto from 'node:crypto';

// Keep subscription requests in sync with claude-c's api.h, api.c and model.c.
export const CLAUDE_CODE_ENTRYPOINT = 'sdk-cli';
const CLAUDE_CODE_VERSION = '2.1.353';
const CLAUDE_CODE_SDK_VERSION = '0.128.0';

const modern = { adaptive: true, noManual: true };
const turnOptions = { ...modern, turnControl: true, toolChanges: true };
const alwaysOn = { ...turnOptions, alwaysOn: true, noForcedTools: true };

// Match specific versions before families. Dated IDs keep their original suffix.
const models = [
    { id: 'claude-opus-5-6', effort: 'medium', boundThinking: true, ...alwaysOn },
    { id: 'claude-opus-5-5', alias: 'opus', effort: 'medium', ...alwaysOn },
    { id: 'claude-sonnet-5-5', alias: 'sonnet', effort: 'medium', ...turnOptions, limitedOff: true, betweenTools: true, noForcedTools: true },
    { id: 'claude-haiku-5-5', alias: 'haiku', effort: 'medium', ...turnOptions, limitedOff: true },
    { id: 'claude-fable-5-2', alias: 'fable', effort: 'medium', ...alwaysOn },
    { id: 'claude-mythos-5-2', effort: 'medium', ...alwaysOn },
    { id: 'claude-fable-5-1', effort: 'high', ...alwaysOn },
    { id: 'claude-mythos-5-1', effort: 'high', ...modern, alwaysOn: true, noForcedTools: true, toolChanges: true },
    { id: 'claude-fable-5', effort: 'high', ...modern, alwaysOn: true, toolChanges: true },
    { id: 'claude-mythos-5', effort: 'high', ...modern, alwaysOn: true, toolChanges: true },
    { id: 'claude-opus-5', effort: 'high', ...modern, limitedOff: true, toolChanges: true },
    { id: 'claude-sonnet-5', effort: 'high', ...modern },
    { id: 'claude-opus-4-8', effort: 'high', ...modern, toolChanges: true },
    { id: 'claude-opus-4-7', effort: 'xhigh', ...modern },
    { id: 'claude-opus-4-6', effort: 'high', adaptive: true },
    { id: 'claude-sonnet-4-6', effort: 'high', adaptive: true },
    { id: 'claude-opus-4-5', effort: 'high' },
    { id: 'claude-sonnet-4-5' },
    { id: 'claude-haiku-4-5' },
];

// Capture effort changes before convertClaudeMessages folds system turns into the prompt.
export function resolveClaudeModel(options, useOAuth) {
    const selected = useOAuth ? options.model || 'opus' : options.model;
    const match = models.find(model => (useOAuth && model.alias === selected)
        || selected === model.id || String(selected).startsWith(model.id + '-'));
    const id = match?.alias && match.alias === selected ? match.id : selected;

    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    const reasoning = options.reasoning_effort === 'min' ? 'low' : options.reasoning_effort;
    let effort = levels.includes(options.verbosity) ? options.verbosity
        : match?.adaptive && levels.includes(reasoning) ? reasoning : undefined;
    if (useOAuth) effort = options.output_config?.effort ?? effort ?? match?.effort;
    if (effort === 'xhigh' && !match?.noManual) effort = 'high';
    const forceAdaptive = match?.limitedOff && (['xhigh', 'max'].includes(effort)
        || options.messages?.some(m => m.role === 'system' && m.output_config?.effort && m.output_config.effort !== effort));
    const supportsEffort = match ? match.effort : useOAuth && options.output_config?.effort;
    return { ...match, known: Boolean(match), id, effort: supportsEffort ? effort : undefined, forceAdaptive };
}

function getThinking(body, model, includeReasoning) {
    const thinking = body.thinking;
    if (!model.adaptive || thinking?.type === 'adaptive') return thinking;
    if (thinking?.type === 'enabled' && !model.noManual) return thinking;

    if (['disabled', 'between_tools'].includes(thinking?.type) && !model.alwaysOn && !model.forceAdaptive) {
        if (model.betweenTools) return { type: 'between_tools' };
        if (thinking.type === 'disabled') return thinking;
    }
    return { type: 'adaptive', display: includeReasoning ? 'summarized' : 'omitted' };
}

/** Apply model constraints after SillyTavern has converted tools and structured output. */
export function applyClaudeModelOptions(body, model, options, useOAuth) {
    if (model.effort) {
        body.output_config ??= {};
        body.output_config.effort = model.effort;
    }

    const thinking = getThinking(body, model, options.include_reasoning);
    if (thinking) body.thinking = thinking;
    // Editing chat history or changing lorebook entries can invalidate an earlier
    // thinking block. Let Opus 5.6 discard only blocks whose prefix no longer matches.
    if (model.boundThinking && body.messages.some(message => message.role === 'assistant'
        && Array.isArray(message.content) && message.content.some(block => ['thinking', 'redacted_thinking'].includes(block.type)))) {
        body.thinking.block_binding ??= { prefix_mismatch_behavior: 'drop_block' };
    }
    const active = ['enabled', 'adaptive', 'between_tools'].includes(thinking?.type);
    if (active || model.noManual) {
        delete body.temperature;
        delete body.top_p;
        delete body.top_k;
    }
    if ((active || model.adaptive) && body.messages.at(-1)?.role === 'assistant') {
        body.messages.at(-1).role = 'user';
    }
    const forbidForced = useOAuth ? thinking?.type === 'enabled' || model.noForcedTools : active;
    if (forbidForced && ['any', 'tool'].includes(body.tool_choice?.type)) {
        body.tool_choice = { type: 'auto' };
    }
    if (useOAuth && active && model.known && !body.context_management) {
        body.context_management = { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] };
    }
}

function billingHeader(messages) {
    const content = messages.find(message => message.role === 'user')?.content;
    const text = typeof content === 'string' ? content : content?.find(block => block.type === 'text')?.text || '';
    // Sample UTF-16 code units, encoding each lone surrogate as U+FFFD.
    const hash = crypto.createHash('sha256').update('59cf53e54c78');
    for (const index of [4, 7, 20]) hash.update(text[index] || '0');
    const suffix = hash.update(CLAUDE_CODE_VERSION).digest('hex').slice(0, 3);
    return `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.${suffix}; cc_entrypoint=${CLAUDE_CODE_ENTRYPOINT};`;
}

/** Add the subscription identity before caching and prefill normalization. */
export function addClaudeSubscriptionIdentity(body, userId) {
    body.system = [
        { type: 'text', text: billingHeader(body.messages) },
        { type: 'text', text: 'You are a Claude agent, built on Anthropic\'s Claude Agent SDK.' },
        ...(body.system || []),
    ];
    body.metadata = { ...body.metadata, user_id: userId };
}

function subscriptionBetas(body, model) {
    const haiku = model.id.startsWith('claude-haiku-');
    const thinking = model.known || (body.thinking && body.thinking.type !== 'disabled');
    return [
        !haiku && 'claude-code-20250219',
        'oauth-2025-04-20',
        thinking && 'interleaved-thinking-2025-05-14',
        (model.known || body.context_management) && 'context-management-2025-06-27',
        haiku && 'claude-code-20250219',
        model.turnControl && 'per-turn-control-2026-07-01',
        model.toolChanges && 'mid-conversation-tool-changes-2026-07-01',
        thinking && 'thinking-token-count-2026-05-13',
        body.output_config?.effort && 'effort-2025-11-24',
        body.output_config?.format?.type === 'json_schema' && 'structured-outputs-2025-12-15',
        'extended-cache-ttl-2025-04-11',
    ].filter(Boolean).join(',');
}

export function claudeSubscriptionHeaders(body, model, sessionId) {
    const os = { linux: 'Linux', darwin: 'MacOS', win32: 'Windows', freebsd: 'FreeBSD', openbsd: 'OpenBSD' };
    return {
        'anthropic-beta': subscriptionBetas(body, model),
        'User-Agent': `claude-cli/${CLAUDE_CODE_VERSION} (external, ${CLAUDE_CODE_ENTRYPOINT})`,
        'x-app': 'cli',
        'X-Claude-Code-Session-Id': sessionId,
        'Accept': 'application/json',
        'anthropic-dangerous-direct-browser-access': 'true',
        'X-Stainless-Lang': 'js',
        'X-Stainless-Package-Version': CLAUDE_CODE_SDK_VERSION,
        'X-Stainless-Runtime': 'node',
        'X-Stainless-Runtime-Version': 'v26.12.1',
        'X-Stainless-OS': os[process.platform] || 'Unknown',
        'X-Stainless-Arch': process.arch === 'ia32' ? 'x32' : process.arch,
        'X-Stainless-Timeout': '600',
    };
}
