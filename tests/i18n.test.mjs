import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { initI18n, tr, applyTranslations } from '../i18n.js';

function createFakeElement(spec = null) {
    const attrs = new Map();
    if (spec !== null) {
        attrs.set('data-decision-i18n', spec);
    }
    return {
        textContent: '',
        attrs,
        hasAttribute: name => attrs.has(name),
        getAttribute: name => attrs.get(name) ?? null,
        setAttribute: (name, value) => { attrs.set(name, value); },
        querySelectorAll: () => [],
    };
}

describe('i18n English defaults and translation application', () => {
    it('passes English strings through and interpolates {param} tokens', () => {
        assert.equal(tr('Decision'), 'Decision');
        assert.equal(tr('Threshold {min}–{max} ({missing})', { min: 0, max: 1 }), 'Threshold 0–1 ({missing})');
    });

    it('applies text, [attr]key, and semicolon-delimited specs without failing on null root', () => {
        applyTranslations(null);

        const textEl = createFakeElement('Decision');
        const attrEl = createFakeElement('[placeholder]Leave empty to disable');
        const multiEl = createFakeElement('[title]Tip;[placeholder]Hint;Label');
        const root = {
            querySelectorAll: selector => (selector === '[data-decision-i18n]' ? [textEl, attrEl, multiEl] : []),
        };

        applyTranslations(root);
        assert.equal(textEl.textContent, 'Decision');
        assert.equal(attrEl.getAttribute('placeholder'), 'Leave empty to disable');
        assert.equal(multiEl.getAttribute('title'), 'Tip');
        assert.equal(multiEl.getAttribute('placeholder'), 'Hint');
        assert.equal(multiEl.textContent, 'Label');
    });

    it('loads Chinese dictionary via initI18n, aligns locale data, and falls back for missing keys', async () => {
        const prevST = globalThis.SillyTavern;
        const prevFetch = globalThis.fetch;
        const localeRegistrations = [];
        const dict = {
            'Decision': '决策',
            'Global Max Recursion Steps ({steps}) is lower than this limit and will stop recursion early.': '全局最大递归步数（{steps}）低于此限制，递归将提前终止。',
            'Leave empty to disable': '留空则禁用',
        };

        globalThis.SillyTavern = {
            getContext: () => ({
                getCurrentLocale: () => 'zh-CN',
                addLocaleData: (locale, data) => { localeRegistrations.push({ locale, data }); },
            }),
        };
        globalThis.fetch = async () => ({
            ok: true,
            json: async () => dict,
        });

        try {
            await initI18n();
        } finally {
            globalThis.SillyTavern = prevST;
            globalThis.fetch = prevFetch;
        }

        assert.deepEqual(localeRegistrations, [{ locale: 'zh-cn', data: dict }]);
        assert.equal(tr('Decision'), '决策');
        assert.equal(
            tr('Global Max Recursion Steps ({steps}) is lower than this limit and will stop recursion early.', { steps: 3 }),
            '全局最大递归步数（3）低于此限制，递归将提前终止。',
        );
        assert.equal(tr('Untranslated Key'), 'Untranslated Key');

        const el = createFakeElement('[placeholder]Leave empty to disable');
        const label = createFakeElement('Decision');
        applyTranslations({
            querySelectorAll: () => [el, label],
        });
        assert.equal(el.getAttribute('placeholder'), '留空则禁用');
        assert.equal(label.textContent, '决策');
    });
});
