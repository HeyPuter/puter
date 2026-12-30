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

/**
 * The menu open for rows of the listing, one at a time: it closes once what it
 * acts on is gone or no longer selected.
 */
export class RowMenu {
    constructor () {
        this.asked = null;
        this.open = null;
    }

    /** For a menu that is being made. @returns {() => boolean} Whether no other was asked for since */
    ask () {
        const asked = this.asked = {};
        return () => this.asked === asked;
    }

    /**
     * @param {() => void} close
     * @param {() => boolean} [isStillFor] - Whether what is selected is still what it is for
     * @returns {() => void} To call when it has closed
     */
    opened (close, isStillFor = () => true) {
        this.close();
        const open = this.open = { close, isStillFor };
        return () => {
            if ( this.open === open ) this.open = null;
        };
    }

    close () {
        const { open } = this;
        this.open = null;
        open?.close();
    }

    /** Looks in a moment: a refresh takes the selection away and puts it back at once. */
    selectionChanged () {
        if ( ! this.open ) return;
        setTimeout(() => {
            if ( this.open && ! this.open.isStillFor() ) this.close();
        });
    }
}
