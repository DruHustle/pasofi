// The words about several phones on one bundle, the same on Connect and on Usage. They are shown only
// while the service sends the number of phones; otherwise the pages keep the words they had before.
import type { PhonesInUse } from './usage-contract';

/** This phone is online: on how many it is now, this one included. */
export const phonesHere = ({ allowed, inUse }: PhonesInUse) => `In use on ${Math.max(1, inUse)} of ${allowed} phones`;
/** How many others are online, or may be: a connection keeps its place until the router has confirmed its end. */
export const otherPhones = ({ inUse, thisPhone }: PhonesInUse) => Math.max(0, inUse - (thisPhone ? 1 : 0));
/** This window has no connection, but other phones do. Null while nobody uses the bundle. */
export function phonesElsewhere(phones: PhonesInUse): { title: string; text: string; full: boolean } | null {
  const others = otherPhones(phones), full = others >= phones.allowed;
  return !others ? null : full ? { full, title: `In use on ${others} phones`, text: 'Tap Connect this phone. The next page lets you move the Wi-Fi here.' }
    : { full, title: `In use on ${others} of ${phones.allowed} phones`, text: 'If this phone is already online, you do not need to do anything.' };
}
export const nextPhones = (phones: number) => `Your next bundle works on ${phones} phones. It starts when this one ends.`;
