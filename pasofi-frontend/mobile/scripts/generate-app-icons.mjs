// Render the authored PasoFi vector into the checked-in native launcher assets.
// Uses the existing Playwright dependency; no remote content or service is used.
import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';

// Canvas PNGs retain an alpha channel even when every pixel is opaque. Apple's
// marketing icon must have no alpha channel, so encode verified RGB scanlines.
function opaquePng(size, scanlines) {
  const chunk = (name, body) => {
    const type = Buffer.from(name), result = Buffer.alloc(body.length + 12);
    result.writeUInt32BE(body.length); type.copy(result, 4); body.copy(result, 8);
    result.writeUInt32BE(crc32(Buffer.concat([type, body])), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 2; // Eight-bit RGB, with no alpha channel.
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('sRGB', Buffer.from([0])), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))]);
}

const mobile = new URL('../', import.meta.url);
const svg = await readFile(new URL('assets/app-icon.svg', mobile), 'utf8');
const browser = await chromium.launch({ executablePath: process.env.PAMOFI_CHROME_PATH });
try {
  const page = await browser.newPage();
  const render = async (size, variant = 'square') => {
    const bytes = Buffer.from(await page.evaluate(async ({ svg, size, variant }) => {
      const document = new DOMParser().parseFromString(svg, 'image/svg+xml');
      if (variant === 'foreground') {
        document.getElementById('background').remove();
        const mark = document.getElementById('pasofi-mark');
        // Keep the complete mark within Android's 66/108 adaptive safe region.
        mark.setAttribute('transform', 'translate(512 512) scale(.62) translate(-512 -512)');
      }
      const image = new Image();
      image.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(document));
      await image.decode();
      const canvas = window.document.createElement('canvas');
      canvas.width = canvas.height = size;
      const context = canvas.getContext('2d');
      if (variant === 'round') {
        context.beginPath(); context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2); context.clip();
      }
      context.drawImage(image, 0, 0, size, size);
      // App Store icons must be fully opaque; the authored full-bleed background
      // also prevents halos when the system applies its rounded-square mask.
      if (variant === 'square') {
        const pixels = context.getImageData(0, 0, size, size).data;
        for (let index = 3; index < pixels.length; index += 4) {
          if (pixels[index] !== 255) throw new Error('The square app icon must be fully opaque');
        }
        const rows = new Uint8Array(size * (size * 3 + 1));
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const source = (y * size + x) * 4, target = y * (size * 3 + 1) + 1 + x * 3;
            rows.set(pixels.subarray(source, source + 3), target);
          }
        }
        let binary = '';
        for (let index = 0; index < rows.length; index += 0x8000) binary += String.fromCharCode(...rows.subarray(index, index + 0x8000));
        return btoa(binary);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    }, { svg, size, variant }), 'base64');
    return variant === 'square' ? opaquePng(size, bytes) : bytes;
  };

  await writeFile(new URL('ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', mobile), await render(1024));
  for (const [density, launcher, foreground] of [
    ['mdpi', 48, 108], ['hdpi', 72, 162], ['xhdpi', 96, 216], ['xxhdpi', 144, 324], ['xxxhdpi', 192, 432],
  ]) {
    const directory = new URL(`android/app/src/main/res/mipmap-${density}/`, mobile);
    await writeFile(new URL('ic_launcher.png', directory), await render(launcher));
    await writeFile(new URL('ic_launcher_round.png', directory), await render(launcher, 'round'));
    await writeFile(new URL('ic_launcher_foreground.png', directory), await render(foreground, 'foreground'));
  }
  console.log('Generated the opaque 1024px App Store icon and all Android launcher densities.');
} finally {
  await browser.close();
}
