export const sampleArgs: string[];
export function comparePictures(bytes: Uint8Array): {
  samples: number;
  fps: number;
  black: { at_s: number; duration_s: number }[];
  matches: { from_s: number; at_s: number; duration_s: number }[];
};
