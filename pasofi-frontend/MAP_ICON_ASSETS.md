# Map action icons

The Google Maps pin identifies the destination of the **Get Directions** action. Both frontend packages bundle the same unmodified official image, rather than requesting an external image at runtime.

- Official source page: [Google Maps](https://www.google.com/maps/about/), image labelled “Google Maps Pin Logo”.
- [Exact Google-hosted image](https://www.gstatic.com/marketing-cms/assets/images/1b/21/a9543d8e4eb694200ddba538d536/googlemaps-pin.webp=n-w64-h73-fcrop64=1,0000110cffffeef4-rw), retrieved 29 November 2026.
- Local copies: `web/src/assets/google-maps-pin.webp` and `mobile/src/assets/google-maps-pin.webp`.
- Size: 1,116 bytes each. SHA-256: `37e23a477fc0d69ce291206f3ae24f7f803890cef724d492f610a25e114d8cb6`.
- The image retains its colours and aspect ratio inside a 16 × 16 CSS pixel box. It is decorative because the link already has an accessible directions label.

The copy symbol is a small inline SVG in each frontend’s existing `Icon` component. The existing WhatsApp icon remains unchanged; popup-specific sizing leaves the Help contact icon unchanged.
