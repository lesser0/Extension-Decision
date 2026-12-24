/**
 * Registers STscript slash commands for reading/updating Decision settings
 * and running ad-hoc `noul`, `choice`, or `score` evaluations.
 */

import { isTrueBoolean, isFalseBoolean } from '../../../utils.js';
import { commonEnumProviders } from '../../../slash-commands/SlashCommandCommonEnumsProvider.js';
import { enumTypes } from '../../../slash-commands/SlashCommandEnumValue.js';
import { slashCommandReturnHelper } from '../../../slash-commands/SlashCommandReturnHelper.js';
import { MAX_SCAN_DEPTH } from '../../../world-info.js';
import { getSettingBounds } from './settings.js';
import { createCommandHandlers } from './command-handlers.js';
import { tr } from './i18n.js';

let commandsRegistered = false;

/**
 * Registers all `decision-*` slash commands. Safe to call more than once.
 * @param {object} api Extension public API callbacks
 * @param {() => object} api.getDecisionSettings Returns current non-secret settings copy
 * @param {(patch: object) => object} api.setDecisionSettings Updates and persists settings
 * @param {(questions: any, options?: object) => Promise<any>} api.decide Executes a decision evaluation
 * @param {((source: string, error: any) => void)|null} [api.onError=null] Optional deduplicated error reporter
 */
export function registerSlashCommands({ getDecisionSettings, setDecisionSettings, decide, onError = null }) {
    if (commandsRegistered) {
        return;
    }

    const context = SillyTavern.getContext();
    const {
        SlashCommandParser,
        SlashCommand,
        SlashCommandArgument,
        SlashCommandNamedArgument,
        SlashCommandEnumValue,
        ARGUMENT_TYPE,
    } = context;

    if (!SlashCommandParser || !SlashCommand) {
        console.warn('[Decision] SlashCommandParser unavailable; skipping slash command registration.');
        return;
    }

    commandsRegistered = true;

    const handlers = createCommandHandlers({
        getDecisionSettings,
        setDecisionSettings,
        decide,
        maxScanDepth: MAX_SCAN_DEPTH,
        isTrueBoolean,
        isFalseBoolean,
        formatObjectReturn: (returnType, results) => slashCommandReturnHelper.doReturn(returnType, results, {
            objectToStringFunc: obj => JSON.stringify(obj),
        }),
        notifyWarning: msg => toastr.warning(msg),
        notifyError: msg => toastr.error(msg),
        onError,
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'decision-wi-enabled',
        returns: tr('current enabled state (true or false)'),
        helpString: `<div>${tr('Sets whether Decision is enabled for World Info. Returns the current state if no value is given.')}</div>`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('on, off, true, false, or toggle'),
                typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('onOffToggle')(),
            }),
        ],
        callback: handlers.handleWorldInfoEnabled,
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'decision-threshold',
        returns: tr('current activation threshold'),
        helpString: `<div>${tr('Sets the activation threshold (0–1). Returns the current value if no value is given.')}</div>`,
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('number between 0 and 1'),
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
        callback: handlers.handleThreshold,
    }));

    const boundsOptions = { maxScanDepth: MAX_SCAN_DEPTH };
    const scanDepthBounds = getSettingBounds('scanDepth', boundsOptions);
    const maxRecursionBounds = getSettingBounds('maxRecursionDepth', boundsOptions);
    const maxContextBounds = getSettingBounds('maxContextLength', boundsOptions);
    const questionReserveBounds = getSettingBounds('questionContextReserve', boundsOptions);
    const maxQuestionsBounds = getSettingBounds('maxQuestionsPerRequest', boundsOptions);

    const optionalSettingCommands = [
        {
            name: 'decision-confidence',
            returns: tr('current confidence threshold, or empty if unset'),
            helpString: `<div>${tr('Sets the optional confidence threshold (0–1), or clears it with none/clear/null. Returns the current value if no value is given.')}</div>`,
            description: tr('number between 0 and 1, or none/clear/null'),
            callback: handlers.handleConfidence,
        },
        {
            name: 'decision-scan-depth',
            returns: tr('current scan depth override, or empty if unset'),
            helpString: `<div>${tr('Sets the optional scan depth override (0–{max}), or clears it with none/clear/null. Returns the current value if no value is given.', { max: scanDepthBounds.max })}</div>`,
            description: tr('integer between 0 and {max}, or none/clear/null', { max: scanDepthBounds.max }),
            callback: handlers.handleScanDepth,
        },
        {
            name: 'decision-wi-max-recursion',
            returns: tr('current max recursion depth override, or empty if unset'),
            helpString: `<div>${tr('Sets the optional max recursion depth (0–{max}, 0 = no limit), or clears it with none/clear/null. Returns the current value if no value is given.', { max: maxRecursionBounds.max })}</div>`,
            description: tr('integer between 0 and {max}, or none/clear/null', { max: maxRecursionBounds.max }),
            callback: handlers.handleMaxRecursion,
        },
        {
            name: 'decision-max-context',
            returns: tr('current max context length override, or empty if unset'),
            helpString: `<div>${tr('Sets the optional max context length ({min}–{max}), or clears it with none/clear/null. Returns the current value if no value is given.', maxContextBounds)}</div>`,
            description: tr('integer between {min} and {max}, or none/clear/null', maxContextBounds),
            callback: handlers.handleMaxContext,
        },
        {
            name: 'decision-question-reserve',
            returns: tr('current question context reserve override, or empty if unset'),
            helpString: `<div>${tr('Sets the optional question context reserve ({min}–{max}), or clears it with none/clear/null. Returns the current value if no value is given.', questionReserveBounds)}</div>`,
            description: tr('integer between {min} and {max}, or none/clear/null', questionReserveBounds),
            callback: handlers.handleQuestionReserve,
        },
        {
            name: 'decision-max-questions',
            returns: tr('current max questions per batch override, or empty if unset'),
            helpString: `<div>${tr('Sets the optional max questions per batch ({min}–{max}), or clears it with none/clear/null. Returns the current value if no value is given.', maxQuestionsBounds)}</div>`,
            description: tr('integer between {min} and {max}, or none/clear/null', maxQuestionsBounds),
            callback: handlers.handleMaxQuestions,
        },
    ];

    for (const cmd of optionalSettingCommands) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: cmd.name,
            returns: cmd.returns,
            helpString: cmd.helpString,
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: cmd.description,
                    typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                }),
            ],
            callback: cmd.callback,
        }));
    }

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'decision-decide',
        returns: tr('decision results as JSON, activated ID list, noul, choice, score, or boolean'),
        helpString: `<div>${tr('Runs a decision evaluation with a question string or a JSON array/object of noul, choice, or score questions.')}</div>`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'type',
                description: tr('question type for plain text input: noul, choice, or score'),
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                defaultValue: 'noul',
                forceEnum: true,
                enumList: [
                    new SlashCommandEnumValue('noul', tr('Yes/no probability question'), enumTypes.enum, '?'),
                    new SlashCommandEnumValue('choice', tr('Single choice from options'), enumTypes.enum, '☰'),
                    new SlashCommandEnumValue('score', tr('Ordered rubric score'), enumTypes.enum, '#'),
                ],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'criteria',
                description: tr('JSON object/array of options or rubric levels for plain text input'),
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'input',
                description: tr('custom context text; builds the default context if omitted'),
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'threshold',
                description: tr('activation threshold override (0–1) for this call'),
                typeList: [ARGUMENT_TYPE.NUMBER],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'confidence',
                description: tr('confidence threshold override (0–1 or none/clear/null) for this call'),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'scan_depth',
                description: tr('scan depth override (0–{max} or none/clear/null) for this call', { max: scanDepthBounds.max }),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'max_recursion',
                description: tr('max recursion depth override (0–{max} or none/clear/null) for this call', { max: maxRecursionBounds.max }),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'max_context',
                description: tr('max context length override ({min}–{max} or none/clear/null) for this call', maxContextBounds),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'question_reserve',
                description: tr('question context reserve override ({min}–{max} or none/clear/null) for this call', questionReserveBounds),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'max_questions',
                description: tr('max questions per batch override ({min}–{max} or none/clear/null) for this call', maxQuestionsBounds),
                typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'return',
                description: tr('output format'),
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                defaultValue: 'object',
                forceEnum: true,
                enumList: [
                    new SlashCommandEnumValue('bool', tr('Return true or false for the first question'), enumTypes.enum, '?'),
                    new SlashCommandEnumValue('noul', tr('Return noul probability for the first question'), enumTypes.enum, '%'),
                    new SlashCommandEnumValue('choice', tr('Return selected choice for the first question'), enumTypes.enum, '☰'),
                    new SlashCommandEnumValue('score', tr('Return numeric score for the first question'), enumTypes.enum, '#'),
                    new SlashCommandEnumValue('ids', tr('Return JSON array of activated question IDs'), enumTypes.variable, '[]'),
                    ...slashCommandReturnHelper.enumList({ allowObject: true }),
                ],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('question text or JSON array/object of questions'),
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
        ],
        callback: handlers.handleDecide,
    }));
}
