/** Whether a video's sound can be taken as it plays. Apart from sound.ts so content.js can ask. */
interface Frame {
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  copyTo(to: Float32Array, o: { planeIndex: number; format: 'f32-planar' }): void;
  close(): void;
}
type Processor = new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<Frame> };
export const processor = () =>
  (globalThis as { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;

/** Chrome only, and never a protected video. */
export function canCapture(video: HTMLVideoElement): boolean {
  return Boolean(processor() && 'captureStream' in video && !video.mediaKeys);
}
