import { runApartFromRequest } from '@heyputer/backend/src/core/context.js';

/** Files whose rows are read together. */
const BATCH = 100;

export interface ThumbnailQueueOptions {
    /** How long a file is left alone after it was last added. */
    delayMs: number;
    /** Most files held, the one being drawn included. */
    limit: number;
    /** Which of these files still have no thumbnail. */
    without: (uuids: string[]) => Promise<ReadonlySet<string>>;
    draw: (uuid: string) => Promise<void>;
}

/**
 * Files to draw a thumbnail for, one at a time, if none has come once they have
 * been left alone for a while. Adding a file again starts its wait over.
 */
export class ThumbnailQueue {
    /** When each file is due. Adding one moves it last, so the first is next. */
    #due = new Map<string, number>();
    #timer: NodeJS.Timeout | null = null;
    #working: Promise<void> | null = null;
    #stopped = false;
    #options: ThumbnailQueueOptions;

    constructor(options: ThumbnailQueueOptions) {
        this.#options = options;
    }

    /** False when there is no room for another file. */
    add(uuid: string): boolean {
        if (this.#stopped) return false;
        const { delayMs, limit } = this.#options;
        if (!this.#due.delete(uuid) && this.#due.size >= limit) return false;
        this.#due.set(uuid, Date.now() + delayMs);
        this.#schedule();
        return true;
    }

    /** Drop what is waiting, and let the one being drawn finish. */
    async stop(): Promise<void> {
        this.#stopped = true;
        if (this.#timer) clearTimeout(this.#timer);
        this.#due.clear();
        await this.#working;
    }

    #schedule(): void {
        if (this.#timer || this.#working || this.#stopped) return;
        const [next] = this.#due.values();
        if (next === undefined) return;
        // One timer draws the files of several accounts.
        this.#timer = runApartFromRequest(() =>
            setTimeout(
                () => {
                    this.#timer = null;
                    this.#working = this.#drawDue();
                },
                Math.max(0, next - Date.now()),
            ),
        );
        this.#timer.unref();
    }

    async #drawDue(): Promise<void> {
        const now = Date.now();
        const batch: Array<[uuid: string, due: number]> = [];
        for (const item of this.#due) {
            if (item[1] > now || batch.length === BATCH) break;
            batch.push(item);
        }
        let bare: ReadonlySet<string> = new Set();
        try {
            bare = await this.#options.without(batch.map(([uuid]) => uuid));
        } catch (err) {
            console.warn(
                `[previews] ${batch.length} thumbnail(s) not checked`,
                err,
            );
        }
        for (const [uuid, due] of batch) {
            // Added again since then: it has a new wait ahead of it.
            if (this.#due.get(uuid) !== due) continue;
            if (bare.has(uuid)) await this.#drawOne(uuid);
            if (this.#due.get(uuid) === due) this.#due.delete(uuid);
        }
        this.#working = null;
        this.#schedule();
    }

    async #drawOne(uuid: string): Promise<void> {
        try {
            await this.#options.draw(uuid);
        } catch (err) {
            console.warn(`[previews] no new thumbnail for ${uuid}`, err);
        }
    }
}
