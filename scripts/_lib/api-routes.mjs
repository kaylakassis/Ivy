// Finds the file under api/ that answers a URL path, the way the host does:
// "clients" -> clients.js or clients/index.js, and a folder or file named
// [name] matches any one segment and hands its value over as a parameter.
// Folders and files starting with "_" are never routes.
//
// Used by the load-test server and by the browser tests' local server, so
// both exercise the same handlers a deploy would.
import fs from 'node:fs';
import path from 'node:path';

export function createApiResolver(apiDir) {
  const dirCache = new Map();
  const ls = (d) => {
    if (!dirCache.has(d)) dirCache.set(d, fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => !e.name.startsWith('_') && !e.name.startsWith('.')) : []);
    return dirCache.get(d);
  };
  return function resolveApi(urlPath) {
    const segs = urlPath.replace(/^\/api\/?/, '').split('/').filter(Boolean);
    const params = {}; let dir = apiDir;
    for (let i = 0; i < segs.length; i++) {
      let seg;
      try { seg = decodeURIComponent(segs[i]); } catch { return null; }
      const last = i === segs.length - 1; const entries = ls(dir);
      const has = (n) => entries.find((e) => e.name === n);
      if (last) {
        if (has(`${seg}.js`)) return { file: path.join(dir, `${seg}.js`), params };
        if (has(seg)?.isDirectory() && ls(path.join(dir, seg)).find((e) => e.name === 'index.js')) return { file: path.join(dir, seg, 'index.js'), params };
        const dynFile = entries.find((e) => /^\[.+\]\.js$/.test(e.name));
        if (dynFile) { params[dynFile.name.slice(1, -4)] = seg; return { file: path.join(dir, dynFile.name), params }; }
        const dynDir = entries.find((e) => /^\[.+\]$/.test(e.name) && e.isDirectory() && ls(path.join(dir, e.name)).find((x) => x.name === 'index.js'));
        if (dynDir) { params[dynDir.name.slice(1, -1)] = seg; return { file: path.join(dir, dynDir.name, 'index.js'), params }; }
        return null;
      }
      if (has(seg)?.isDirectory()) { dir = path.join(dir, seg); continue; }
      const dynDir = entries.find((e) => /^\[.+\]$/.test(e.name) && e.isDirectory());
      if (dynDir) { params[dynDir.name.slice(1, -1)] = seg; dir = path.join(dir, dynDir.name); continue; }
      return null;
    }
    if (ls(dir).find((e) => e.name === 'index.js')) return { file: path.join(dir, 'index.js'), params };
    return null;
  };
}
