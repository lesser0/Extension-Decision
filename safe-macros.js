/**
 * Evaluates SillyTavern macros without side effects on stored variables or banned word lists
 * across both the experimental CST macro engine and the legacy regex engine.
 */

const MUTATING_VAR_DROP_OPS = new Set(['=', '+=', '-=']);
const MUTATING_VAR_STEP_OPS = new Set(['++', '--']);
const MUTATING_VAR_ASSIGN_FALLBACK_OPS = Object.freeze({ '||=': '||', '??=': '??' });
const NOOP_STATEFUL_MACROS = [
    'setvar',
    'addvar',
    'deletevar',
    'flushvar',
    'setvarkey',
    'setvarindex',
    'setglobalvar',
    'addglobalvar',
    'deleteglobalvar',
    'flushglobalvar',
    'setglobalvarkey',
    'setglobalvarindex',
    'banned',
];
const LEGACY_MARKER_REGEX = /<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/i;
const VAR_SHORTHAND_HINT_REGEX = /\{\{[^}]*[.$]/;

/**
 * Dynamically scoped context used by the singleton `SAFE_DYNAMIC_MACROS` handlers
 * during synchronous `substituteParams` execution.
 * @type {object|null}
 */
let activeMacroContext = null;

/**
 * Computes the hypothetical result of incrementing/decrementing a variable
 * without mutating `chatMetadata` or `extensionSettings`.
 * Mirrors `getLocalVariable`/`getGlobalVariable` + `addLocalVariable`/`addGlobalVariable`.
 * @param {boolean} isGlobal Whether to read from global variables instead of local chat variables
 * @param {string} varName Variable name
 * @param {number} delta Numeric step (`1` or `-1`)
 * @param {object} [context] Optional context override
 * @returns {string}
 */
function computePureVariableDelta(isGlobal, varName, delta, context) {
    if (!varName) {
        return '';
    }
    const resolvedContext = context ?? activeMacroContext ?? globalThis.SillyTavern?.getContext?.();
    const raw = isGlobal
        ? resolvedContext?.extensionSettings?.variables?.global?.[varName]
        : resolvedContext?.chatMetadata?.variables?.[varName];
    const current = (raw?.trim?.() === '' || isNaN(Number(raw))) ? (raw || '') : Number(raw);
    const base = current || 0;
    try {
        const parsed = JSON.parse(base);
        if (Array.isArray(parsed)) {
            return JSON.stringify([...parsed, delta]);
        }
    } catch {
        // ignore non-array values
    }
    if (isNaN(Number(base))) {
        return String(base || '') + delta;
    }
    const next = Number(base) + delta;
    return Number.isNaN(next) ? '' : String(next);
}

/**
 * Rewrites mutating variable shorthand expressions (`=`, `+=`, `-=`, `++`, `--`, `||=`, `??=`)
 * in the new macro engine's CST so evaluation never mutates stored variables.
 * @param {string} text Raw text
 * @param {{ parseDocument: (input: string) => { cst: any } }} macroParser SillyTavern `macros.parser`
 * @returns {string}
 */
function neutralizeMutatingVariableShorthands(text, macroParser) {
    const { cst } = macroParser.parseDocument(text);
    if (!cst || typeof cst !== 'object' || !cst.children) {
        return text;
    }

    /** @type {Array<{ start: number, end: number, replacement: string }>} */
    const edits = [];

    const visit = (node) => {
        if (!node || typeof node !== 'object' || !('name' in node) || !('children' in node)) {
            return;
        }

        if (node.name === 'macro') {
            const startToken = node.children?.['Macro.Start']?.[0];
            const endToken = node.children?.['Macro.End']?.[0];
            const isCompleteMacro = Boolean(
                startToken
                && endToken
                && !endToken.isInsertedInRecovery
                && typeof startToken.startOffset === 'number'
                && typeof endToken.endOffset === 'number',
            );

            // Only rewrite variableExpr on complete macros; incomplete outer macros still recurse
            // into children because MacroCstWalker.#flattenIncompleteMacro evaluates nested complete macros.
            const variableExpr = isCompleteMacro ? node.children?.variableExpr?.[0] : null;
            if (variableExpr) {
                const operatorNode = variableExpr.children?.variableOperator?.[0];
                const opToken = operatorNode?.children?.['Var.operator']?.[0];
                const op = opToken?.image;

                if (MUTATING_VAR_DROP_OPS.has(op)) {
                    edits.push({ start: startToken.startOffset, end: endToken.endOffset, replacement: '' });
                    return;
                }

                if (MUTATING_VAR_STEP_OPS.has(op)) {
                    const isLocal = (variableExpr.children?.['Var.scope'] || [])
                        .some(token => token?.tokenType?.name === 'Var.LocalPrefix');
                    const scope = isLocal ? 'local' : 'global';
                    const varName = variableExpr.children?.['Var.identifier']?.[0]?.image || '';
                    // Helper names must start with [a-zA-Z] per MacroLexer's identifier pattern.
                    const helperName = op === '++' ? 'decisionPureInc' : 'decisionPureDec';
                    edits.push({
                        start: startToken.startOffset,
                        end: endToken.endOffset,
                        replacement: `{{${helperName}::${scope}::${varName}}}`,
                    });
                    return;
                }

                if (op && Object.hasOwn(MUTATING_VAR_ASSIGN_FALLBACK_OPS, op)) {
                    edits.push({
                        start: opToken.startOffset,
                        end: opToken.endOffset,
                        replacement: MUTATING_VAR_ASSIGN_FALLBACK_OPS[op],
                    });
                    const valueNodes = operatorNode?.children?.['Var.value'] || [];
                    for (const valueNode of valueNodes) {
                        visit(valueNode);
                    }
                    return;
                }
            }
        }

        for (const list of Object.values(node.children || {})) {
            if (!Array.isArray(list)) {
                continue;
            }
            for (const element of list) {
                visit(element);
            }
        }
    };

    visit(cst);

    if (edits.length === 0) {
        return text;
    }

    edits.sort((a, b) => b.start - a.start);
    let result = text;
    for (const edit of edits) {
        result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end + 1);
    }
    return result;
}

/**
 * Builds dynamic macro overrides for the new macro engine that neutralize all built-in
 * mutating macros while preserving pure evaluation for `inc*`/`dec*`.
 * @returns {Record<string, object>}
 */
function buildSafeDynamicMacros() {
    /** @type {Record<string, object>} */
    const overrides = {};
    const noopDef = { list: true, strictArgs: false, handler: () => '' };

    for (const name of NOOP_STATEFUL_MACROS) {
        overrides[name] = noopDef;
    }

    const stepDefs = [
        ['incvar', false, 1],
        ['decvar', false, -1],
        ['incglobalvar', true, 1],
        ['decglobalvar', true, -1],
    ];
    for (const [name, isGlobal, delta] of stepDefs) {
        overrides[name] = {
            unnamedArgs: [{ name: 'name', optional: true, type: 'string' }],
            list: true,
            strictArgs: false,
            handler: ({ unnamedArgs: [varName] }) => computePureVariableDelta(isGlobal, String(varName ?? ''), delta),
        };
    }

    overrides.decisionpureinc = {
        unnamedArgs: 2,
        strictArgs: false,
        handler: ({ unnamedArgs: [scope, varName] }) => computePureVariableDelta(scope === 'global', String(varName ?? ''), 1),
    };
    overrides.decisionpuredec = {
        unnamedArgs: 2,
        strictArgs: false,
        handler: ({ unnamedArgs: [scope, varName] }) => computePureVariableDelta(scope === 'global', String(varName ?? ''), -1),
    };

    return overrides;
}

const SAFE_DYNAMIC_MACROS = Object.freeze(buildSafeDynamicMacros());

/**
 * Neutralizes built-in mutating macros matching legacy `variables.js` / `macros.js` regexes
 * before running the legacy macro engine.
 * @param {string} text Raw text
 * @param {object} context Context object providing stored variables
 * @returns {string}
 */
function neutralizeLegacyStatefulMacros(text, context) {
    return text
        .replace(/\{\{(?:setvar|addvar|setglobalvar|addglobalvar)::[^:]+::[^}]*\}\}/gi, '')
        .replace(/\{\{incvar::([^}]+)\}\}/gi, (_, name) => computePureVariableDelta(false, name.trim(), 1, context))
        .replace(/\{\{decvar::([^}]+)\}\}/gi, (_, name) => computePureVariableDelta(false, name.trim(), -1, context))
        .replace(/\{\{incglobalvar::([^}]+)\}\}/gi, (_, name) => computePureVariableDelta(true, name.trim(), 1, context))
        .replace(/\{\{decglobalvar::([^}]+)\}\}/gi, (_, name) => computePureVariableDelta(true, name.trim(), -1, context))
        .replace(/\{\{banned ".*?"\}\}/gi, '');
}

/**
 * Evaluates SillyTavern macros without side effects on stored variables or banned word lists.
 * Works with both the new macro engine and the legacy regex-based engine.
 * @param {string} text Raw text
 * @param {object} [options={}] Substitution options
 * @param {Function} [options.substituteParams] Optional override for `context.substituteParams`
 * @param {string} [options.name1=''] Override for `{{user}}`
 * @param {string} [options.name2=''] Override for `{{char}}`
 * @param {boolean} [options.replaceCharacterCard] Optional `replaceCharacterCard` flag forwarded to `substituteParams`
 * @param {object} [options.context] Optional runtime context override (defaults to `globalThis.SillyTavern?.getContext?.()`)
 * @returns {string}
 */
export function substituteSideEffectFreeMacros(text, { substituteParams, name1 = '', name2 = '', replaceCharacterCard, context } = {}) {
    if (!text) {
        return '';
    }
    const raw = String(text);
    if (!raw.includes('{{') && !LEGACY_MARKER_REGEX.test(raw)) {
        return raw;
    }

    const resolvedContext = context ?? globalThis.SillyTavern?.getContext?.() ?? {};
    const subFn = typeof substituteParams === 'function' ? substituteParams : resolvedContext.substituteParams;
    if (typeof subFn !== 'function') {
        return raw
            .replace(/\{\{user\}\}/gi, String(name1))
            .replace(/\{\{char\}\}/gi, String(name2));
    }

    const useNewEngine = Boolean(resolvedContext.powerUserSettings?.experimental_macro_engine && resolvedContext.macros?.parser);
    if (useNewEngine) {
        const prepared = VAR_SHORTHAND_HINT_REGEX.test(raw)
            ? neutralizeMutatingVariableShorthands(raw, resolvedContext.macros.parser)
            : raw;
        const prevContext = activeMacroContext;
        activeMacroContext = resolvedContext;
        try {
            return String(subFn(prepared, {
                name1Override: name1 || undefined,
                name2Override: name2 || undefined,
                ...(replaceCharacterCard !== undefined ? { replaceCharacterCard } : {}),
                dynamicMacros: SAFE_DYNAMIC_MACROS,
            }) ?? '');
        } finally {
            activeMacroContext = prevContext;
        }
    }

    const prepared = neutralizeLegacyStatefulMacros(raw, resolvedContext);
    return String(subFn(prepared, {
        name1Override: name1 || undefined,
        name2Override: name2 || undefined,
        ...(replaceCharacterCard !== undefined ? { replaceCharacterCard } : {}),
    }) ?? '');
}
