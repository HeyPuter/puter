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

import { describe, expect, it } from 'vitest';
import { fieldForLabel, labelOfName, nameOfLabel } from './fieldNames.js';

const field = (name, type = 'text', label = labelOfName(name)) => ({ name, type, label });

describe('naming a field', () => {
    it('turns what is typed into a name, and shows a name as words', () => {
        const both = label => [nameOfLabel(label).name, labelOfName(nameOfLabel(label).name)];
        expect(both('Asset ID')).toEqual(['assetId', 'Asset ID']);
        expect(both('  date   Received ')).toEqual(['dateReceived', 'Date received']);
        expect(both('DEPARTMENT')).toEqual(['department', 'Department']);
        expect(both('Artist’s name')).toEqual(['artistsName', 'Artists name']);
        expect(both('Room 12 b')).toEqual(['room_12B', 'Room 12 B']);
        expect(both('constructor')).toEqual(['constructor', 'Constructor']);
    });

    it('drops accents, and spells out letters that are their own', () => {
        expect(nameOfLabel('Numéro')).toEqual({ name: 'numero' });
        expect(nameOfLabel('Straße')).toEqual({ name: 'strasse' });
        expect(nameOfLabel('Købsdato')).toEqual({ name: 'kobsdato' });
    });

    it('shows names that came from elsewhere as words too', () => {
        expect(['asset_id', 'shoot-location', 'iDNumber', 'GPSLatitude'].map(labelOfName)).toEqual(['Asset ID', 'Shoot location', 'ID number', 'GPS latitude']);
    });

    it('says what is wrong with one that can’t be used', () => {
        const problems = Object.fromEntries(['  ', '!!', '部門', 'Dept 部門', '2nd photographer', 'x'.repeat(65), 'Size', 'Is dir', 'Width'].map(label => [label, nameOfLabel(label).problem]));
        expect(problems).toEqual({
            '  ': 'library_name_missing',
            '!!': 'library_name_letters',
            部門: 'library_name_letters',
            'Dept 部門': 'library_name_letters',
            '2nd photographer': 'library_name_start',
            ['x'.repeat(65)]: 'library_name_long',
            Size: 'library_name_taken',
            'Is dir': 'library_name_taken',
            Width: 'library_name_taken',
        });
    });
});

describe('finding the field someone means', () => {
    const fields = [field('creator', 'text', 'Urheber'), field('assetId', 'number'), field('Shelf'), field('shoot_day', 'date')];
    const found = label => fieldForLabel(label, fields).field;

    it('goes by the name whatever its case, or by what it is shown as', () => {
        expect(['assetid', 'ASSET ID', 'Asset-Id', 'asset_id'].map(label => found(label).name)).toEqual(['assetId', 'assetId', 'assetId', 'assetId']);
        expect([found('shelf').name, found('Shoot day').name, found('urheber').name]).toEqual(['Shelf', 'shoot_day', 'creator']);
        expect(found('asset id').type).toBe('number');
    });

    it('is a new one of text otherwise, and prefers the exact name', () => {
        expect(found('Shelf mark')).toEqual({ name: 'shelfMark', type: 'text' });
        expect(fieldForLabel('dept', [field('Dept'), field('dept', 'list')]).field.type).toBe('list');
        expect(fieldForLabel('Size', fields)).toEqual({ problem: 'library_name_taken' });
    });
});
