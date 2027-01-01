// The full run that looks for crashes, off the main thread so typing stays smooth.
import { analyze } from '../engine/simulation.js';

onmessage = ({ data }) => {
  const result = analyze(data.program);
  postMessage({ id: data.id, result }, [...result.frames.map(f => f.heights.buffer), ...(result.finished ? [result.finished.buffer] : [])]);
};
