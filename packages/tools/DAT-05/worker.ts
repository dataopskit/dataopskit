import { flatten, type Options } from './logic.ts';

self.onmessage = ({ data }: MessageEvent<{ text: string; options: Options; countOnly: boolean }>) => {
  self.postMessage(flatten(data.text, data.options, data.countOnly));
};
