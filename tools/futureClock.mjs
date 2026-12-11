const days = process.env.PUTER_TEST_FUTURE_CLOCK_DAYS;

if (days !== undefined) {
    if (!/^[1-9]\d*$/.test(days)) {
        throw new Error(
            `PUTER_TEST_FUTURE_CLOCK_DAYS must be a positive whole number of days, got "${days}"`,
        );
    }

    const offset = Number(days) * 86_400_000;
    const RealDate = Date;
    const FutureDate = function (...args) {
        if (!new.target) return new FutureDate().toString();
        return Reflect.construct(
            RealDate,
            args.length ? args : [RealDate.now() + offset],
            new.target,
        );
    };

    Object.setPrototypeOf(FutureDate, RealDate);
    FutureDate.prototype = RealDate.prototype;
    RealDate.prototype.constructor = FutureDate;
    FutureDate.now = () => RealDate.now() + offset;
    globalThis.Date = FutureDate;
}
