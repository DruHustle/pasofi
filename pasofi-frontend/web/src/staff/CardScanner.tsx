import { useEffect, useRef, useState } from 'react';
import { cashCodeFromScan } from '../cash-code';
import { voucherCodeFromScan } from '../printed-voucher';
import './voucher-cards.css';

type Detected = { rawValue: string };
type NativeDetector = { detect(source: HTMLVideoElement): Promise<Detected[]> };
type NativeDetectorClass = { new(options: { formats: string[] }): NativeDetector; getSupportedFormats?: () => Promise<string[]> };
type Decoder = (video: HTMLVideoElement) => Promise<string | null>;
export type ScanKind = 'card' | 'cash';
const wording = {
  card: { title: 'Scan a voucher card', aim: 'Point the camera at the QR code on the card.', wrong: 'That QR code isn’t a PasoFi voucher card.', written: 'the code printed on the card' },
  cash: { title: 'Scan the customer’s code', aim: 'Point the camera at the QR code on the customer’s screen.', wrong: 'That QR code isn’t a PasoFi customer code.', written: 'the code shown under the QR code' },
};

// Prefer the browser's own detector (Android Chrome). Elsewhere, including
// iPhone Safari, decode frames with jsQR, loaded only when an agent scans.
async function createDecoder(): Promise<Decoder> {
  const Native = (window as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (Native) {
    try {
      const formats = await Native.getSupportedFormats?.();
      if (!formats || formats.includes('qr_code')) {
        const detector = new Native({ formats: ['qr_code'] });
        return async video => (await detector.detect(video))[0]?.rawValue ?? null;
      }
    } catch { /* Fall back to the bundled decoder. */ }
  }
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw Error('canvas_unavailable');
  return async video => {
    const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
  };
}

/**
 * Full-screen camera view that returns the first PasoFi code it reads. Both kinds
 * are accepted, so scanning a customer’s screen from the card button still works.
 */
export default function CardScanner({ kind, onCode, onClose }: { kind: ScanKind; onCode: (kind: ScanKind, code: string) => void; onClose: (problem?: string) => void }) {
  const video = useRef<HTMLVideoElement>(null), closeButton = useRef<HTMLButtonElement>(null), callbacks = useRef({ onCode, onClose });
  callbacks.current = { onCode, onClose };
  const words = wording[kind];
  const [status, setStatus] = useState('Starting the camera…');
  useEffect(() => {
    let stopped = false, timer = 0, stream: MediaStream | null = null;
    const stop = () => { stopped = true; window.clearTimeout(timer); stream?.getTracks().forEach(track => track.stop()); };
    async function start() {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        callbacks.current.onClose(`This browser can’t open the camera here. Type ${words.written}.`); return;
      }
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
      catch { if (!stopped) callbacks.current.onClose(`The camera is blocked or unavailable. Allow camera access for PasoFi, or type ${words.written}.`); return; }
      if (stopped || !video.current) { stream.getTracks().forEach(track => track.stop()); return; }
      const element = video.current;
      element.srcObject = stream;
      await element.play().catch(() => undefined);
      let decode: Decoder;
      try { decode = await createDecoder(); }
      catch { if (!stopped) { stop(); callbacks.current.onClose(`Scanning isn’t available in this browser. Type ${words.written}.`); } return; }
      if (stopped) return;
      setStatus(words.aim);
      const tick = async () => {
        if (stopped) return;
        if (element.readyState >= 2 && element.videoWidth) {
          let text: string | null = null;
          try { text = await decode(element); } catch { text = null; }
          if (stopped) return;
          if (text) {
            const card = voucherCodeFromScan(text), cash = cashCodeFromScan(text);
            if (card) { stop(); callbacks.current.onCode('card', card); return; }
            if (cash) { stop(); callbacks.current.onCode('cash', cash); return; }
            setStatus(words.wrong);
          }
        }
        timer = window.setTimeout(() => void tick(), 120);
      };
      void tick();
    }
    void start();
    return stop;
  }, []);
  useEffect(() => {
    const opener = document.activeElement;
    closeButton.current?.focus();
    // Closing is the only control here, so Tab has nowhere else to go.
    const keys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); callbacks.current.onClose(); }
      if (event.key === 'Tab') { event.preventDefault(); closeButton.current?.focus(); }
    };
    document.addEventListener('keydown', keys);
    return () => {
      document.removeEventListener('keydown', keys);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return <div className="card-scanner" role="dialog" aria-modal="true" aria-label={words.title}>
    <div className="card-scanner-view">
      <video ref={video} muted playsInline autoPlay />
      <div className="card-scanner-target" aria-hidden="true" />
    </div>
    <p role="status">{status}</p>
    <button ref={closeButton} type="button" className="secondary" onClick={() => callbacks.current.onClose()}>Close camera</button>
  </div>;
}
