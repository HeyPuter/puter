import type { Puter } from '../../index.js';

type ThisBoundMethods<T> = {
    [K in keyof T]: T[K] extends (...args: never) => unknown
        ? unknown extends ThisParameterType<T[K]>
            ? never
            : K
        : never;
}[keyof T];

type NoThisBoundMethods<T> = [ThisBoundMethods<T>] extends [never] ? true : ThisBoundMethods<T>;

export const events: NoThisBoundMethods<Puter['events']> = true;
export const notifications: NoThisBoundMethods<Puter['notifications']> = true;
