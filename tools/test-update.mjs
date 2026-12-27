// 自更新自测：拉远端版本、下载 zip 解析、模拟旧版本覆盖（在临时副本上，不动本目录）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';
import { fetchLatestVersion, selfUpdate, compareVersion } from '../lib/updater.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const local = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const remote = await fetchLatestVersion();
console.log('local:', local, 'remote:', remote, 'compare:', compareVersion(remote, local));

// 造一个“旧版本”副本（不含 .git / data / node_modules / dist）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-upd-'));
const copy = path.join(tmp, 'dsh-page-bridge');
fs.cpSync(root, copy, {
  recursive: true,
  filter: (s) => !/[\\/](\.git|data|node_modules|dist)([\\/]|$)/.test(s),
});
const pkgPath = path.join(copy, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = '0.0.1';
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
fs.mkdirSync(path.join(copy, 'data'), { recursive: true });
fs.writeFileSync(path.join(copy, 'data', 'token.txt'), 'KEEP-ME', 'utf8');

const res = await selfUpdate({ rootDir: copy });
console.log('selfUpdate:', JSON.stringify(res));
assert.equal(res.updated, true, '模拟旧版本应触发更新');
assert.equal(res.to, remote);
assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, remote, 'package.json 应被覆盖成远端版本');
assert.equal(fs.readFileSync(path.join(copy, 'data', 'token.txt'), 'utf8'), 'KEEP-ME', 'data/ 不应被覆盖');
assert.ok(fs.existsSync(path.join(copy, 'extension', 'background.js')));

// 再点一次：应为已是最新
const again = await selfUpdate({ rootDir: copy });
assert.equal(again.updated, false);
console.log('up to date:', JSON.stringify(again));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('UPDATE TEST OK');
