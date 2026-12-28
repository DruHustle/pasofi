// A phone's clock can be minutes wrong, so an end time sent by the service is never
// compared with it. What is on screen ends by this page's own steady clock instead,
// counted from when it arrived. That limit only tidies the screen: after a reload, or
// a sleep in which this clock stood still, the service alone decides what still works.
export const endsIn = (lifetimeMs: number) => performance.now() + lifetimeMs;
export const hasEnded = (end: number) => performance.now() >= end;
