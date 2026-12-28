import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
export async function run([verb, arg, ...extra], opts, { url, key, cwd }, apiJson, show, { noSecrets = (t) => t, hasSecret = () => false } = {}) {
  const call = (suffix = '', body) =>
    apiJson(url + '/artifacts' + suffix, {
      headers: { 'X-API-Key': key },
      method: body ? 'POST' : 'GET',
      body,
    });
  const output = (value) => console.log(show(JSON.stringify(value, null, 2)));
  const valid = (id) => /^[a-f0-9]{32}$/.test(id || '');
  if (extra.length) throw new Error('Too many arguments');
  if (verb === 'list' && !arg) return output(await call());
  if (verb === 'publish' && arg) {
    if (opts.id && !valid(opts.id)) throw new Error('Invalid artifact id');
    const filename = path.basename(arg);
    if (filename.startsWith('.') || /\.(?:env|key|pem|p12|jks)$/i.test(filename))
      throw new Error('Choose a public-facing file');
    if (noSecrets(filename, cwd) !== filename) throw new Error("This file's name contains one of the project's secrets. Rename it before publishing.");
    const stat = fs.lstatSync(arg);
    if (!stat.isFile() || stat.size > 8388608 || !stat.size)
      throw new Error('Choose a nonempty regular file up to 8 MiB');
    if (hasSecret(arg, cwd)) throw new Error("This file contains one of the project's secrets. Remove it before publishing.");
    const bytes = fs.readFileSync(arg);
    const text = bytes.toString('utf8');
    const payload =
      !/\.(pdf|jpeg|jpg|gif|png|webp|svg|pptx|docx|xlsx|odt|odp|ods|epub)$/i.test(filename) &&
      Buffer.from(text).equals(bytes) &&
      Buffer.byteLength(JSON.stringify(text)) <= Math.ceil((bytes.length * 4) / 3) + 2
        ? { content: text }
        : { content_base64: bytes.toString('base64') };
    const result = await call('', {
      filename,
      title: noSecrets(opts.title || filename, cwd),
      kind: opts.kind,
      id: opts.id,
      ...payload,
    });
    if (opts.json) return output(result);
    return console.log(
      show(
        'Published ' +
          JSON.stringify(result.title) +
          ' v' +
          result.version +
          ' (' +
          result.kind +
          ', ' +
          result.size +
          ' bytes) · artifact ' +
          result.id,
      ),
    );
  }
  if (!valid(arg)) throw new Error('Use artifacts list, publish <file>, show <id> or get <id>');
  if (verb === 'show') return output(await call('/' + arg));
  if (verb !== 'get') throw new Error('Unknown artifacts command');
  const version = opts.version ?? (await call('/' + arg)).latest;
  if (!/^[1-9]\d*$/.test(String(version))) throw new Error('Invalid version');
  const { meta, content, content_base64 } = await call('/' + arg + '/version/' + version);
  const data = content === undefined ? Buffer.from(content_base64, 'base64') : Buffer.from(content);
  if (createHash('sha256').update(data).digest('hex') !== meta.sha256)
    throw new Error('Download was incomplete');
  const dest =
    opts.out ||
    'artifact-' + arg + '-v' + version + '-' + path.basename(meta.filename).replace(/[^\w.-]/g, '_');
  fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 });
  console.log(show('Saved ' + dest));
}
