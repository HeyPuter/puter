// @vitest-environment jsdom
/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

globalThis.i18n = (key, vars) => (vars && ! Array.isArray(vars) ? `${key}(${Object.values(vars).join('|')})` : key);
const { createDetailsTab } = await import('./detailsTab.js');
const { changeInTurn } = await import('./libraryClient.js');

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('details of a file or folder', () => {
    let panel, details, setMetadata, onChanged, onLateError, tab, namesInUse;
    const row = name => panel.querySelector(`[data-field="${name}"]`);
    const control = name => row(name).querySelector('input, select, textarea');
    const commit = (name, value) => {
        control(name).value = value;
        control(name).dispatchEvent(new Event('change'));
    };
    const tags = () => [...row('tags').querySelectorAll('.library-tag-text')].map(node => node.textContent);
    const addTag = (text) => {
        control('tags').value = text;
        control('tags').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    };
    /** For a reason nobody knows, so it's sent once more. */
    const failNext = message => setMetadata.mockRejectedValueOnce({ message }).mockRejectedValueOnce({ message });
    const listed = () => [...panel.querySelectorAll('[data-field]')].map(node => node.dataset.field);
    const button = text => [...panel.querySelectorAll('button')].find(node => node.textContent === text);
    const open = async (canWrite = true, type = 'text/plain', isDir = false) => {
        tab = createDetailsTab({ panel, file: { uid: 'u1', path: '/alice/a.jpg', type, isDir }, canWrite: Promise.resolve(canWrite), onChanged, onLateError });
        await tab.show();
    };

    beforeEach(() => {
        details = {
            values: { title: '<b>Pier</b>', tags: ['boats'], width: 6000, plates: 4, assetId: 'A-1' },
            embedded: ['title', 'width'],
        };
        // Changes what is stored, as the server does, and answers with all of it.
        setMetadata = vi.fn(async ({ uid, changes }) => {
            const values = { ...details.values };
            for ( const [name, change] of Object.entries(changes) ) {
                if ( change === null ) delete values[name];
                else if ( Array.isArray(change) || typeof change !== 'object' ) values[name] = change;
                else if ( ! Array.isArray(values[name] ?? []) ) throw { code: 'invalid_metadata', message: `\`${name}\` is not a list` };
                else values[name] = [...new Set([...(values[name] ?? []).filter(tag => ! change.remove?.includes(tag)), ...(change.add ?? [])])];
            }
            details.values = values;
            return { path: '/alice/a.jpg', uid, values: { ...values } };
        });
        onChanged = vi.fn();
        onLateError = vi.fn();
        namesInUse = [{ name: 'crew', type: 'list' }, { name: 'department', type: 'text' }, { name: 'received', type: 'date' }];
        vi.stubGlobal('puter', { fs: {
            getMetadata: vi.fn(async () => structuredClone(details)),
            setMetadata,
            searchCounts: vi.fn(async ({ fieldPrefix, fields, valuePrefix }) => (fields
                ? { fields: [{ name: fields[0], type: 'text', values: [{ value: `${valuePrefix} ${fields[0]}`, count: 1 }] }] }
                : { fields: namesInUse.filter(({ name }) => name.replace('_', '').toLowerCase().startsWith(fieldPrefix)).slice(0, 50) })),
            scanMetadata: vi.fn(async () => {}),
        } });
        panel = document.createElement('div');
        document.body.append(panel);
    });
    afterEach(() => {
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
    });

    it('lists the standard fields, then the file’s own by name, saying which came from the file', async () => {
        await open();
        expect(listed()).toEqual(['title', 'description', 'tags', 'width', 'assetId', 'plates']);
        expect(row('assetId').querySelector('label').textContent).toBe('Asset ID');
        expect(control('title').value).toBe('<b>Pier</b>');
        expect(row('title').querySelector('.library-from-file').hidden).toBe(false);
        expect(row('plates').querySelector('.library-from-file').hidden).toBe(true);
        // Measured, not entered.
        expect(control('width')).toBeNull();
        for ( const input of panel.querySelectorAll('[data-field] input, [data-field] textarea') ) {
            expect(panel.querySelector(`label[for="${input.id}"]`)).not.toBeNull();
        }
    });

    it('has every standard field to fill in on a picture', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
        await open(true, 'image/jpeg');
        expect(listed()).toEqual(['title', 'description', 'tags', 'creator', 'credit', 'copyright', 'dateTaken', 'camera', 'city', 'region', 'country', 'width', 'assetId', 'plates']);
        expect(control('dateTaken').type).toBe('date');
    });

    it('saves a value as it is left, once, and no longer calls it the file’s', async () => {
        await open();
        commit('title', 'Pier at dusk');
        control('title').dispatchEvent(new Event('change'));
        await settle();
        // By uid: another file may be at the path by now.
        expect(puter.fs.getMetadata.mock.calls).toEqual([[{ uid: 'u1' }]]);
        expect(setMetadata.mock.calls).toEqual([[{ uid: 'u1', changes: { title: 'Pier at dusk' } }]]);
        expect(row('title').querySelector('.library-from-file').hidden).toBe(true);
        const savedRows = () => [...panel.querySelectorAll('.library-saved:not(:empty)')].map(node => node.closest('.library-detail-row').dataset.field);
        expect(savedRows()).toEqual(['title']);
        expect(onChanged).toHaveBeenCalledTimes(1);
        commit('plates', '12');
        // Its own fields take whatever is typed.
        commit('plates', '12 or so');
        commit('assetId', '');
        await settle();
        expect(savedRows()).toEqual(['assetId']);
        expect(setMetadata.mock.calls.slice(1).map(([{ changes }]) => changes)).toEqual([{ plates: 12 }, { plates: '12 or so' }, { assetId: null }]);
    });

    it('sends tag edits as what was added or removed', async () => {
        await open();
        const box = control('tags');
        box.value = 'pier, boats, sea';
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        row('tags').querySelector('.library-tag-remove').click();
        await settle();
        expect(setMetadata.mock.calls.map(([{ changes }]) => changes)).toEqual([{ tags: { add: ['pier', 'sea'] } }, { tags: { remove: ['boats'] } }]);
    });

    it('shows why a value was refused, keeps it to be fixed, and lets it be sent again', async () => {
        await open();
        failNext('<i>no</i>');
        commit('plates', '-1');
        await settle();
        expect(row('plates').querySelector('.library-field-error').textContent).toBe('<i>no</i>');
        expect(control('plates').getAttribute('aria-invalid')).toBe('true');
        const describedBy = control('plates').getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id));
        expect(describedBy.map(node => node.className)).toEqual(['library-from-file', 'library-field-error']);
        expect(describedBy[1].textContent).toBe('<i>no</i>');
        expect(control('plates').value).toBe('-1');
        commit('plates', '-1');
        await settle();
        expect(setMetadata).toHaveBeenCalledTimes(3);
        expect(row('plates').querySelector('.library-field-error').textContent).toBe('');
    });

    it('brings the outcome in sight of someone still in the field', async () => {
        await open();
        const shown = [];
        Element.prototype.scrollIntoView = function () {
            shown.push(this.textContent);
        };
        try {
            commit('title', 'Pier at dusk');
            await settle();
            expect(shown).toEqual([]);
            control('plates').focus();
            commit('plates', '12');
            await settle();
            failNext('no');
            commit('plates', '-1');
            await settle();
            expect(shown).toEqual(['library_saved', 'no']);
        } finally {
            delete Element.prototype.scrollIntoView;
        }
    });

    it('offers the values a field has elsewhere, once it is in use and as it is typed in', async () => {
        await open();
        expect(puter.fs.searchCounts).not.toHaveBeenCalled();
        control('assetId').focus();
        await settle();
        const offered = () => [...document.getElementById(control('assetId').getAttribute('list')).children].map(option => option.value);
        expect(offered()).toEqual(['a-1 assetId']);
        vi.useFakeTimers();
        try {
            for ( const typed of ['B', 'B-', 'B-2'] ) {
                control('assetId').value = typed;
                control('assetId').dispatchEvent(new InputEvent('input', { inputType: 'insertText' }));
                await vi.advanceTimersByTimeAsync(100);
            }
            await vi.advanceTimersByTimeAsync(100);
        } finally {
            vi.useRealTimers();
        }
        expect(offered()).toEqual(['b-2 assetId']);
        expect(puter.fs.searchCounts.mock.calls).toEqual(['a-1', 'b-2'].map(valuePrefix => [{ fields: ['assetId'], valuePrefix }]));
    });

    it('says why in the reader’s language when the reason is a known one', async () => {
        await open();
        setMetadata.mockRejectedValueOnce({ code: 'invalid_metadata', message: '`plates` must be a number' });
        commit('plates', '-1');
        await settle();
        expect(row('plates').querySelector('.library-field-error').textContent).toBe('library_error_value');
    });

    it('takes a refused tag back off', async () => {
        await open();
        failNext('no');
        control('tags').value = 'x';
        control('tags').dispatchEvent(new Event('blur'));
        await settle();
        expect([...row('tags').querySelectorAll('.library-tag-text')].map(node => node.textContent)).toEqual(['boats']);
    });

    describe('with several changes on their way', () => {
        const refuseFirst = () => setMetadata.mockImplementationOnce(async () => {
            await settle();
            throw { code: 'forbidden' };
        });
        const settleAll = async () => {
            for ( let i = 0; i < 4; i++ ) await settle();
        };

        it('goes by what was stored last, so the first value can be entered again', async () => {
            await open();
            refuseFirst();
            commit('title', 'A');
            commit('title', 'B');
            await settleAll();
            expect(control('title').value).toBe('B');
            expect(row('title').querySelector('.library-field-error').textContent).toBe('');
            commit('title', '<b>Pier</b>');
            await settle();
            expect(details.values.title).toBe('<b>Pier</b>');
        });

        it('shows the tags that were stored, and no refused one', async () => {
            await open();
            refuseFirst();
            addTag('pier');
            addTag('sea');
            expect(tags()).toEqual(['boats', 'pier', 'sea']);
            await settleAll();
            expect(details.values.tags).toEqual(['boats', 'sea']);
            expect(tags()).toEqual(['boats', 'sea']);
        });

        it('sends the next one when the outcome of one can’t be shown', async () => {
            await open();
            control('title').focus();
            Element.prototype.scrollIntoView = () => {
                delete Element.prototype.scrollIntoView;
                throw new Error('drawing');
            };
            commit('title', 'A');
            commit('plates', '12');
            await settleAll();
            expect(details.values).toMatchObject({ title: 'A', plates: 12 });
        });
    });

    describe('when somebody else changed a field meanwhile', () => {
        beforeEach(async () => {
            details.values.crew = ['Ana'];
            await open();
        });

        it('shows its value now, in a control that fits it', async () => {
            details.values = { ...details.values, crew: 4, assetId: 'B-2' };
            control('plates').value = '7';
            commit('title', 'Pier at dusk');
            await settle();
            expect([control('crew').value, control('assetId').value]).toEqual(['4', 'B-2']);
            // Typed, but not sent yet.
            expect(control('plates').value).toBe('7');
            commit('crew', '5');
            await settle();
            expect(details.values.crew).toBe(5);
        });

        it('goes on saving after a change that no longer fits', async () => {
            details.values = { ...details.values, crew: 4 };
            const box = control('crew');
            box.focus();
            commit('title', 'Pier at dusk');
            await settle();
            // Not from under someone who is typing in it.
            expect(control('crew')).toBe(box);
            box.value = 'Ben';
            box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
            await settle();
            expect(row('crew').querySelector('.library-field-error').textContent).toBe('library_error_value');
            expect(control('crew').value).toBe('4');
            expect(document.activeElement).toBe(control('crew'));
            commit('title', 'Pier at dawn');
            await settle();
            expect(details.values).toMatchObject({ title: 'Pier at dawn', crew: 4 });
        });
    });

    it('doesn’t say "Saved" under a tag that is too long', async () => {
        await open();
        const said = () => ['saved', 'field-error'].map(name => row('tags').querySelector(`.library-${name}`).textContent);
        addTag('pier');
        await settle();
        expect(said()).toEqual(['library_saved', '']);
        addTag('x'.repeat(129));
        await settle();
        expect(said()).toEqual(['', 'library_tag_long(128)']);
        // Nor when an earlier one is saved meanwhile.
        control('tags').value = '';
        control('tags').dispatchEvent(new Event('input'));
        expect(said()).toEqual(['', '']);
        addTag('sea');
        addTag('x'.repeat(129));
        await settle();
        expect(details.values.tags).toContain('sea');
        expect(said()).toEqual(['', 'library_tag_long(128)']);
        expect(control('tags').getAttribute('aria-invalid')).toBe('true');
        addTag('dusk');
        await settle();
        expect(said()).toEqual(['library_saved', '']);
    });

    describe('after an answer that never came', () => {
        const loseAnswer = () => {
            const store = setMetadata.getMockImplementation();
            setMetadata.mockImplementationOnce(async (change) => {
                await store(change);
                throw new Error('Failed to fetch');
            });
        };
        const loseBothAnswers = () => {
            loseAnswer();
            loseAnswer();
        };
        const errorOf = name => row(name).querySelector('.library-field-error').textContent;

        it('sends the change once more, and shows what is stored then', async () => {
            await open();
            addTag('sea');
            addTag('pier');
            await settle();
            loseAnswer();
            [...row('tags').querySelectorAll('.library-tag-remove')].at(-1).click();
            await settle();
            expect(setMetadata.mock.calls.map(([{ changes }]) => changes.tags)).toEqual([
                { add: ['sea'] }, { add: ['pier'] }, { remove: ['pier'] }, { remove: ['pier'] },
            ]);
            expect([tags(), errorOf('tags')]).toEqual([['boats', 'sea'], '']);
            expect(details.values.tags).toEqual(['boats', 'sea']);
        });

        it('doesn’t send one again that took long, as later ones may have gone ahead', async () => {
            await open();
            const now = vi.spyOn(Date, 'now');
            setMetadata.mockImplementationOnce(async () => {
                now.mockReturnValue(Date.now() + 10_000);
                throw new Error('Failed to fetch');
            });
            commit('title', 'A');
            await settle();
            now.mockRestore();
            expect(setMetadata).toHaveBeenCalledTimes(1);
            expect(errorOf('title')).toBe('Failed to fetch');
        });

        it('doesn’t send one again that waited long for its turn', async () => {
            await open();
            vi.useFakeTimers();
            try {
                setMetadata
                    .mockImplementationOnce(() => new Promise(() => {}))
                    .mockRejectedValueOnce(new Error('Failed to fetch'));
                commit('description', 'At dusk');
                commit('title', 'A');
                await vi.advanceTimersByTimeAsync(10_000);
            } finally {
                vi.useRealTimers();
            }
            expect(setMetadata.mock.calls.map(([{ changes }]) => changes)).toEqual([{ description: 'At dusk' }, { title: 'A' }]);
            expect(errorOf('title')).toBe('Failed to fetch');
        });

        it('doesn’t send a refused change again', async () => {
            await open();
            setMetadata.mockRejectedValueOnce({ code: 'forbidden' });
            commit('title', 'A');
            await settle();
            expect(setMetadata).toHaveBeenCalledTimes(1);
            expect(errorOf('title')).toBe('library_error_access');
        });

        it('stores what was entered last, also after a dialog closed with changes on their way', async () => {
            await open();
            let lose;
            setMetadata.mockImplementationOnce(() => new Promise((_resolve, reject) => {
                lose = () => reject(new Error('Failed to fetch'));
            }));
            commit('description', 'At dusk');
            commit('title', 'A');
            await settle();
            tab.destroy();
            // As several files are changed at once.
            changeInTurn(['u1'], () => setMetadata({ uid: 'u1', changes: { title: 'Many' } }));
            await open();
            commit('title', 'B');
            await settle();
            lose();
            await settle();
            expect(setMetadata.mock.calls.map(([{ changes }]) => changes)).toEqual([
                { description: 'At dusk' }, { description: 'At dusk' }, { title: 'A' }, { title: 'Many' }, { title: 'B' },
            ]);
            expect(details.values).toMatchObject({ title: 'B', description: 'At dusk' });
            expect(control('title').value).toBe('B');
        });

        it('sends the last value again when the answer to an older one comes after it', async () => {
            await open();
            const store = setMetadata.getMockImplementation();
            let arrive;
            setMetadata.mockImplementationOnce(change => new Promise((resolve) => {
                arrive = () => resolve(store(change));
            }));
            vi.useFakeTimers();
            try {
                commit('title', 'A');
                commit('title', 'B');
                await vi.advanceTimersByTimeAsync(10_000);
            } finally {
                vi.useRealTimers();
            }
            expect(details.values.title).toBe('B');
            arrive();
            await settle();
            expect(setMetadata.mock.calls.map(([{ changes }]) => changes.title)).toEqual(['A', 'B', 'B']);
            expect(details.values.title).toBe('B');
            expect(control('title').value).toBe('B');
        });

        describe('while the first change hangs', () => {
            let answer;
            /** Enters what `change` does, and goes on once later changes stop waiting for the first. */
            const enter = async (change) => {
                vi.useFakeTimers();
                try {
                    change();
                    await vi.advanceTimersByTimeAsync(10_000);
                } finally {
                    vi.useRealTimers();
                }
            };
            const sent = name => setMetadata.mock.calls.map(([{ changes }]) => changes[name]);
            beforeEach(async () => {
                const store = setMetadata.getMockImplementation();
                setMetadata.mockImplementationOnce(change => new Promise((resolve, reject) => {
                    answer = { made: () => resolve(store(change)), refused: () => reject({ code: 'forbidden' }) };
                }));
                await open();
            });

            it('keeps what was entered since the dialog was opened again', async () => {
                await enter(() => {
                    commit('title', 'A');
                    commit('title', 'B');
                });
                tab.destroy();
                await open();
                commit('title', 'C');
                await settle();
                answer.made();
                await settle();
                expect(sent('title')).toEqual(['A', 'B', 'C', 'C']);
                expect(details.values.title).toBe('C');
            });

            it('keeps every edit to the tags', async () => {
                await enter(() => {
                    addTag('sea');
                    [...row('tags').querySelectorAll('.library-tag-remove')].at(-1).click();
                    addTag('pier');
                });
                answer.made();
                await settle();
                expect(sent('tags').at(-1)).toEqual({ add: ['pier'], remove: ['sea'] });
                expect(details.values.tags).toEqual(['boats', 'pier']);
            });

            it('reports no failure of a value that was replaced since', async () => {
                await enter(() => {
                    commit('title', 'A');
                    commit('title', 'B');
                });
                tab.destroy();
                answer.refused();
                await settle();
                expect(onLateError).not.toHaveBeenCalled();
                expect(details.values.title).toBe('B');
            });
        });

        it('puts the old value back when that is entered again', async () => {
            await open();
            loseBothAnswers();
            commit('title', 'A');
            await settle();
            expect(errorOf('title')).toBe('Failed to fetch');
            expect(onChanged).toHaveBeenCalledTimes(1);
            commit('title', '<b>Pier</b>');
            await settle();
            expect(details.values.title).toBe('<b>Pier</b>');
            expect(errorOf('title')).toBe('');
        });

        it('leaves another field’s outcome open when a second one gets no answer either', async () => {
            Object.assign(details, { values: { ...details.values, credit: 'Ana' }, embedded: ['credit'] });
            await open();
            for ( const [name, value] of [['title', 'A'], ['description', 'At dusk']] ) {
                loseBothAnswers();
                commit(name, value);
                await settle();
            }
            commit('title', '<b>Pier</b>');
            await settle();
            expect(details.values.title).toBe('<b>Pier</b>');
            expect(errorOf('title')).toBe('');
            // Which said that the other one was stored.
            expect([control('description').value, errorOf('description')]).toEqual(['At dusk', '']);
            loseBothAnswers();
            commit('credit', 'Harbour');
            await settle();
            const isFromFile = () => ! row('credit').querySelector('.library-from-file').hidden;
            expect(isFromFile()).toBe(true);
            commit('title', 'B');
            await settle();
            expect(isFromFile()).toBe(false);
        });

        it('leaves another field’s outcome open when a second one is refused', async () => {
            await open();
            loseBothAnswers();
            commit('title', 'A');
            await settle();
            setMetadata.mockRejectedValueOnce({ code: 'invalid_metadata' });
            commit('plates', '-1');
            await settle();
            expect(errorOf('title')).toBe('Failed to fetch');
            commit('title', '<b>Pier</b>');
            await settle();
            expect(details.values.title).toBe('<b>Pier</b>');
            expect([control('plates').value, errorOf('plates')]).toEqual(['-1', 'library_error_value']);
            // The value there still is.
            commit('plates', '4');
            await settle();
            expect(errorOf('plates')).toBe('');
        });

        it('keeps showing what was saved before, until an answer has it all', async () => {
            await open();
            commit('title', 'A');
            addTag('sea');
            await settle();
            await settle();
            loseBothAnswers();
            commit('description', 'At dusk');
            await settle();
            loseBothAnswers();
            addTag('pier');
            await settle();
            expect(control('title').value).toBe('A');
            expect(tags()).toEqual(['boats', 'sea']);
            expect(errorOf('tags')).toBe('Failed to fetch');
            commit('title', 'B');
            await settle();
            expect(tags()).toEqual(['boats', 'sea', 'pier']);
            expect([errorOf('tags'), errorOf('description')]).toEqual(['', '']);
        });
    });

    it('says that a tag was too long when the dialog closes, wherever the focus is', async () => {
        await open();
        const box = control('tags');
        box.focus();
        box.value = 'x'.repeat(129);
        // On the way to Close.
        control('title').focus();
        expect(row('tags').querySelector('.library-field-error').textContent).toBe('library_tag_long(128)');
        tab.destroy();
        expect(onLateError.mock.calls).toEqual([['library_field_tags: library_tag_long(128)']]);
    });

    it('says that a tag is too long, also when the dialog closes on it', async () => {
        await open();
        const box = control('tags');
        box.focus();
        box.value = 'x'.repeat(129);
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        expect(row('tags').querySelector('.library-field-error').textContent).toBe('library_tag_long(128)');
        expect(onLateError).not.toHaveBeenCalled();
        tab.destroy();
        await settle();
        expect(onLateError.mock.calls).toEqual([['library_field_tags: library_tag_long(128)']]);
        expect(setMetadata).not.toHaveBeenCalled();
    });

    it('only shows values to someone who can’t change them', async () => {
        await open(false);
        expect(panel.querySelector('input, select, textarea, button')).toBeNull();
        expect([...panel.querySelectorAll('[data-field]')].map(node => node.dataset.field)).toEqual(['title', 'tags', 'width', 'assetId', 'plates']);
        expect(row('title').querySelector('.library-field-text').textContent).toBe('<b>Pier</b>');
    });

    describe('adding a field', () => {
        const form = () => panel.querySelector('.library-field-form');
        const nameBox = () => form().querySelector('input');
        const valueBox = () => form().querySelector('.library-field-control, .library-tag-box');
        const errors = () => [...form().querySelectorAll('.library-field-error')].map(node => node.textContent);
        const type = (name) => {
            nameBox().value = name;
            nameBox().dispatchEvent(new Event('input'));
        };
        const add = async () => {
            button('library_add').click();
            await settle();
        };
        /** Counts that don't answer until told to; left hanging they would hold up the next ones. */
        const holdCounts = () => {
            let answer;
            puter.fs.searchCounts.mockReturnValue(new Promise(resolve => {
                answer = () => resolve({ fields: [] });
            }));
            return answer;
        };

        beforeEach(async () => {
            await open();
            button('library_add_field').click();
        });

        it('takes a name and a value, saved under a name of its own', async () => {
            expect(document.activeElement).toBe(nameBox());
            for ( const input of form().querySelectorAll('input') ) expect(form().querySelector(`label[for="${input.id}"]`)).not.toBeNull();
            type('Shelf mark');
            valueBox().value = ' <b>QA</b> 76 ';
            await add();
            expect(setMetadata.mock.calls).toEqual([[{ uid: 'u1', changes: { shelfMark: '<b>QA</b> 76' } }]]);
            expect(form()).toBeNull();
            expect(document.activeElement).toBe(button('library_add_field'));
            expect(row('shelfMark').querySelector('label').textContent).toBe('Shelf mark');
            expect(control('shelfMark').value).toBe('<b>QA</b> 76');
            expect(onChanged).toHaveBeenCalledTimes(1);
        });

        it('uses the field there is when only the case differs, with its kind of value', async () => {
            await settle();
            type('DEPARTMENT');
            valueBox().value = 'Hills';
            await add();
            expect(setMetadata).toHaveBeenLastCalledWith({ uid: 'u1', changes: { department: 'Hills' } });
            button('library_add_field').click();
            await settle();
            type('Received');
            expect(valueBox().type).toBe('date');
            type('Crew');
            valueBox().value = 'Ana, Ben';
            await add();
            expect(setMetadata).toHaveBeenLastCalledWith({ uid: 'u1', changes: { crew: ['Ana', 'Ben'] } });
        });

        it('uses a rare field there is too, though it wasn’t suggested yet', async () => {
            namesInUse = [...Array.from({ length: 60 }, (_, i) => ({ name: `a${i}`, type: 'text' })), { name: 'Shelf_No', type: 'number' }];
            tab.destroy();
            await open();
            button('library_add_field').click();
            await settle();
            type('shelf no');
            valueBox().value = '7';
            await add();
            expect(setMetadata.mock.calls).toEqual([[{ uid: 'u1', changes: { Shelf_No: 7 } }]]);
        });

        it('suggests the names in use that the file doesn’t have', async () => {
            nameBox().blur();
            nameBox().focus();
            await settle();
            const names = [...document.getElementById(nameBox().getAttribute('list')).children].map(option => option.value);
            expect(names).toEqual(expect.arrayContaining(['Department', 'Received', 'Crew', 'library_field_creator']));
            expect(names).not.toContain('library_field_title');
        });

        it('says briefly why a name can’t be used', async () => {
            const problems = {};
            for ( const name of ['', '2nd', '部門', 'Size', 'asset_ID'] ) {
                type(name);
                await add();
                [problems[name]] = errors();
                expect(nameBox().getAttribute('aria-invalid')).toBe('true');
                expect(document.activeElement).toBe(nameBox());
            }
            expect(problems).toEqual({
                '': 'library_name_missing()',
                '2nd': 'library_name_start(2nd)',
                部門: 'library_name_letters(部門)',
                Size: 'library_name_taken(Size)',
                asset_ID: 'library_field_listed(Asset ID)',
            });
            type('Shelf');
            expect(errors()).toEqual(['', '']);
            await add();
            expect(errors()).toEqual(['', 'library_value_missing']);
            expect(document.activeElement).toBe(valueBox());
            expect(setMetadata).not.toHaveBeenCalled();
        });

        it('doesn’t wait for a field the file has', async () => {
            form().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            tab.destroy();
            const answer = holdCounts();
            await open();
            button('library_add_field').click();
            type('asset_ID');
            await add();
            expect(errors()[0]).toBe('library_field_listed(Asset ID)');
            answer();
        });

        it('doesn’t wait long for the names in use', async () => {
            form().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            tab.destroy();
            const answer = holdCounts();
            await open();
            vi.useFakeTimers();
            button('library_add_field').click();
            type('Shelf');
            valueBox().value = 'B2';
            button('library_add').click();
            await vi.advanceTimersByTimeAsync(3000);
            vi.useRealTimers();
            expect(setMetadata).toHaveBeenCalledWith({ uid: 'u1', changes: { shelf: 'B2' } });
            answer();
        });

        it('takes no other changes while it waits for them, and can be cancelled', async () => {
            form().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            tab.destroy();
            const answer = holdCounts();
            await open();
            button('library_add_field').click();
            type('Shelf');
            valueBox().value = 'B2';
            valueBox().focus();
            await add();
            const isOff = node => node.disabled || node.closest('[inert]') !== null;
            expect([nameBox(), valueBox(), button('library_add'), button('cancel')].map(isOff)).toEqual([true, true, true, false]);
            // For Escape, which closes the form.
            expect(document.activeElement).toBe(form());
            valueBox().value = '';
            answer();
            await settle();
            expect(errors()).toEqual(['', 'library_value_missing']);
            expect([nameBox(), valueBox(), button('library_add')].some(isOff)).toBe(false);
            expect(document.activeElement).toBe(valueBox());
            valueBox().value = 'B2';
            await add();
            expect(setMetadata).toHaveBeenCalledWith({ uid: 'u1', changes: { shelf: 'B2' } });
        });

        it('saves nothing when the dialog closes while the names are still loading', async () => {
            tab.destroy();
            const answer = holdCounts();
            await open();
            button('library_add_field').click();
            type('Shelf');
            valueBox().value = 'B2';
            await add();
            tab.destroy();
            answer();
            await settle();
            expect(setMetadata).not.toHaveBeenCalled();
        });

        it('goes away on Escape without closing the dialog, and adds on Enter', async () => {
            const reached = vi.fn();
            document.addEventListener('keydown', reached);
            nameBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            document.removeEventListener('keydown', reached);
            expect(reached).not.toHaveBeenCalled();
            expect(form()).toBeNull();
            button('library_add_field').click();
            type('Shelf');
            valueBox().value = 'B2';
            valueBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await settle();
            expect(setMetadata).toHaveBeenCalledWith({ uid: 'u1', changes: { shelf: 'B2' } });
        });

        it('keeps a new field that couldn’t be saved, saying why', async () => {
            failNext('no');
            type('Shelf');
            valueBox().value = 'B2';
            await add();
            expect(row('shelf').querySelector('.library-field-error').textContent).toBe('no');
            control('shelf').dispatchEvent(new Event('change'));
            await settle();
            expect(setMetadata).toHaveBeenCalledTimes(3);
            expect(row('shelf').querySelector('.library-field-error').textContent).toBe('');
        });
    });

    describe('of a folder', () => {
        it('are its own, and can be read from the photos in it', async () => {
            await open(true, null, true);
            expect(panel.querySelector('.dashboard-form-hint').textContent).toBe('library_folder_details_hint');
            commit('title', 'Harbour');
            button('library_read_photos').click();
            await settle();
            expect(setMetadata).toHaveBeenCalledWith({ uid: 'u1', changes: { title: 'Harbour' } });
            expect(puter.fs.scanMetadata.mock.calls).toEqual([[{ uid: 'u1' }]]);
            const said = panel.querySelector('.library-read-photos [role="status"]');
            expect(said.textContent).toBe('library_reading_photos');
            puter.fs.scanMetadata.mockRejectedValueOnce({ message: 'busy' });
            button('library_read_photos').click();
            await settle();
            expect(said.textContent).toBe('busy');
        });

        it('only show to those who can’t change it', async () => {
            await open(false, null, true);
            expect(panel.querySelector('button, input')).toBeNull();
            expect(row('title').textContent).toContain('<b>Pier</b>');
        });
    });

    it('saves what was being typed when the dialog closes, and reports it if that fails', async () => {
        await open();
        failNext('gone');
        const box = control('tags');
        box.focus();
        box.value = 'late';
        tab.destroy();
        await settle();
        expect(setMetadata).toHaveBeenCalledWith({ uid: 'u1', changes: { tags: { add: ['late'] } } });
        expect(onLateError).toHaveBeenCalledWith('library_field_tags: gone');
    });

    it('reports a change that couldn’t be saved when the dialog closes', async () => {
        await open();
        setMetadata.mockRejectedValueOnce({ code: 'forbidden' });
        commit('title', 'A');
        await settle();
        expect(onLateError).not.toHaveBeenCalled();
        tab.destroy();
        expect(onLateError).toHaveBeenCalledExactlyOnceWith('library_field_title: library_error_access');
    });

    it('takes back typed text on Escape without closing the dialog', async () => {
        await open();
        const reached = vi.fn();
        document.addEventListener('keydown', reached);
        const press = () => control('title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        control('title').value = 'typo';
        press();
        expect(control('title').value).toBe('<b>Pier</b>');
        expect(reached).not.toHaveBeenCalled();
        press();
        expect(reached).toHaveBeenCalledTimes(1);
        document.removeEventListener('keydown', reached);
    });

    it('can be opened again after it failed to load', async () => {
        puter.fs.getMetadata.mockRejectedValueOnce({ message: 'offline' });
        await open();
        expect(panel.textContent).toBe('offline');
        await tab.show();
        expect(row('title')).not.toBeNull();
    });

    it('says when the file’s owner doesn’t have details', async () => {
        puter.fs.getMetadata.mockRejectedValueOnce({ code: 'not_enabled', message: 'Not found' });
        await open();
        expect(panel.textContent).toBe('library_error_no_details');
    });

    it('shows a preview of a picture, and leaves it out when there is none', async () => {
        window.api_origin = 'https://api.test';
        window.auth_token = 'token';
        URL.createObjectURL = () => 'blob:1';
        URL.revokeObjectURL = vi.fn();
        const fetch = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['x']) }));
        vi.stubGlobal('fetch', fetch);
        await open(true, 'image/jpeg');
        expect(fetch.mock.calls[0][0]).toBe('https://api.test/fs/preview?uid=u1');
        expect(panel.querySelector('.library-preview img').getAttribute('src')).toBe('blob:1');
        tab.destroy();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');

        panel.replaceChildren();
        fetch.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ code: 'no_preview' }) });
        await open(true, 'image/jpeg');
        expect(panel.querySelector('.library-preview')).toBeNull();
        expect(row('title')).not.toBeNull();
    });
});
