/** Customer-facing name for a bundle ID: drops the version suffix (and a size
 *  already shown elsewhere) so `unlimited-30m-v1` reads `UNLIMITED 30M` everywhere. */
export const planName = (id: string) => id.replace(/(?:-[0-9]+(?:gb|mb))?-v[0-9]+$/i, '').replaceAll('-', ' ').toUpperCase();
