// Only preloaded by the isolated local ConPTY provider comparison. Keep
// monotonic time and timers live so the terminal and cancellation still work.
const RealDate = Date;
const instant = RealDate.parse('2026-09-16T12:34:56.000Z');
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [instant])); }
  static now() { return instant; }
};
