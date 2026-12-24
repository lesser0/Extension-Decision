/**
 * Lightweight EN/ZH localization helper for Decision.
 * Automatically picks Chinese for any zh* SillyTavern/browser locale, otherwise English.
 */

let initialized = false;
let useChinese = false;
/** @type {Record<string, string>} */
let zhDictionary = {};

/**
 * Resolves the active locale tag from SillyTavern first, then the browser.
 * @returns {string} Lowercase BCP 47 locale tag
 */
function detectLocale() {
    const context = globalThis.SillyTavern?.getContext?.();
    const stLocale = typeof context?.getCurrentLocale === 'function' ? context.getCurrentLocale() : '';
    const browserLocale = globalThis.navigator?.language || globalThis.navigator?.languages?.[0] || 'en';
    return String(stLocale || browserLocale || 'en').toLowerCase();
}

/**
 * Replaces `{name}` placeholders in a localized template string.
 * @param {string} template Message template
 * @param {Record<string, string|number>} params Interpolation values
 * @returns {string} Formatted message
 */
function formatParams(template, params) {
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => (
        Object.hasOwn(params, key) ? String(params[key]) : match
    ));
}

/**
 * Loads the Chinese dictionary once when the active locale is zh*.
 * @returns {Promise<void>}
 */
export async function initI18n() {
    if (initialized) {
        return;
    }
    initialized = true;

    const locale = detectLocale();
    useChinese = locale.startsWith('zh');

    if (!useChinese) {
        return;
    }

    try {
        const dictUrl = new URL('./i18n/zh-cn.json', import.meta.url);
        const response = await fetch(dictUrl, { cache: 'no-cache' });
        if (response.ok) {
            const parsed = await response.json();
            if (parsed && typeof parsed === 'object') {
                zhDictionary = parsed;
                // Keep SillyTavern's built-in data-i18n observer aligned when locale ID matches.
                const context = globalThis.SillyTavern?.getContext?.();
                if (typeof context?.addLocaleData === 'function') {
                    context.addLocaleData(locale, zhDictionary);
                }
            }
        }
    } catch (error) {
        console.warn('[Decision] Failed to load Chinese i18n dictionary, falling back to English.', error);
        useChinese = false;
    }
}

/**
 * Translates an English UI string into the active language and interpolates `{param}` tokens.
 * @param {string} enText English source key
 * @param {Record<string, string|number>} [params={}] Placeholder values
 * @returns {string} Localized text
 */
export function tr(enText, params = {}) {
    const base = useChinese && Object.hasOwn(zhDictionary, enText)
        ? zhDictionary[enText]
        : enText;
    return formatParams(base, params);
}

/**
 * Applies translations to all `[data-decision-i18n]` elements within a container.
 * Uses a private attribute so SillyTavern's global `[data-i18n]` observer cannot overwrite extension wording.
 * Handles both element text and `[attr]key` attribute entries delimited by `;`.
 * @param {Element|DocumentFragment|null} rootElement Container element
 */
export function applyTranslations(rootElement) {
    if (!rootElement) {
        return;
    }

    const targets = [];
    if (typeof Element !== 'undefined' && rootElement instanceof Element && rootElement.hasAttribute('data-decision-i18n')) {
        targets.push(rootElement);
    }
    rootElement.querySelectorAll('[data-decision-i18n]').forEach((el) => targets.push(el));

    for (const element of targets) {
        const rawSpec = element.getAttribute('data-decision-i18n');
        if (!rawSpec) {
            continue;
        }
        const entries = rawSpec.split(';');
        for (const entry of entries) {
            const attrMatch = entry.match(/^\[(\S+)\](.+)$/);
            if (attrMatch) {
                const [, attrName, key] = attrMatch;
                element.setAttribute(attrName, tr(key));
            } else if (entry) {
                element.textContent = tr(entry);
            }
        }
    }
}
