// The router pages of one version as plain files. node pages.mjs CHECKOUT OUTPUT K0|G0
import { mkdir, writeFile } from 'node:fs/promises';
import { sites } from './config.mjs';
const [, , root, out, site = 'K0'] = process.argv;
const { buildPages } = await import(`file://${encodeURI(root)}/pasofi-backend/pasofi-routeros/portal/welcome/build-install.mjs`);
const pages = await buildPages({ siteLabel: sites[site].name, hotspotOrigin: 'https://login.pasofi.mobile.onesa.eu', appOrigin: 'https://hotspot.pasofi.mobile.onesa.eu', nasId: sites[site].nasId });
await mkdir(out, { recursive: true });
for (const [name, text] of Object.entries(pages)) await writeFile(`${out}/${name}`, text);
console.log(`${Object.keys(pages).length} router pages in ${out}`);
