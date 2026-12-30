/**
 * The parts of a file read so far. Parsers read through it without knowing what
 * is loaded: a read outside the loaded parts returns null and is recorded in
 * `missing`, for the caller to load and parse again.
 */
export class FileRanges {
    readonly size: number;
    missing: { offset: number; length: number } | null = null;
    #parts: Array<{ offset: number; bytes: Buffer }> = [];

    constructor(size: number) {
        this.size = size;
    }

    static whole(bytes: Buffer): FileRanges {
        const file = new FileRanges(bytes.length);
        file.add(0, bytes);
        return file;
    }

    add(offset: number, bytes: Buffer): void {
        this.#parts.push({ offset, bytes });
        this.missing = null;
    }

    /** Null when out of the file, or not loaded yet. */
    read(offset: number, length: number): Buffer | null {
        const loaded = this.peek(offset, length);
        if (!loaded && this.#contains(offset, length)) {
            this.missing ??= { offset, length };
        }
        return loaded;
    }

    /** As `read`, for bytes not worth loading for. */
    peek(offset: number, length: number): Buffer | null {
        if (!this.#contains(offset, length)) return null;
        for (const part of this.#parts) {
            const start = offset - part.offset;
            if (start >= 0 && start + length <= part.bytes.length) {
                return part.bytes.subarray(start, start + length);
            }
        }
        return null;
    }

    #contains(offset: number, length: number): boolean {
        return offset >= 0 && length >= 0 && offset + length <= this.size;
    }
}
