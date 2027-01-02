import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './code-scanner.css';

type Detected = { rawValue: string; boundingBox?: { x: number; y: number; width: number; height: number } };
type NativeDetector = { detect(source: HTMLCanvasElement): Promise<Detected[]> };
type NativeDetectorClass = { new(options: { formats: string[] }): NativeDetector; getSupportedFormats?: () => Promise<string[]> };
type Decoder = (picture: HTMLCanvasElement, context: CanvasRenderingContext2D) => string | null | Promise<string | null>;
// Android closes an open camera with its Back button through this, without leaving the page.
type Watcher = { onclose: (() => void) | null; destroy(): void };
type WatcherClass = { new(): Watcher };

// A sheet of cards shows several codes at once, and a decoder that sees more than
// one reads none of them. So only the middle of the picture is read, at full
// sharpness, in turns of these shares of its short side: near, then further away.
const shares = [0.8, 0.5, 0.4, 0.3, 0.22], largest = 800;
function aimedPart(video: HTMLVideoElement, picture: HTMLCanvasElement, context: CanvasRenderingContext2D, share: number) {
  const side = Math.round(Math.min(video.videoWidth, video.videoHeight) * share);
  picture.width = picture.height = Math.min(side, largest);
  context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, picture.width, picture.height);
}
type Box = NonNullable<Detected['boundingBox']>;
// Cards on a sheet are more than two code widths apart, so only the one the
// person points at can lie within one width of the middle. When that code cannot
// be read for a moment, its neighbour must never be taken for it.
const fromMiddle = (picture: HTMLCanvasElement, box: Box) => Math.max(Math.abs(box.x + box.width / 2 - picture.width / 2), Math.abs(box.y + box.height / 2 - picture.height / 2));
const aimedAt = (picture: HTMLCanvasElement, box: Box) => fromMiddle(picture, box) <= Math.max(box.width, box.height);

// Prefer the browser's own detector (Android Chrome). Elsewhere, including
// iPhone Safari, decode frames with jsQR, loaded only when someone scans.
async function createDecoder(): Promise<Decoder> {
  const Native = (window as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (Native) {
    try {
      const formats = await Native.getSupportedFormats?.();
      if (!formats || formats.includes('qr_code')) {
        const detector = new Native({ formats: ['qr_code'] });
        return async picture => (await detector.detect(picture)).find(({ boundingBox: box }) => !box || aimedAt(picture, box))?.rawValue ?? null;
      }
    } catch { /* Fall back to the bundled decoder. */ }
  }
  const { default: jsQR } = await import('jsqr');
  return (picture, context) => {
    const image = context.getImageData(0, 0, picture.width, picture.height);
    const found = jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
    if (!found) return null;
    const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = found.location, corners = [topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner];
    const x = Math.min(...corners.map(corner => corner.x)), y = Math.min(...corners.map(corner => corner.y));
    return aimedAt(picture, { x, y, width: Math.max(...corners.map(corner => corner.x)) - x, height: Math.max(...corners.map(corner => corner.y)) - y }) ? found.data : null;
  };
}

/** Whether this window can open a camera at all. A page or window that may not is offered typing only. */
export function scannerAvailable() {
  const policy = (document as unknown as { featurePolicy?: { allowsFeature?: (feature: string) => boolean } }).featurePolicy;
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function' && policy?.allowsFeature?.('camera') !== false;
}
// Android's Back button in the app is not a key press, so the app asks here first.
let closeOpen: (() => void) | null = null;
export function closeScanner() { const close = closeOpen; close?.(); return close !== null; }

type Props<Code> = {
  label: string; aim: string; wrong: string;
  /** Where to allow the camera again after it was refused. */
  blocked: string;
  read: (text: string) => Code | null; onCode: (code: Code) => void; onClose: (problem?: string) => void;
};
/** Safari moves no focus to a button that is tapped. With this the camera can give it back to that button as it closes. */
export const takesFocus = ({ currentTarget }: { currentTarget: HTMLElement }) => currentTarget.focus({ preventScroll: true });

/** Full-screen camera view that returns the first code `read` accepts. */
export default function CodeScanner<Code>(props: Props<Code>) {
  const video = useRef<HTMLVideoElement>(null), closeButton = useRef<HTMLButtonElement>(null), callbacks = useRef(props);
  callbacks.current = props;
  const [status, setStatus] = useState('Starting the camera…');
  useEffect(() => {
    let stopped = false, timer = 0, slow = 0, muted = 0, stream: MediaStream | null = null;
    const stop = () => { stopped = true; window.clearTimeout(timer); window.clearTimeout(slow); window.clearTimeout(muted); stream?.getTracks().forEach(track => track.stop()); };
    async function start() {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        callbacks.current.onClose('This browser can’t open the camera here. Type the code instead.'); return;
      }
      // Without a size an iPhone films at 640 × 480, too coarse for the code on a card.
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false }); }
      catch (error) {
        const reason = error instanceof Error ? error.name : '';
        if (!stopped) callbacks.current.onClose(reason === 'NotAllowedError' ? callbacks.current.blocked
          : reason === 'NotReadableError' ? 'Another app is using the camera. Close it and scan again, or type the code.' : 'The camera could not start. Type the code instead.');
        return;
      }
      if (stopped || !video.current) { stream.getTracks().forEach(track => track.stop()); return; }
      const element = video.current;
      element.srcObject = stream;
      // Another app or a phone call can take the camera away.
      // An iPhone only mutes it, which is also normal for a moment at the start.
      const track = stream.getVideoTracks()[0], lost = () => { if (!stopped) { stop(); callbacks.current.onClose('The camera stopped. Scan again, or type the code.'); } };
      track?.addEventListener('ended', lost);
      track?.addEventListener('mute', () => { window.clearTimeout(muted); muted = window.setTimeout(lost, 4_000); });
      track?.addEventListener('unmute', () => window.clearTimeout(muted));
      await element.play().catch(() => undefined);
      let decode: Decoder;
      const picture = document.createElement('canvas'), context = picture.getContext('2d', { willReadFrequently: true });
      try { if (!context) throw Error('canvas_unavailable'); decode = await createDecoder(); }
      catch { if (!stopped) { stop(); callbacks.current.onClose('Scanning isn’t available right now. Type the code instead.'); } return; }
      if (stopped) return;
      setStatus(callbacks.current.aim);
      slow = window.setTimeout(() => setStatus('Hold still, about 20 cm from the code. Or close the camera and type the code.'), 8_000);
      let turn = 0;
      const tick = async () => {
        if (stopped) return;
        if (element.readyState >= 2 && element.videoWidth) {
          let text: string | null = null;
          try { aimedPart(element, picture, context!, shares[turn++ % shares.length]); text = await decode(picture, context!); } catch { text = null; }
          if (stopped) return;
          if (text) {
            const code = callbacks.current.read(text);
            if (code) { stop(); callbacks.current.onCode(code); return; }
            setStatus(callbacks.current.wrong);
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
    const WatcherType = (window as unknown as { CloseWatcher?: WatcherClass }).CloseWatcher, watcher = WatcherType ? new WatcherType() : null;
    if (watcher) watcher.onclose = () => callbacks.current.onClose();
    const close = () => callbacks.current.onClose();
    closeOpen = close;
    return () => {
      watcher?.destroy();
      if (closeOpen === close) closeOpen = null;
      document.removeEventListener('keydown', keys);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(<div className="card-scanner" role="dialog" aria-modal="true" aria-label={props.label}>
    <div className="card-scanner-view">
      <video ref={video} muted playsInline autoPlay />
      <div className="card-scanner-target" aria-hidden="true" />
    </div>
    <p role="status">{status}</p>
    <button ref={closeButton} type="button" className="secondary" onClick={() => callbacks.current.onClose()}>Close camera</button>
  </div>, document.body);
}
