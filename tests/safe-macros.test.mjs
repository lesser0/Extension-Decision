import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { substituteSideEffectFreeMacros } from '../safe-macros.js';

function makeToken(image, startOffset, endOffset, extra = {}) {
    return { image, startOffset, endOffset, ...extra };
}

function makeVarMacroNode(raw, {
    startOffset,
    endOffset,
    op,
    opOffset,
    isLocal = false,
    identifier = '',
    valueNodes = [],
    isInsertedInRecovery = false,
}) {
    const scopeTokens = isLocal
        ? [makeToken('.', startOffset + 2, startOffset + 2, { tokenType: { name: 'Var.LocalPrefix' } })]
        : [makeToken('$', startOffset + 2, startOffset + 2, { tokenType: { name: 'Var.GlobalPrefix' } })];

    return {
        name: 'macro',
        children: {
            'Macro.Start': [makeToken('{{', startOffset, startOffset + 1)],
            'Macro.End': [makeToken('}}', endOffset - 1, endOffset, { isInsertedInRecovery })],
            variableExpr: [
                {
                    name: 'variableExpr',
                    children: {
                        'Var.scope': scopeTokens,
                        'Var.identifier': [makeToken(identifier, startOffset + 3, startOffset + 3 + identifier.length - 1)],
                        variableOperator: [
                            {
                                name: 'variableOperator',
                                children: {
                                    'Var.operator': [makeToken(op, opOffset, opOffset + op.length - 1)],
                                    'Var.value': valueNodes,
                                },
                            },
                        ],
                    },
                },
            ],
        },
        _raw: raw,
    };
}

function makeDocument(children) {
    return {
        cst: {
            name: 'document',
            children: { macro: children },
        },
    };
}

describe('safe-macros fast paths and fallback', () => {
    it('returns empty for falsy inputs and skips substituteParams for plain text', () => {
        let calls = 0;
        const context = { substituteParams: () => { calls++; return 'changed'; } };

        assert.equal(substituteSideEffectFreeMacros('', { context }), '');
        assert.equal(substituteSideEffectFreeMacros(null, { context }), '');
        assert.equal(substituteSideEffectFreeMacros(undefined, { context }), '');
        assert.equal(substituteSideEffectFreeMacros('plain text with no markers', { context }), 'plain text with no markers');
        assert.equal(calls, 0);
    });

    it('invokes substituteParams for legacy angle-bracket markers', () => {
        const seen = [];
        const context = {
            substituteParams: (text, opts) => {
                seen.push({ text, opts });
                return text.replace(/<USER>/gi, opts.name1Override).replace(/<CHAR>/gi, opts.name2Override);
            },
        };

        for (const marker of ['<USER>', '<CHAR>', '<BOT>', '<GROUP>', '<CHARIFNOTGROUP>']) {
            substituteSideEffectFreeMacros(`Hello ${marker}`, { name1: 'Bob', name2: 'Alice', context });
        }
        assert.equal(seen.length, 5);
        assert.equal(seen[0].opts.name1Override, 'Bob');
        assert.equal(seen[0].opts.name2Override, 'Alice');
    });

    it('falls back to case-insensitive {{user}}/{{char}} replacement when substituteParams is missing', () => {
        assert.equal(
            substituteSideEffectFreeMacros('{{User}} meets {{CHAR}}', { name1: 'Bob', name2: 'Alice', context: {} }),
            'Bob meets Alice',
        );
    });
});

describe('safe-macros legacy engine sanitization', () => {
    it('neutralizes mutating macros and computes pure deltas without mutating context variables', () => {
        const context = {
            powerUserSettings: { experimental_macro_engine: false },
            chatMetadata: {
                variables: {
                    num: '5',
                    empty: '',
                    arr: '[1,2]',
                    str: 'abc',
                },
            },
            extensionSettings: {
                variables: {
                    global: {
                        gnum: '10',
                    },
                },
            },
            substituteParams: (text, opts) => {
                assert.equal('dynamicMacros' in opts, false);
                assert.equal(opts.name1Override, 'Bob');
                assert.equal(opts.name2Override, 'Alice');
                assert.equal(opts.replaceCharacterCard, false);
                return text;
            },
        };

        const input = [
            '{{setvar::num::99}}',
            '{{addvar::num::1}}',
            '{{setglobalvar::gnum::99}}',
            '{{addglobalvar::gnum::1}}',
            '{{banned "secret"}}',
            '[{{incvar::num}}]',
            '[{{decvar::num}}]',
            '[{{incvar::missing}}]',
            '[{{decvar::empty}}]',
            '[{{incvar::arr}}]',
            '[{{decvar::arr}}]',
            '[{{incvar::str}}]',
            '[{{decvar::str}}]',
            '[{{incglobalvar::gnum}}]',
            '[{{decglobalvar::gnum}}]',
        ].join('');

        const output = substituteSideEffectFreeMacros(input, {
            name1: 'Bob',
            name2: 'Alice',
            replaceCharacterCard: false,
            context,
        });

        assert.equal(output, '[6][4][1][-1][[1,2,1]][[1,2,-1]][abc1][abc-1][11][9]');
        assert.deepEqual(context.chatMetadata.variables, {
            num: '5',
            empty: '',
            arr: '[1,2]',
            str: 'abc',
        });
        assert.deepEqual(context.extensionSettings.variables.global, {
            gnum: '10',
        });
    });

    it('omits replaceCharacterCard option when undefined', () => {
        let receivedOpts = null;
        const context = {
            powerUserSettings: { experimental_macro_engine: false },
            substituteParams: (text, opts) => {
                receivedOpts = opts;
                return text;
            },
        };

        substituteSideEffectFreeMacros('{{user}}', { name1: 'Bob', context });
        assert.equal('replaceCharacterCard' in receivedOpts, false);
    });
});

describe('safe-macros new CST macro engine', () => {
    it('passes frozen dynamicMacros, skips parser when no shorthand hint exists, and runs pure handlers', () => {
        let parseCalls = 0;
        let capturedDynamic = null;
        const context = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: {
                parser: {
                    parseDocument: () => {
                        parseCalls++;
                        return { cst: null };
                    },
                },
            },
            chatMetadata: { variables: { hp: '20' } },
            extensionSettings: { variables: { global: { mana: '8' } } },
            substituteParams: (text, opts) => {
                capturedDynamic = opts.dynamicMacros;
                assert.equal(Object.isFrozen(opts.dynamicMacros), true);
                return [
                    opts.dynamicMacros.setvar.handler({ unnamedArgs: ['hp', '0'] }),
                    opts.dynamicMacros.addvar.handler({ unnamedArgs: ['hp', '5'] }),
                    opts.dynamicMacros.deletevar.handler({ unnamedArgs: ['hp'] }),
                    opts.dynamicMacros.flushvar.handler({ unnamedArgs: ['hp'] }),
                    opts.dynamicMacros.setvarkey.handler({ unnamedArgs: ['hp', 'k', 'v'] }),
                    opts.dynamicMacros.setvarindex.handler({ unnamedArgs: ['hp', '0', 'v'] }),
                    opts.dynamicMacros.setglobalvar.handler({ unnamedArgs: ['mana', '0'] }),
                    opts.dynamicMacros.addglobalvar.handler({ unnamedArgs: ['mana', '5'] }),
                    opts.dynamicMacros.deleteglobalvar.handler({ unnamedArgs: ['mana'] }),
                    opts.dynamicMacros.flushglobalvar.handler({ unnamedArgs: ['mana'] }),
                    opts.dynamicMacros.setglobalvarkey.handler({ unnamedArgs: ['mana', 'k', 'v'] }),
                    opts.dynamicMacros.setglobalvarindex.handler({ unnamedArgs: ['mana', '0', 'v'] }),
                    opts.dynamicMacros.banned.handler({ unnamedArgs: ['word'] }),
                    opts.dynamicMacros.incvar.handler({ unnamedArgs: ['hp'] }),
                    opts.dynamicMacros.decvar.handler({ unnamedArgs: ['hp'] }),
                    opts.dynamicMacros.incglobalvar.handler({ unnamedArgs: ['mana'] }),
                    opts.dynamicMacros.decglobalvar.handler({ unnamedArgs: ['mana'] }),
                ].join('|');
            },
        };

        const out = substituteSideEffectFreeMacros('{{getvar::hp}}', { context });
        assert.equal(parseCalls, 0);
        assert.equal(out, '|||||||||||||21|19|9|7');
        assert.equal(context.chatMetadata.variables.hp, '20');
        assert.equal(context.extensionSettings.variables.global.mana, '8');
        assert.equal(typeof capturedDynamic.decisionpureinc.handler, 'function');
        assert.equal(typeof capturedDynamic.decisionpuredec.handler, 'function');
    });

    it('drops =, +=, -=, rewrites ++/-- to pure helpers, and handles null CST', () => {
        const text = 'A{{.x=1}}B{{.y+=2}}C{{$z-=3}}D{{.c++}}E{{$g--}}F';
        const m1 = '{{.x=1}}';
        const m2 = '{{.y+=2}}';
        const m3 = '{{$z-=3}}';
        const m4 = '{{.c++}}';
        const m5 = '{{$g--}}';

        const s1 = text.indexOf(m1);
        const s2 = text.indexOf(m2);
        const s3 = text.indexOf(m3);
        const s4 = text.indexOf(m4);
        const s5 = text.indexOf(m5);

        const doc = makeDocument([
            makeVarMacroNode(m1, { startOffset: s1, endOffset: s1 + m1.length - 1, op: '=', opOffset: s1 + 4, isLocal: true, identifier: 'x' }),
            makeVarMacroNode(m2, { startOffset: s2, endOffset: s2 + m2.length - 1, op: '+=', opOffset: s2 + 4, isLocal: true, identifier: 'y' }),
            makeVarMacroNode(m3, { startOffset: s3, endOffset: s3 + m3.length - 1, op: '-=', opOffset: s3 + 4, isLocal: false, identifier: 'z' }),
            makeVarMacroNode(m4, { startOffset: s4, endOffset: s4 + m4.length - 1, op: '++', opOffset: s4 + 4, isLocal: true, identifier: 'c' }),
            makeVarMacroNode(m5, { startOffset: s5, endOffset: s5 + m5.length - 1, op: '--', opOffset: s5 + 4, isLocal: false, identifier: 'g' }),
        ]);

        let preparedText = '';
        const context = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => doc } },
            chatMetadata: { variables: { c: '4' } },
            extensionSettings: { variables: { global: { g: '10' } } },
            substituteParams: (prepared, opts) => {
                preparedText = prepared;
                return prepared
                    .replace('{{decisionPureInc::local::c}}', opts.dynamicMacros.decisionpureinc.handler({ unnamedArgs: ['local', 'c'] }))
                    .replace('{{decisionPureDec::global::g}}', opts.dynamicMacros.decisionpuredec.handler({ unnamedArgs: ['global', 'g'] }));
            },
        };

        assert.equal(substituteSideEffectFreeMacros(text, { context }), 'ABCD5E9F');
        assert.equal(preparedText, 'ABCD{{decisionPureInc::local::c}}E{{decisionPureDec::global::g}}F');
        assert.equal(context.chatMetadata.variables.c, '4');
        assert.equal(context.extensionSettings.variables.global.g, '10');

        const nullCstContext = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => ({ cst: null }) } },
            substituteParams: prepared => prepared,
        };
        assert.equal(substituteSideEffectFreeMacros('{{.raw}}', { context: nullCstContext }), '{{.raw}}');
    });

    it('rewrites ||= and ??= while recursing into Var.value and incomplete outer macros', () => {
        const text = '{{.a||={{.inner=1}}}}|{{$b??=ok}}|{{.outer={{.nested=2}}';
        const inner1 = '{{.inner=1}}';
        const outer1 = '{{.a||={{.inner=1}}}}';
        const outer2 = '{{$b??=ok}}';
        const nested2 = '{{.nested=2}}';
        const outer3 = '{{.outer={{.nested=2}}';

        const sOuter1 = text.indexOf(outer1);
        const sInner1 = text.indexOf(inner1);
        const sOuter2 = text.indexOf(outer2);
        const sOuter3 = text.indexOf(outer3);
        const sNested2 = text.indexOf(nested2);

        const doc = makeDocument([
            makeVarMacroNode(outer1, {
                startOffset: sOuter1,
                endOffset: sOuter1 + outer1.length - 1,
                op: '||=',
                opOffset: text.indexOf('||=', sOuter1),
                isLocal: true,
                identifier: 'a',
                valueNodes: [
                    makeVarMacroNode(inner1, {
                        startOffset: sInner1,
                        endOffset: sInner1 + inner1.length - 1,
                        op: '=',
                        opOffset: text.indexOf('=', sInner1),
                        isLocal: true,
                        identifier: 'inner',
                    }),
                ],
            }),
            makeVarMacroNode(outer2, {
                startOffset: sOuter2,
                endOffset: sOuter2 + outer2.length - 1,
                op: '??=',
                opOffset: text.indexOf('??=', sOuter2),
                isLocal: false,
                identifier: 'b',
            }),
            makeVarMacroNode(outer3, {
                startOffset: sOuter3,
                endOffset: sOuter3 + outer3.length - 1,
                op: '=',
                opOffset: text.indexOf('=', sOuter3),
                isLocal: true,
                identifier: 'outer',
                isInsertedInRecovery: true,
                valueNodes: [
                    makeVarMacroNode(nested2, {
                        startOffset: sNested2,
                        endOffset: sNested2 + nested2.length - 1,
                        op: '=',
                        opOffset: text.indexOf('=', sNested2),
                        isLocal: true,
                        identifier: 'nested',
                    }),
                ],
            }),
        ]);

        const context = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => doc } },
            substituteParams: prepared => prepared,
        };

        assert.equal(
            substituteSideEffectFreeMacros(text, { context }),
            '{{.a||}}|{{$b??ok}}|{{.outer=',
        );
    });

    it('restores activeMacroContext across re-entrant calls and thrown errors', () => {
        const innerContext = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => ({ cst: null }) } },
            chatMetadata: { variables: { v: '100' } },
            substituteParams: (_text, opts) => opts.dynamicMacros.incvar.handler({ unnamedArgs: ['v'] }),
        };

        const outerContext = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => ({ cst: null }) } },
            chatMetadata: { variables: { v: '1' } },
            substituteParams: (_text, opts) => {
                const before = opts.dynamicMacros.incvar.handler({ unnamedArgs: ['v'] });
                const inner = substituteSideEffectFreeMacros('{{incvar::v}}', { context: innerContext });
                const after = opts.dynamicMacros.incvar.handler({ unnamedArgs: ['v'] });
                return `${before},${inner},${after}`;
            },
        };

        assert.equal(substituteSideEffectFreeMacros('{{incvar::v}}', { context: outerContext }), '2,101,2');

        const throwingContext = {
            powerUserSettings: { experimental_macro_engine: true },
            macros: { parser: { parseDocument: () => ({ cst: null }) } },
            chatMetadata: { variables: { v: '999' } },
            substituteParams: () => { throw new Error('boom'); },
        };

        assert.throws(() => substituteSideEffectFreeMacros('{{incvar::v}}', { context: throwingContext }), /boom/);
        // Next call must read its own context cleanly (not leaked throwingContext).
        assert.equal(substituteSideEffectFreeMacros('{{incvar::v}}', { context: innerContext }), '101');
    });
});
