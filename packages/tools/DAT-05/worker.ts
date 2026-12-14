import { flatten, type Options } from './logic.ts';

self.onmessage = ({ data }: MessageEvent<{ text: string; options: Options }>) => {
  self.postMessage(flatten(data.text, data.options));
};
