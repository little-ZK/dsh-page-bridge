// 自更新：从 GitHub 拉取 main 分支最新代码，覆盖当前解压目录（保留 data/ 与 .git/）。
// 零依赖：zip 解析用 Node 自带的 zlib。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import https from 'node:https';
import tls from 'node:tls';

export const REPO = 'little-ZK/dsh-page-bridge';
export const BRANCH = 'main';

const RAW_PKG = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/package.json`;
const ZIP_URL = `https://codeload.github.com/${REPO}/zip/refs/heads/${BRANCH}`;

// 不覆盖的目录/文件（运行期数据、仓库元数据、本地构建产物）
const SKIP_PREFIX = ['data/', '.git/', 'node_modules/', 'dist/', 'tools/preview/'];

export function compareVersion(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// 解析 zip 中央目录（GitHub 的 archive zip：deflate 或 store）
export function parseZip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  for (const e of entries) {
    const lo = e.localOff;
    if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('zip 本地头损坏：' + e.name);
    const nl = buf.readUInt16LE(lo + 26);
    const el = buf.readUInt16LE(lo + 28);
    const start = lo + 30 + nl + el;
    const comp = buf.subarray(start, start + e.compSize);
    if (e.method === 0) e.data = comp;
    else if (e.method === 8) e.data = zlib.inflateRawSync(comp);
    else throw new Error('不支持的 zip 压缩方式：' + e.method);
  }
  return entries;
}

// 用系统 CA 的 https 下载（Node 自带的 fetch 在部分 Windows 上缺中间证书会 UNABLE_TO_VERIFY_LEAF_SIGNATURE）
function systemCa() {
  try { return typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : undefined; } catch { return undefined; }
}

function httpGetBuffer(url, timeoutMs = 30000, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) { reject(new Error('重定向过多')); return; }
    const ca = systemCa();
    const req = https.get(url, {
      headers: { 'user-agent': 'dsh-page-bridge-updater', accept: '*/*' },
      ...(ca && ca.length ? { ca } : {}),
      timeout: timeoutMs,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        httpGetBuffer(new URL(res.headers.location, url).toString(), timeoutMs, redirects + 1).then(resolve, reject);
        return;
      }
      if (code !== 200) { res.resume(); reject(new Error('HTTP ' + code + '：' + url)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

export async function fetchLatestVersion() {
  const buf = await httpGetBuffer(RAW_PKG);
  let pkg;
  try { pkg = JSON.parse(buf.toString('utf8')); } catch { throw new Error('远端 package.json 不是合法 JSON'); }
  if (!pkg || !pkg.version) throw new Error('远端 package.json 缺少 version 字段');
  return String(pkg.version);
}

/**
 * 检查并更新。返回：
 *   { updated:false, version, remote }           已是最新
 *   { updated:true, from, to, files, skipped }   已覆盖
 */
export async function selfUpdate({ rootDir, force = false } = {}) {
  if (!rootDir) throw new Error('缺少 rootDir');
  const localPkgPath = path.join(rootDir, 'package.json');
  const localPkg = JSON.parse(fs.readFileSync(localPkgPath, 'utf8'));

  const remote = await fetchLatestVersion();
  if (!force && compareVersion(remote, localPkg.version) <= 0) {
    return { updated: false, version: localPkg.version, remote };
  }

  const buf = await httpGetBuffer(ZIP_URL, 60000);
  const entries = parseZip(buf);

  const rootAbs = path.resolve(rootDir);
  let files = 0;
  let skipped = 0;
  for (const e of entries) {
    if (!e.name || e.name.endsWith('/')) continue;
    // 去掉顶层目录（如 dsh-page-bridge-main/）
    const parts = e.name.split('/');
    const rel = parts.slice(1).join('/');
    if (!rel) { skipped++; continue; }
    const relPosix = rel.replace(/\\/g, '/');
    if (SKIP_PREFIX.some((p) => relPosix.startsWith(p))) { skipped++; continue; }
    const dest = path.resolve(rootAbs, ...relPosix.split('/'));
    if (dest !== rootAbs && !dest.startsWith(rootAbs + path.sep)) { skipped++; continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.data);
    files++;
  }

  return { updated: true, from: localPkg.version, to: remote, files, skipped };
}
