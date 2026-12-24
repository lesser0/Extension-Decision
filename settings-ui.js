/**
 * Settings UI controller for the Decision extension.
 * Manages DOM rendering, event binding, provider key-button syncing, and warning banners.
 */

import { getWorldInfoSettings, MAX_SCAN_DEPTH } from '../../../world-info.js';
import {
    API_FORMATS,
    FORMAT_DEFAULTS,
    resolveApiConfig,
    getEndpointApiKeyCount,
    hasEndpointApiKey,
    testDecisionsConnection,
    formatDecisionError,
} from './decision-api.js';
import { applyUiSetting } from './settings.js';
import { tr, applyTranslations } from './i18n.js';

function formatOptionalValue(value) {
    return (value === null || value === undefined) ? '' : String(value);
}

/**
 * Creates the Settings UI adapter bound to the extension folder and live settings reader.
 * @param {object} options Adapter options
 * @param {string} options.extensionFolder Extension folder path passed to `renderExtensionTemplateAsync`
 * @param {() => object} options.getSettings Returns the mutable persistent settings object
 * @param {object} options.providerTransport Unified Provider Transport adapter
 * @param {((source: string, error: any, meta?: Record<string, any>|null, options?: { forceNotify?: boolean }) => void)|null} [options.onError=null] Optional deduplicated error reporter
 * @returns {{ mount: () => Promise<void>, sync: (settingsOverride?: object|null) => void, refresh: () => void }}
 */
export function createSettingsUi({ extensionFolder, getSettings, providerTransport, onError = null }) {
    /**
     * Tracks the host currently bound to the mounted `providerRequests` key button.
     * @type {string|null}
     */
    let mountedKeyButtonHost = null;
    let isBound = false;

    function isMounted() {
        return Boolean(document.getElementById('decision_settings'));
    }

    /**
     * Updates placeholder hints for endpoint, model, and limit inputs to match the selected API format.
     * @param {string} apiFormat One of API_FORMATS
     */
    function updateApiFormatPlaceholders(apiFormat) {
        const defaults = FORMAT_DEFAULTS[apiFormat] ?? FORMAT_DEFAULTS[API_FORMATS.GEMINI];
        $('#decision_api_endpoint').attr('placeholder', defaults.placeholderEndpoint);
        $('#decision_model').attr('placeholder', defaults.model);
        $('#decision_max_context_length').attr('placeholder', tr('Default: {value}', { value: defaults.maxContextLength }));
        $('#decision_question_context_reserve').attr('placeholder', tr('Default: {value}', { value: defaults.questionContextReserve }));
        $('#decision_max_questions_per_request').attr('placeholder', tr('Default: {value}', { value: defaults.maxQuestionsPerRequest }));
    }

    /**
     * Ensures the mounted provider key button targets the host of the active endpoint URL.
     * @param {ReturnType<typeof resolveApiConfig>} apiConfig Resolved API configuration
     */
    function syncKeyButton(apiConfig) {
        const supported = providerTransport.isSupported();
        const $keyContainer = $('#decision_key_button_container');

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
    }

    /**
     * Refreshes API key status text, key button binding, and conflict warning banners in the settings UI.
     * @param {object|null} [settingsOverride=null] Optional settings override (e.g. DEFAULT_SETTINGS during cleanup)
     */
    function refreshStatus(settingsOverride = null) {
        const supported = providerTransport.isSupported();
        const settings = settingsOverride ?? getSettings();
        const apiConfig = resolveApiConfig(settings);
        const keyCount = apiConfig.isEndpointValid ? getEndpointApiKeyCount(apiConfig.endpointUrl, providerTransport) : 0;
        const hasKey = keyCount > 0;
        const wiSettings = getWorldInfoSettings();

        $('#decision_version_warning').prop('hidden', supported);
        $('#decision_endpoint_warning').prop('hidden', apiConfig.isEndpointEmpty || apiConfig.isEndpointValid);

        syncKeyButton(apiConfig);

        const keyStatusText = keyCount > 1
            ? tr('{count} keys configured', { count: keyCount })
            : (keyCount === 1 ? tr('Configured') : tr('Not configured'));
        const $keyStatus = $('#decision_key_status');
        $keyStatus
            .text(keyStatusText)
            .toggleClass('is-configured', hasKey);

        $('#decision_test_connection').prop('disabled', !supported || !apiConfig.isEndpointValid || !hasKey);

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
     * Syncs control values from settings into the DOM.
     * @param {object|null} [settingsOverride=null] Optional settings object (e.g. DEFAULT_SETTINGS during cleanup)
     */
    function populate(settingsOverride = null) {
        const settings = settingsOverride ?? getSettings();
        const apiConfig = resolveApiConfig(settings);

        $('#decision_wi_enabled').prop('checked', Boolean(settings.worldInfoEnabled));
        $('#decision_api_format').val(apiConfig.apiFormat);
        $('#decision_api_endpoint').val(String(settings.apiEndpoint ?? ''));
        $('#decision_model').val(String(settings.model ?? ''));
        $('#decision_auth_mode').val(apiConfig.authMode);
        $('#decision_max_context_length').val(formatOptionalValue(settings.maxContextLength));
        $('#decision_question_context_reserve').val(formatOptionalValue(settings.questionContextReserve));
        $('#decision_max_questions_per_request').val(formatOptionalValue(settings.maxQuestionsPerRequest));
        updateApiFormatPlaceholders(apiConfig.apiFormat);

        $('#decision_activation_threshold_range').val(String(settings.activationThreshold));
        $('#decision_activation_threshold').val(String(settings.activationThreshold));
        $('#decision_confidence_threshold').val(formatOptionalValue(settings.confidenceThreshold));
        $('#decision_scan_depth').val(formatOptionalValue(settings.scanDepth));
        $('#decision_wi_max_recursion_depth').val(formatOptionalValue(settings.maxRecursionDepth));
        $('#decision_show_error_toasts').prop('checked', Boolean(settings.showErrorToasts));
        $('#decision_debug').prop('checked', Boolean(settings.debug));
    }

    /**
     * Binds UI event listeners for extension settings and connection testing.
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

        $('#decision_wi_enabled').on('change', function () {
            applyUiSetting(getSettings(), 'worldInfoEnabled', $(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#decision_api_format').on('change', function () {
            const settings = getSettings();
            const apiFormat = applyUiSetting(settings, 'apiFormat', $(this).val());
            $('#decision_auth_mode').val(settings.authMode);
            updateApiFormatPlaceholders(apiFormat);
            saveSettingsDebounced();
            refreshStatus();
        });

        bindInputChange('#decision_api_endpoint', 'apiEndpoint', { onUpdate: refreshStatus });
        bindInputChange('#decision_model', 'model');

        $('#decision_auth_mode').on('change', function () {
            applyUiSetting(getSettings(), 'authMode', $(this).val());
            saveSettingsDebounced();
        });

        bindInputChange('#decision_max_context_length', 'maxContextLength', { format: formatOptionalValue });
        bindInputChange('#decision_question_context_reserve', 'questionContextReserve', { format: formatOptionalValue });
        bindInputChange('#decision_max_questions_per_request', 'maxQuestionsPerRequest', { format: formatOptionalValue });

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

        $('#decision_test_connection').on('click', async function () {
            const $btn = $(this);
            const settings = getSettings();
            const apiConfig = resolveApiConfig(settings);
            if (!apiConfig.isEndpointValid) {
                toastr.warning(tr('Invalid API endpoint URL.'));
                return;
            }
            if (!hasEndpointApiKey(apiConfig.endpointUrl, providerTransport)) {
                toastr.warning(tr('Save an API key for this endpoint first.'));
                return;
            }

            const originalText = tr('Test Connection');
            $btn.prop('disabled', true).text(tr('Testing...'));

            try {
                const { noul, confidence } = await testDecisionsConnection(apiConfig, {
                    debug: Boolean(settings.debug),
                    transport: providerTransport,
                });
                toastr.success(tr('Connection succeeded (noul: {noul}, confidence: {confidence}).', {
                    noul: noul !== null ? noul.toFixed(4) : 'N/A',
                    confidence: confidence !== null ? confidence.toFixed(4) : 'N/A',
                }));
            } catch (error) {
                const source = tr('Test Connection');
                if (typeof onError === 'function') {
                    onError(source, error, null, { forceNotify: true });
                } else {
                    console.error(`[Decision] ${source} failed:`, error);
                    toastr.error(formatDecisionError(source, error));
                }
            } finally {
                $btn.text(originalText);
                refreshStatus();
            }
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
