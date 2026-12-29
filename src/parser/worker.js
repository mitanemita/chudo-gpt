import { parseUpload } from './parse.js';

process.once('message', async ({ data, opts }) => {
  const result = await parseUpload(Buffer.from(data), opts);
  process.send(result, () => process.exit(0));
});
