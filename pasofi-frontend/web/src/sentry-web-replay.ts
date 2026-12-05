import { init, makeFetchTransport, replayIntegration, type BrowserOptions } from '@sentry/browser';

type Settings = {
  dsn: string;
  environment: 'production' | 'qa';
  origin: string;
  canRecord: () => boolean;
};

const rrwebMetadata = 4;
const urlAttributes = new Set([
  'href', 'xlink:href', 'src', 'srcset', 'action', 'formaction', 'poster', 'cite', 'ping',
  'data', 'srcdoc', 'background', 'longdesc', 'manifest',
]);

// The SDK redaction hook covers custom events. rrweb's viewport metadata also
// records location.href and can serialize link destinations without masking.
function redactRecording(recording: string, pageUrl: string, segmentId: number) {
  const line = recording.indexOf('\n');
  if (line < 0) return;
  try {
    const frames: unknown = JSON.parse(recording.slice(line + 1));
    if (!Array.isArray(frames)) return;
    const redacted = frames.map(frame => {
      if (frame?.type !== rrwebMetadata) return frame;
      const { width, height } = frame.data;
      return { type: rrwebMetadata, timestamp: frame.timestamp, data: { width, height, href: pageUrl } };
    });
    const serialized = JSON.stringify(redacted, (key, value: unknown) => {
      if (key !== 'attributes' || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).filter(([name]) => !urlAttributes.has(name.toLowerCase())));
    });
    return JSON.stringify({ segment_id: segmentId }) + '\n' + serialized;
  } catch {
    // Fail closed if a future SDK sends a recording format we cannot scrub.
    return;
  }
}

function replayTransport({ canRecord, environment, origin }: Settings): NonNullable<BrowserOptions['transport']> {
  const pageUrl = origin + '/';
  return options => {
    const transport = makeFetchTransport(options);
    return {
      flush: transport.flush,
      send(envelope) {
        const [event, recording] = envelope[1];
        if (!canRecord() || envelope[1].length !== 2 || event?.[0].type !== 'replay_event' ||
            recording?.[0].type !== 'replay_recording' || typeof recording[1] !== 'string') return Promise.resolve({});
        const payload = event[1];
        if (!payload || typeof payload !== 'object' || !('replay_id' in payload)) return Promise.resolve({});
        const body = redactRecording(recording[1], pageUrl, payload.segment_id);
        if (!body) return Promise.resolve({});
        return transport.send([{ event_id: payload.event_id, sdk: envelope[0].sdk, sent_at: envelope[0].sent_at }, [
          [{ type: 'replay_event' }, {
            type: 'replay_event',
            event_id: payload.event_id,
            replay_id: payload.replay_id,
            replay_type: payload.replay_type,
            replay_start_timestamp: payload.replay_start_timestamp,
            segment_id: payload.segment_id,
            timestamp: payload.timestamp,
            platform: payload.platform,
            sdk: payload.sdk,
            environment,
            tags: { surface: 'storefront' },
            urls: [pageUrl],
            error_ids: [],
            trace_ids: [],
            segment_names: [],
          }],
          [{ type: 'replay_recording', length: new TextEncoder().encode(body).length }, body],
        ]]);
      },
    };
  };
}

export function startSentryWebReplay(settings: Settings) {
  const replay = replayIntegration({
    stickySession: false,
    maskAllText: true,
    maskAllInputs: true,
    blockAllMedia: true,
    block: ['iframe', 'canvas', 'input[type="hidden"]'],
    maskAttributes: ['title', 'placeholder', 'aria-label', 'aria-valuetext', 'alt', 'href', 'src', 'srcset', 'action'],
    networkCaptureBodies: false,
    networkDetailAllowUrls: [],
    slowClickTimeout: 0,
    useCompression: false,
    maxReplayDuration: 120_000,
    ...(settings.environment === 'qa' ? { minReplayDuration: 0, flushMinDelay: 500, flushMaxDelay: 1000 } : {}),
    // Drop network, console and click text; rrweb retains masked visual interactions.
    beforeAddRecordingEvent: event => settings.canRecord() && event.data.tag === 'options' ? event : null,
  });
  init({
    dsn: settings.dsn,
    environment: settings.environment,
    defaultIntegrations: false,
    integrations: [replay],
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    sendClientReports: false,
    transport: replayTransport(settings),
    transportOptions: { fetchOptions: { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' } },
  });
  replay.start();
  return () => { void replay.stop({ flush: false }).catch(() => {}); };
}
