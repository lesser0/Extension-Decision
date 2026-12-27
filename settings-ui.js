/**
 * Settings UI controller for the Decision extension.
 * Manages DOM rendering, sortable API list management, overlay editor popup,
 * provider key-button syncing, and warning banners.
 */

import { getWorldInfoSettings, MAX_SCAN_DEPTH } from '../../../world-info.js';
import { getSortableDelay } from '../../../utils.js';
import {
    API_FORMATS,
    FORMAT_DEFAULTS,
    resolveApiConfig,
    getEndpointApiKeyCount,
    hasEndpointApiKey,
    testDecisionsConnection,
    formatDecisionError,
    formatDecisionToast,
} from './decision-api.js';
import {
    applyUiSetting,
    applyApiUiSetting,
    createApiEntry,
    normalizeApiEntry,
} from './settings.js';
import { tr, applyTranslations } from './i18n.js';

function formatOptionalValue(value) {
    return (value === null || value === undefined) ? '' : String(value);
}

function getFormatLabel(apiFormat) {
    switch (apiFormat) {
        case API_FORMATS.JEV:
            return tr('Jev / System One');
        case API_FORMATS.OPENAI:
            return tr('OpenAI Decisions');
        case API_FORMATS.GEMINI:
        default:
            return tr('Gemini Decisions');
    }
}

function formatKeyStatus(apiConfig, keyCount) {
    if (!apiConfig.isEndpointValid) {
        return { text: tr('Invalid URL'), configured: false, invalid: true };
    }
    if (keyCount > 1) {
        return { text: tr('{count} keys configured', { count: keyCount }), configured: true, invalid: false };
    }
    if (keyCount === 1) {
        return { text: tr('Configured'), configured: true, invalid: false };
    }
    return { text: tr('Not configured'), configured: false, invalid: false };
}

/**
 * Creates the Settings UI adapter bound to the extension folder and live settings reader.
 * @param {object} options Adapter options
 * @param {string} options.extensionFolder Extension folder path passed to `renderExtensionTemplateAsync`
 * @param {() => object} options.getSettings Returns the mutable persistent settings object
 * @param {object} options.providerTransport Unified Provider Transport adapter
 * @param {((source: string, error: any, meta?: Record<string, any>|null, options?: { forceNotify?: boolean }) => void)|null} [options.onError=null] Optional deduplicated error reporter
 * @param {((source: string, outcome: { level: 'error'|'warning'|'success', error?: any, errors?: any[], summary?: string }, options?: { forceNotify?: boolean }) => void)|null} [options.onOutcome=null] Optional final outcome notifier
 * @returns {{ mount: () => Promise<void>, sync: (settingsOverride?: object|null) => void, refresh: () => void }}
 */
export function createSettingsUi({ extensionFolder, getSettings, providerTransport, onError = null, onOutcome = null }) {
    let isBound = false;
    let isSortableBound = false;
    /** @type {(() => void)|null} */
    let activeEditorRefresh = null;

    function isMounted() {
        return Boolean(document.getElementById('decision_settings'));
    }

    function ensureApisArray(settings) {
        if (!Array.isArray(settings.apis)) {
            settings.apis = [];
        }
        return settings.apis;
    }

    /**
     * Renders the Regex-style ordered API list inside the Connection section.
     * @param {object|null} [settingsOverride=null] Optional settings override (e.g. DEFAULT_SETTINGS during cleanup)
     */
    function renderApiList(settingsOverride = null) {
        const $list = $('#decision_api_list');
        const template = document.getElementById('decision_api_row_template');
        if (!$list.length || !(template instanceof HTMLTemplateElement)) {
            return;
        }

        const settings = settingsOverride ?? getSettings();
        const apis = Array.isArray(settings?.apis) ? settings.apis : [];
        const supported = providerTransport.isSupported();
        const { saveSettingsDebounced } = SillyTavern.getContext();

        $list.empty();

        apis.forEach((rawEntry) => {
            const entry = rawEntry;
            const apiConfig = resolveApiConfig(entry);
            const keyCount = (supported && apiConfig.isEndpointValid)
                ? getEndpointApiKeyCount(apiConfig.endpointUrl, providerTransport)
                : 0;
            const status = formatKeyStatus(apiConfig, keyCount);
            const displayName = entry.name || getFormatLabel(apiConfig.apiFormat);

            const fragment = template.content.cloneNode(true);
            applyTranslations(fragment);
            const $row = $(fragment).find('.decision-api-item');

            $row.attr('data-id', entry.id);
            $row.toggleClass('is-disabled', entry.enabled === false);

            $row.find('.decision-api-name')
                .text(displayName)
                .attr('title', apiConfig.endpointUrl ? `${displayName} (${apiConfig.endpointUrl})` : displayName);

            $row.find('.decision-api-meta')
                .text(`${apiConfig.model} · ${status.text}`)
                .toggleClass('is-configured', status.configured)
                .toggleClass('is-invalid', status.invalid);

            $row.find('.decision-api-enabled')
                .prop('checked', entry.enabled !== false)
                .on('change', function () {
                    const checked = Boolean($(this).prop('checked'));
                    const liveApis = ensureApisArray(getSettings());
                    const target = liveApis.find(item => item.id === entry.id);
                    if (!target) {
                        return;
                    }
                    target.enabled = checked;
                    $row.toggleClass('is-disabled', !checked);
                    saveSettingsDebounced();
                });

            $row.find('.decision-api-edit').on('click', async () => {
                const liveApis = ensureApisArray(getSettings());
                const target = liveApis.find(item => item.id === entry.id);
                if (!target) {
                    return;
                }
                await openApiEditor(target, { isNew: false });
            });

            $row.find('.decision-api-delete').on('click', async () => {
                const { callGenericPopup, POPUP_TYPE } = SillyTavern.getContext();
                const confirmed = await callGenericPopup(
                    tr('Delete this API configuration?'),
                    POPUP_TYPE.CONFIRM,
                );
                if (!confirmed) {
                    return;
                }
                const liveApis = ensureApisArray(getSettings());
                const index = liveApis.findIndex(item => item.id === entry.id);
                if (index !== -1) {
                    liveApis.splice(index, 1);
                    saveSettingsDebounced();
                    renderApiList();
                }
            });

            $list.append($row);
        });

        if (!isSortableBound && typeof $.fn?.sortable === 'function') {
            isSortableBound = true;
            $list.sortable({
                delay: getSortableDelay(),
                handle: '.drag-handle',
                axis: 'y',
                stop() {
                    const liveApis = ensureApisArray(getSettings());
                    const byId = new Map(liveApis.map(item => [item.id, item]));
                    const reordered = [];
                    $list.children('.decision-api-item').each(function () {
                        const id = $(this).attr('data-id');
                        if (id && byId.has(id)) {
                            reordered.push(byId.get(id));
                            byId.delete(id);
                        }
                    });
                    for (const leftover of byId.values()) {
                        reordered.push(leftover);
                    }
                    getSettings().apis = reordered;
                    saveSettingsDebounced();
                    renderApiList();
                },
            });
        }
    }

    /**
     * Opens the overlay connection editor popup for creating or editing a single API entry.
     * Edits are applied to a draft copy and committed only when Save is clicked.
     * @param {object} sourceEntry Entry to edit or newly created draft
     * @param {{ isNew: boolean }} options Editor mode
     */
    async function openApiEditor(sourceEntry, { isNew }) {
        const template = document.getElementById('decision_api_editor_template');
        if (!(template instanceof HTMLTemplateElement)) {
            return;
        }

        const draft = normalizeApiEntry(sourceEntry, sourceEntry.id);
        const fragment = template.content.cloneNode(true);
        applyTranslations(fragment);
        const $editor = $('<div>').append(fragment);
        /** @type {string|null} */
        let mountedKeyButtonHost = null;

        const updatePlaceholders = (apiFormat) => {
            const defaults = FORMAT_DEFAULTS[apiFormat] ?? FORMAT_DEFAULTS[API_FORMATS.GEMINI];
            $editor.find('#decision_editor_api_endpoint').attr('placeholder', defaults.placeholderEndpoint);
            $editor.find('#decision_editor_model').attr('placeholder', defaults.model);
            $editor.find('#decision_editor_max_context_length').attr('placeholder', tr('Default: {value}', { value: defaults.maxContextLength }));
            $editor.find('#decision_editor_question_context_reserve').attr('placeholder', tr('Default: {value}', { value: defaults.questionContextReserve }));
            $editor.find('#decision_editor_max_questions_per_request').attr('placeholder', tr('Default: {value}', { value: defaults.maxQuestionsPerRequest }));
        };

        const syncEditorKeyButton = (apiConfig) => {
            const supported = providerTransport.isSupported();
            const $keyContainer = $editor.find('#decision_editor_key_button_container');
            if (!supported || !apiConfig.isEndpointValid) {
                $keyContainer.empty();
                mountedKeyButtonHost = null;
                return;
            }
            if (mountedKeyButtonHost === apiConfig.host && $keyContainer.children().length > 0) {
                return;
            }
            $keyContainer.empty();
            const keyButton = providerTransport.createKeyButton(apiConfig.endpointUrl, {
                label: tr('Manage API Key'),
            });
            if (keyButton) {
                $keyContainer.append(keyButton);
                mountedKeyButtonHost = apiConfig.host;
            } else {
                mountedKeyButtonHost = null;
            }
        };

        const refreshEditorStatus = () => {
            const supported = providerTransport.isSupported();
            const apiConfig = resolveApiConfig(draft);
            const keyCount = (supported && apiConfig.isEndpointValid)
                ? getEndpointApiKeyCount(apiConfig.endpointUrl, providerTransport)
                : 0;
            const hasKey = keyCount > 0;
            const status = formatKeyStatus(apiConfig, keyCount);

            $editor.find('#decision_editor_endpoint_warning').prop('hidden', apiConfig.isEndpointEmpty || apiConfig.isEndpointValid);
            syncEditorKeyButton(apiConfig);

            $editor.find('#decision_editor_key_status')
                .text(status.text)
                .toggleClass('is-configured', hasKey);

            $editor.find('#decision_editor_test_connection').prop('disabled', !supported || !apiConfig.isEndpointValid || !hasKey);
        };

        $editor.find('#decision_editor_name').val(draft.name);
        $editor.find('#decision_editor_api_format').val(draft.apiFormat);
        $editor.find('#decision_editor_api_endpoint').val(draft.apiEndpoint);
        $editor.find('#decision_editor_auth_mode').val(draft.authMode);
        $editor.find('#decision_editor_model').val(draft.model);
        $editor.find('#decision_editor_max_context_length').val(formatOptionalValue(draft.maxContextLength));
        $editor.find('#decision_editor_question_context_reserve').val(formatOptionalValue(draft.questionContextReserve));
        $editor.find('#decision_editor_max_questions_per_request').val(formatOptionalValue(draft.maxQuestionsPerRequest));
        updatePlaceholders(draft.apiFormat);

        const bindDraftInput = (selector, field, { format = value => value, onUpdate = null } = {}) => {
            $editor.find(selector).on('input', function () {
                applyApiUiSetting(draft, field, $(this).val());
                onUpdate?.();
            }).on('change', function () {
                const value = applyApiUiSetting(draft, field, $(this).val());
                $(this).val(format(value));
                onUpdate?.();
            });
        };

        bindDraftInput('#decision_editor_name', 'name');

        $editor.find('#decision_editor_api_format').on('change', function () {
            const apiFormat = applyApiUiSetting(draft, 'apiFormat', $(this).val());
            $editor.find('#decision_editor_auth_mode').val(draft.authMode);
            updatePlaceholders(apiFormat);
            refreshEditorStatus();
        });

        bindDraftInput('#decision_editor_api_endpoint', 'apiEndpoint', { onUpdate: refreshEditorStatus });
        bindDraftInput('#decision_editor_model', 'model');

        $editor.find('#decision_editor_auth_mode').on('change', function () {
            applyApiUiSetting(draft, 'authMode', $(this).val());
        });

        bindDraftInput('#decision_editor_max_context_length', 'maxContextLength', { format: formatOptionalValue });
        bindDraftInput('#decision_editor_question_context_reserve', 'questionContextReserve', { format: formatOptionalValue });
        bindDraftInput('#decision_editor_max_questions_per_request', 'maxQuestionsPerRequest', { format: formatOptionalValue });

        $editor.find('#decision_editor_test_connection').on('click', async function () {
            const $btn = $(this);
            const source = tr('Test Connection');
            const apiConfig = resolveApiConfig(draft);
            if (!apiConfig.isEndpointValid) {
                const msg = tr('Invalid API endpoint URL.');
                if (typeof onOutcome === 'function') {
                    onOutcome(source, { level: 'error', error: new Error(msg) }, { forceNotify: true });
                } else {
                    toastr.error(msg);
                }
                return;
            }
            if (!hasEndpointApiKey(apiConfig.endpointUrl, providerTransport)) {
                const msg = tr('Save an API key for this endpoint first.');
                if (typeof onOutcome === 'function') {
                    onOutcome(source, { level: 'error', error: new Error(msg) }, { forceNotify: true });
                } else {
                    toastr.error(msg);
                }
                return;
            }

            const originalText = tr('Test Connection');
            $btn.prop('disabled', true).text(tr('Testing...'));

            try {
                const { noul, confidence, errors = [] } = await testDecisionsConnection(apiConfig, {
                    debug: Boolean(getSettings().debug),
                    transport: providerTransport,
                });
                const summary = tr('noul: {noul}, confidence: {confidence}', {
                    noul: noul !== null ? noul.toFixed(4) : 'N/A',
                    confidence: confidence !== null ? confidence.toFixed(4) : 'N/A',
                });
                if (typeof onOutcome === 'function') {
                    onOutcome(
                        source,
                        errors.length > 0
                            ? { level: 'warning', summary, errors }
                            : { level: 'success', summary },
                        { forceNotify: true },
                    );
                } else if (errors.length > 0) {
                    toastr.warning(formatDecisionToast(source, { level: 'warning', summary, errors }).message);
                } else {
                    toastr.success(formatDecisionToast(source, { level: 'success', summary }).message);
                }
            } catch (error) {
                if (typeof onError === 'function') {
                    onError(source, error, null, { forceNotify: true });
                } else {
                    console.error(`[Decision] ${source} failed:`, error);
                    toastr.error(formatDecisionError(source, error));
                }
            } finally {
                $btn.text(originalText);
                refreshEditorStatus();
            }
        });

        refreshEditorStatus();
        activeEditorRefresh = refreshEditorStatus;

        const { callGenericPopup, POPUP_TYPE, saveSettingsDebounced } = SillyTavern.getContext();
        let saved = false;
        try {
            saved = Boolean(await callGenericPopup($editor, POPUP_TYPE.CONFIRM, '', {
                okButton: tr('Save'),
                cancelButton: tr('Cancel'),
                allowVerticalScrolling: true,
            }));
        } finally {
            activeEditorRefresh = null;
        }

        if (!saved) {
            return;
        }

        const liveApis = ensureApisArray(getSettings());
        const normalized = normalizeApiEntry(draft, draft.id);
        if (isNew) {
            liveApis.push(normalized);
        } else {
            const index = liveApis.findIndex(item => item.id === normalized.id);
            if (index !== -1) {
                liveApis[index] = normalized;
            } else {
                liveApis.push(normalized);
            }
        }
        saveSettingsDebounced();
        renderApiList();
    }

    /**
     * Refreshes version warning, API list status, active editor status, and recursion conflict banner.
     * @param {object|null} [settingsOverride=null] Optional settings override (e.g. DEFAULT_SETTINGS during cleanup)
     */
    function refreshStatus(settingsOverride = null) {
        const supported = providerTransport.isSupported();
        const settings = settingsOverride ?? getSettings();
        const wiSettings = getWorldInfoSettings();

        $('#decision_version_warning').prop('hidden', supported);

        renderApiList(settingsOverride);
        activeEditorRefresh?.();

        const globalSteps = Number(wiSettings.world_info_max_recursion_steps) || 0;
        const requestedRounds = settings.maxRecursionDepth;
        const hasRecursionConflict = globalSteps > 0
            && requestedRounds !== null
            && requestedRounds !== undefined
            && (requestedRounds === 0 || requestedRounds > Math.max(0, globalSteps - 2));

        const $recursionWarning = $('#decision_wi_recursion_warning');
        if (hasRecursionConflict) {
            $recursionWarning
                .text(tr('Global Max Recursion Steps ({steps}) is lower than this limit and will stop recursion early.', { steps: globalSteps }))
                .prop('hidden', false);
        } else {
            $recursionWarning.text('').prop('hidden', true);
        }
    }

    /**
     * Syncs top-level control values from settings into the DOM.
     * @param {object|null} [settingsOverride=null] Optional settings object (e.g. DEFAULT_SETTINGS during cleanup)
     */
    function populate(settingsOverride = null) {
        const settings = settingsOverride ?? getSettings();

        $('#decision_wi_enabled').prop('checked', Boolean(settings.worldInfoEnabled));
        $('#decision_activation_threshold_range').val(String(settings.activationThreshold));
        $('#decision_activation_threshold').val(String(settings.activationThreshold));
        $('#decision_confidence_threshold').val(formatOptionalValue(settings.confidenceThreshold));
        $('#decision_scan_depth').val(formatOptionalValue(settings.scanDepth));
        $('#decision_wi_max_recursion_depth').val(formatOptionalValue(settings.maxRecursionDepth));
        $('#decision_show_error_toasts').prop('checked', Boolean(settings.showErrorToasts));
        $('#decision_debug').prop('checked', Boolean(settings.debug));
    }

    /**
     * Binds UI event listeners for extension settings and API list management.
     */
    function bind() {
        const { saveSettingsDebounced } = SillyTavern.getContext();

        const bindInputChange = (selector, field, { format = value => value, onUpdate = null, options = undefined } = {}) => {
            $(selector).on('input', function () {
                applyUiSetting(getSettings(), field, $(this).val(), options);
                saveSettingsDebounced();
                onUpdate?.();
            }).on('change', function () {
                const value = applyUiSetting(getSettings(), field, $(this).val(), options);
                $(this).val(format(value));
                saveSettingsDebounced();
                onUpdate?.();
            });
        };

        $('#decision_add_api').on('click', async () => {
            await openApiEditor(createApiEntry(), { isNew: true });
        });

        $('#decision_wi_enabled').on('change', function () {
            applyUiSetting(getSettings(), 'worldInfoEnabled', $(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#decision_activation_threshold_range').on('input', function () {
            const value = applyUiSetting(getSettings(), 'activationThreshold', $(this).val());
            $('#decision_activation_threshold').val(String(value));
            saveSettingsDebounced();
        });

        bindInputChange('#decision_activation_threshold', 'activationThreshold', {
            format: String,
            onUpdate: () => $('#decision_activation_threshold_range').val(String(getSettings().activationThreshold)),
        });

        bindInputChange('#decision_confidence_threshold', 'confidenceThreshold', { format: formatOptionalValue });
        bindInputChange('#decision_scan_depth', 'scanDepth', {
            format: formatOptionalValue,
            options: { maxScanDepth: MAX_SCAN_DEPTH },
        });
        bindInputChange('#decision_wi_max_recursion_depth', 'maxRecursionDepth', {
            format: formatOptionalValue,
            onUpdate: refreshStatus,
        });

        $('#decision_show_error_toasts').on('change', function () {
            applyUiSetting(getSettings(), 'showErrorToasts', $(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#decision_debug').on('change', function () {
            applyUiSetting(getSettings(), 'debug', $(this).prop('checked'));
            saveSettingsDebounced();
        });
    }

    async function mount() {
        if (!isMounted()) {
            const { renderExtensionTemplateAsync } = SillyTavern.getContext();
            const settingsHtml = await renderExtensionTemplateAsync(extensionFolder, 'settings');
            $('#extensions_settings2').append(settingsHtml);
        }
        applyTranslations(document.getElementById('decision_settings'));

        populate();
        if (!isBound) {
            isBound = true;
            bind();
        }
        refreshStatus();
    }

    function sync(settingsOverride = null) {
        if (!isMounted()) {
            return;
        }
        populate(settingsOverride);
        refreshStatus(settingsOverride);
    }

    function refresh() {
        if (!isMounted()) {
            return;
        }
        refreshStatus();
    }

    return { mount, sync, refresh };
}
