import { describe, expect, it } from 'vitest';
import { isFramedDocument, isReloadedTab } from './appModeGate.js';

describe('isFramedDocument', () => {
    it('rejects a top-level document, which is its own parent', () => {
        // The exploit shape: any page can be handed `puter.app_instance_id`
        // via a crafted link, and app mode is what makes the URL's
        // `puter.api_origin` authoritative.
        const scope = {};
        scope.parent = scope;
        expect(isFramedDocument(scope)).toBe(false);
    });

    it('accepts a framed document', () => {
        expect(isFramedDocument({ parent: {} })).toBe(true);
    });

    it('rejects a scope with no parent at all (worker, node)', () => {
        expect(isFramedDocument({})).toBe(false);
        expect(isFramedDocument(undefined)).toBe(false);
    });

    it('treats an unreadable parent as framed', () => {
        const scope = {
            get parent() {
                throw new Error('cross-origin');
            },
        };
        expect(isFramedDocument(scope)).toBe(true);
    });
});

describe('isReloadedTab', () => {
    const tab = (type, framed = false) => {
        const scope = {
            performance: { getEntriesByType: () => (type ? [{ type }] : []) },
        };
        scope.parent = framed ? {} : scope;
        return scope;
    };

    it('accepts only a top-level reload', () => {
        expect(isReloadedTab(tab('reload'))).toBe(true);
        expect(isReloadedTab(tab('navigate'))).toBe(false);
        expect(isReloadedTab(tab('back_forward'))).toBe(false);
        expect(isReloadedTab(tab('reload', true))).toBe(false);
    });

    it('rejects a scope that does not say how it was loaded', () => {
        expect(isReloadedTab(tab(null))).toBe(false);
        expect(isReloadedTab({})).toBe(false);
    });
});
