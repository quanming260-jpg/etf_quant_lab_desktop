#!/usr/bin/env node
// 桌面安装包防泄漏扫描（构建后 / 解包后）：递归扫描前端产物、PyInstaller onedir、.app（可选 .dmg 挂载目录），
// 检查文件类型白名单、符号链接越界、禁用路径/个人路径/密钥/父项目引用/未授权 ETF 代码/.map，并解包扫描 PyInstaller
// 归档（CArchive TOC + PYZ 字节码常量）。未知文件类型或无法解包的归档一律阻断报错。
//
// 用法：
//   node scripts/desktop/scan_desktop_bundle.mjs [--edition public|friends] [--root <dir>]... [--out <report.json>] [--no-inventory]
// 默认扫描根（存在的）：dist-desktop、src-tauri/binaries/etf-sidecar-dist、src-tauri/target/release/bundle/macos/*.app
// --edition public 时额外校验：前端/安装包/PyInstaller 归档（含首方模块字节码常量与模块名）中 0 出现 S1/S2/S3 私有规则与同步模块，
// 且必须存在公开教学示例 DEMO_MA（防止误扫 friends 产物）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LAB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 审定的四个预设 + 引擎合成元数据 18 只（engine/market_data.py ETF_META）
const ENGINE_CODES = [
  '510300', '510500', '159915', '588000', '512100', '512480', '512800', '512880', '512660',
  '512010', '512170', '512400', '159928', '515790', '518880', '511010', '513100', '513180',
];
// 公开演示/导入示例的合成占位代码（src/lib/demoData.ts，固定 8 只为纯程序生成演示数据，非真实行情）
const DEMO_SYNTHETIC_CODES = ['510300', '510500', '159915', '518880', '513100', '513500', '512480', '159928'];
const ALLOWED_CODES = new Set([...ENGINE_CODES, ...DEMO_SYNTHETIC_CODES]);
// 明确未授权 / 仅属旧本地研究范围的代码
const BANNED_CODES = ['159980', '513050', '513520', '513030', '159516', '515880', '372220', '429402', '388585'];
const CODE_RX = /\b(?:51[0-8]\d{3}|56[0-3]\d{3}|588\d{3}|159\d{3})\b/g;

// 与运行环境/研究快照相关的禁用字符串（文本与二进制均检查）
const PATH_LITERALS = [
  'storage/snapshot', 'local_only', 'qiaoquanming', '03_投资', 'etf_quant_lab/', 'briefs/',
  'ETF_Quant_Lab_离线设计样稿', 'BUGFIX_REPORT', 'DEV_PROGRESS', 'input_manifest.json', 'record_manifest',
  'verify_r2', 'research/S2', 'research/S3', 'daily_E2_clean', 'orders_E2_clean', 'closed_E2_clean',
  'data_supp', 'verified_corp_actions', 'S2-v2.3.1', 'src-tauri/target', 'node_modules/',
  '127.0.0.1:8710', '127.0.0.1:8711', '127.0.0.1:8712', 'localhost:8710', 'localhost:8712',
];
// 仅文本资产检查的密钥/映射特征
const TEXT_PATTERNS = [
  { name: '私钥 PEM 标记', rx: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: 'AWS Access Key', rx: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub Token', rx: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'OpenAI 风格密钥', rx: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: '疑似硬编码 api_key', rx: /api[_-]?key\s*[:=]\s*['"`][A-Za-z0-9_\-]{12,}['"`]/i },
  { name: 'Bearer 令牌', rx: /\bBearer\s+[A-Za-z0-9._-]{24,}/ },
  { name: 'sourceMappingURL', rx: /sourceMappingURL=/ },
];
const TEXT_LITERALS = ['api_key', 'API_KEY'];
// 公开隔离版（--edition public）额外禁用标识：S1/S2/S3 私有策略规则/名称与好友版同步模块/界面文案。
// 仅对首方产物（前端 dist-desktop、tauri 主程序、etf-sidecar 可执行文件与首方归档模块）检查，不扫描 _internal 第三方运行时。
const PUBLIC_LITERALS = [
  'S1Strategy', 'S2Strategy', 'S3AStrategy', 'S3DStrategy',
  's1_main_on', 's1_growth_on', 's1_defense', 's1_trend_off', 's1_month_rebalance',
  'ma60_exit', 'rank_exit', 'rank_entry', 's3a_tier', 's3a_weak_rebound_probe',
  's3d_ma20_exit', 's3d_trailing_stop', 's3d_industry_momentum', 's3d_rebound_probe', 's3d_check_exit',
  '稳健月调', '动量波段', '分档趋势', '行业波段',
  'strategy_sync', 'SyncManager', 'synced_strategies', 'synced_index', 'desktop_sync_', 'SyncModal',
  '云同步', '私有仓策略', '信任并同步到本地', 'Fine-grained', 'Contents: Read-only',
];
const PUBLIC_FORBIDDEN_MODULES = [
  'engine.strategy_sync', 'engine.presets_public', 'engine.edition_features_public',
  'strategy_sync', 'presets_public', 'edition_features_public',
];
const PUBLIC_FORBIDDEN_PATH_TOKENS = ['strategy_sync', 'presets_public', 'edition_features_public', 'syncmodal'];
let publicDemoSeen = false;
const isInternalThirdParty = (rel) => /(^|[\\/])_internal[\\/]/.test(String(rel));

// 官方第三方 wheel 构建路径中出现的 CI 构建用户名（非个人路径）
const CI_BUILD_USERS = ['runner', 'agent', 'vsts', 'ec2-user', 'circleci', 'travis', 'builder', 'conda', 'jenkins', 'runneradmin', 'admin'];
// 官方 python.org / python-build-standalone 发布物自带的构建机路径（属官方 Python 标准库 lib-dynload，不含任何本机个人路径）
const OFFICIAL_PYTHON_BUILD_PATHS = [/^\/Users\/nad\//];
function isCiUsersPath(tail) {
  if (OFFICIAL_PYTHON_BUILD_PATHS.some((rx) => rx.test(tail))) return true;
  const m = /^\/Users\/([A-Za-z0-9._-]+)(\/|$)/.exec(tail);
  return !!m && CI_BUILD_USERS.includes(m[1]);
}

const FORBIDDEN_EXT = new Set([
  '.map', '.log', '.sqlite', '.sqlite3', '.db', '.duckdb', '.parquet', '.orc', '.feather', '.csv', '.tsv',
  '.env', '.har', '.pkl', '.pickle', '.ts', '.tsx', '.jsx', '.swift', '.go', '.rs',
]);
const FORBIDDEN_NAMES = new Set(['.ds_store', '.env', '.env.local', '.netrc', 'id_rsa', 'id_ed25519', 'credentials']);
const TEXT_EXT = new Set([
  '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.json', '.txt', '.md', '.py', '.toml', '.cfg', '.ini',
  '.yaml', '.yml', '.rst', '.xml', '.plist', '.tpl', '.xsl', '.typed', '.rng', '.cmake', '.h', '.hpp', '.cc',
  '.c', '.pxd', '.pxi', '.pyx', '.pem', '.in', '.conf', '.sh', '.bat', '.ps1', '.gitignore', '.json5',
  '.tab', '.zi',
]);
const BINARY_EXT = new Set([
  '.pyc', '.pyd', '.so', '.dylib', '.dll', '.exe', '.zip', '.png', '.icns', '.ico', '.jpg', '.jpeg', '.gif',
  '.lib', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.wasm', '.toc', '.bin', '.dat', '.car', '.pak',
]);
const EXTENSIONLESS_NAMES = /^(?:licen[cs]e|copying|notice|authors|metadata|wheel|record|installer|requested|pkg-info|sources\.txt|coderesources|toc|etf-sidecar(?:\.exe)?|python3\.\d+|.*\.dist-info)$/i;

function parseArgs(argv) {
  const args = { roots: [], out: null, inventory: true, edition: 'friends' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.roots.push(path.resolve(argv[++i]));
    else if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--edition') args.edition = String(argv[++i] || '').toLowerCase();
    else if (a.startsWith('--edition=')) args.edition = a.slice('--edition='.length).toLowerCase();
    else if (a === '--no-inventory') args.inventory = false;
    else if (a === '--help' || a === '-h') {
      console.log('用法：node scripts/desktop/scan_desktop_bundle.mjs [--edition public|friends] [--root <dir>]... [--out <report.json>] [--no-inventory]');
      process.exit(0);
    } else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  if (!['public', 'friends'].includes(args.edition)) {
    console.error(`未知 edition：${args.edition}（仅支持 public / friends）`);
    process.exit(2);
  }
  return args;
}

function defaultRoots() {
  const roots = [];
  const dd = path.join(LAB, 'dist-desktop');
  if (fs.existsSync(dd)) roots.push(dd);
  const sd = path.join(LAB, 'src-tauri', 'binaries', 'etf-sidecar-dist');
  if (fs.existsSync(sd)) roots.push(sd);
  const macDir = path.join(LAB, 'src-tauri', 'target', 'release', 'bundle', 'macos');
  if (fs.existsSync(macDir)) {
    for (const name of fs.readdirSync(macDir)) {
      if (name.endsWith('.app')) roots.push(path.join(macDir, name));
    }
  }
  return roots;
}

function verifyEngineCodes() {
  const f = path.join(LAB, 'engine', 'market_data.py');
  if (!fs.existsSync(f)) return;
  const src = fs.readFileSync(f, 'utf8');
  const m = src.match(/ETF_META[^=]*=\s*\{([\s\S]*?)\n\}/);
  if (!m) return;
  const codes = new Set([...m[1].matchAll(/"(\d{6})"\s*:/g)].map((x) => x[1]));
  const missing = ENGINE_CODES.filter((c) => !codes.has(c));
  const extra = [...codes].filter((c) => !ENGINE_CODES.includes(c));
  if (missing.length || extra.length) {
    console.error(`[scan] 扫描器审定代码清单与 engine/market_data.py 不一致：missing=${missing.join(',')} extra=${extra.join(',')}`);
    process.exit(2);
  }
}

function sniff(buf) {
  // Windows PE/COFF（.exe / .dll / .pyd）：MZ 头 + e_lfanew 处 PE\0\0 签名
  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOff = buf.readUInt32LE(0x3c);
    if (peOff + 4 <= buf.length && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && buf[peOff + 2] === 0 && buf[peOff + 3] === 0) return 'pe';
  }
  if (buf.length >= 4) {
    const hex = buf.subarray(0, 4).toString('hex');
    if (['cffaedfe', 'feedfacf', 'cefaedfe', 'cafebabe', 'bebafeca'].includes(hex)) return 'macho';
    if (hex === '504b0304' || hex === '504b0506') return 'zip';
    if (hex === '89504e47') return 'png';
    if (hex === '00000100' || hex === '00000200') return 'ico';
  }
  if (buf.subarray(0, 4).toString('latin1') === 'icns') return 'icns';
  if (buf.subarray(0, 4).toString('latin1') === 'wOFF' || buf.subarray(0, 4).toString('latin1') === 'wOF2' || buf.subarray(0, 4).toString('latin1') === 'OTTO') return 'font';
  if (buf.length > 3 && buf[0] === 0xd8 && buf[1] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  // IANA TZif（tzdata / zoneinfo 无扩展名时区数据，Windows 打包 _internal\tzdata\zoneinfo\*）
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'TZif') return 'tzif';
  // ar 归档（.a / .lib，MSVC 导入库 / 静态库）
  if (buf.length >= 8 && buf.subarray(0, 8).toString('latin1') === '!<arch>\n') return 'ar';
  return null;
}

function looksLikeText(buf) {
  const n = Math.min(buf.length, 4096);
  if (n === 0) return true;
  let printable = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return false;
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128) printable++;
  }
  if (printable / n < 0.92) return false;
  const s = buf.subarray(0, Math.min(buf.length, 65536)).toString('utf8');
  return !s.includes('\ufffd');
}

function scanPublicAdditions(text, hits, rel) {
  if (text.includes('DEMO_MA')) publicDemoSeen = true;
  if (isInternalThirdParty(rel)) return;
  for (const lit of PUBLIC_LITERALS) {
    if (text.includes(lit)) hits.push({ file: rel, issue: `公开隔离版出现私有策略/同步标识：${lit}` });
  }
}

function scanTextAdditions(text, hits, rel, strictCodes, edition) {
  for (const p of TEXT_PATTERNS) {
    if (p.rx.test(text)) hits.push({ file: rel, issue: `含敏感特征：${p.name}` });
  }
  for (const lit of TEXT_LITERALS) {
    if (text.includes(lit)) hits.push({ file: rel, issue: `含禁用字符串：${lit}` });
  }
  if (edition === 'public') scanPublicAdditions(text, hits, rel);
  // tzdata（PyInstaller 打入的 IANA 时区数据库：zoneinfo/*.tab 等）是第三方数据，
  // 其中的坐标/数字（如 513030）会被误判为 ETF 代码，故跳过代码检查。
  const isTzdata = /(^|[\\/])tzdata[\\/]/.test(rel);
  if (strictCodes && !isTzdata) {
    CODE_RX.lastIndex = 0;
    let m;
    while ((m = CODE_RX.exec(text)) !== null) {
      if (!ALLOWED_CODES.has(m[0])) hits.push({ file: rel, issue: `未授权 ETF 代码：${m[0]}` });
    }
  }
  if (!isTzdata) {
    for (const code of BANNED_CODES) {
      if (text.includes(code)) hits.push({ file: rel, issue: `含未授权代码：${code}` });
    }
  }
}

// 二进制内出现的 /Users/<name>：允许官方 wheel 构建路径 /Users/runner/，其余视为个人路径泄漏
function scanUsersPathBinary(buf, rel, hits) {
  const needle = Buffer.from('/Users/', 'latin1');
  let from = 0;
  for (;;) {
    const idx = buf.indexOf(needle, from);
    if (idx < 0) break;
    const tail = buf.subarray(idx, Math.min(buf.length, idx + 60)).toString('latin1');
    if (!isCiUsersPath(tail)) {
      hits.push({ file: rel, issue: `二进制含个人路径：${tail.replace(/[^\x20-\x7e]/g, '.').slice(0, 32)}` });
      break;
    }
    from = idx + needle.length;
  }
}

function scanBinary(buf, rel, hits, edition) {
  for (const lit of PATH_LITERALS) {
    const idx = buf.indexOf(Buffer.from(lit, 'utf8'));
    if (idx >= 0) hits.push({ file: rel, issue: `含禁用字符串：${lit}` });
  }
  for (const code of BANNED_CODES) {
    if (buf.indexOf(Buffer.from(code, 'latin1')) >= 0) hits.push({ file: rel, issue: `含未授权代码：${code}` });
  }
  if (edition === 'public' && !isInternalThirdParty(rel)) {
    if (buf.indexOf(Buffer.from('DEMO_MA', 'utf8')) >= 0) publicDemoSeen = true;
    for (const lit of PUBLIC_LITERALS) {
      if (buf.indexOf(Buffer.from(lit, 'utf8')) >= 0) hits.push({ file: rel, issue: `公开隔离版出现私有策略/同步标识：${lit}` });
    }
  }
  scanUsersPathBinary(buf, rel, hits);
}

function classifyAndScan(root, rel, full, hits, unknown, inventory, strictCodes, edition) {
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink()) {
    const raw = fs.readlinkSync(full);
    if (path.isAbsolute(raw)) {
      hits.push({ file: rel, issue: `绝对路径符号链接 → ${raw}` });
      return;
    }
    const resolved = path.resolve(path.dirname(full), raw);
    if (!resolved.startsWith(path.resolve(root) + path.sep)) {
      hits.push({ file: rel, issue: `越界符号链接 → ${raw}` });
      return;
    }
    inventory?.push({ path: rel, size: 0, symlink: raw });
    return;
  }
  if (!st.isFile()) return;
  const base = path.basename(full).toLowerCase();
  const ext = path.extname(base);
  if (FORBIDDEN_NAMES.has(base) || FORBIDDEN_EXT.has(ext)) {
    hits.push({ file: rel, issue: `禁止的文件类型/名称（${ext || base}）` });
    return;
  }
  if (edition === 'public') {
    const relLow = rel.split(path.sep).join('/').toLowerCase();
    for (const tok of PUBLIC_FORBIDDEN_PATH_TOKENS) {
      if (relLow.includes(tok)) hits.push({ file: rel, issue: `公开隔离版出现禁止的私有/同步文件：${tok}` });
    }
  }
  const buf = fs.readFileSync(full);
  let kind = null;
  if (TEXT_EXT.has(ext) || base === 'codresources' || base === 'codresources') kind = 'text';
  else if (BINARY_EXT.has(ext)) {
    const magic = sniff(buf);
    if (ext === '.pyc' || ext === '.zip') kind = 'binary';
    else if (magic || ext === '.bin' || ext === '.dat' || ext === '.toc') kind = 'binary';
    else if (looksLikeText(buf)) kind = 'text';
    else { unknown.push({ file: rel, issue: `二进制扩展名 ${ext} 但内容签名无法识别` }); return; }
  } else if (ext === '') {
    if (sniff(buf)) kind = 'binary';
    else if (EXTENSIONLESS_NAMES.test(path.basename(full)) || looksLikeText(buf)) kind = 'text';
    else { unknown.push({ file: rel, issue: '无扩展名文件无法识别内容类型' }); return; }
  } else {
    unknown.push({ file: rel, issue: `未知文件类型 ${ext}` });
    return;
  }
  if (ext === '.pem') {
    if (!rel.includes(`${path.sep}certifi${path.sep}`)) {
      hits.push({ file: rel, issue: '非白名单目录的 PEM 文件' });
    }
  }
  if (kind === 'text') {
    const text = buf.toString('utf8');
    for (const lit of PATH_LITERALS) if (text.includes(lit)) hits.push({ file: rel, issue: `含禁用字符串：${lit}` });
    if (text.includes('/Users/')) {
      // 文本中的 /Users/ 除官方 wheel 的 CI 构建用户路径外一律视为个人路径
      const re = /\/Users\/[A-Za-z0-9._-]+/g;
      let mu;
      while ((mu = re.exec(text)) !== null) {
        if (OFFICIAL_PYTHON_BUILD_PATHS.some((rx) => rx.test(mu[0]))) continue;
      const seg = /^\/Users\/([A-Za-z0-9._-]+)/.exec(mu[0]);
        if (!seg || !CI_BUILD_USERS.includes(seg[1])) {
          hits.push({ file: rel, issue: '含个人路径 /Users/' });
          break;
        }
      }
    }
    scanTextAdditions(text, hits, rel, strictCodes, edition);
  } else {
    scanBinary(buf, rel, hits, edition);
  }
  inventory?.push({
    path: rel,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  });
}

function scanPyInstallerArchive(exePath, relRoot, edition) {
  const helper = path.join(LAB, 'scripts', 'desktop', 'scan_pyinstaller_archive.py');
  const py = process.env.EQL_SCAN_PYTHON || (fs.existsSync(path.join(LAB, '.venv', 'bin', 'python')) ? path.join(LAB, '.venv', 'bin', 'python') : 'python3');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eql-scan-'));
  const cfgPath = path.join(tmpDir, 'scan_config.json');
  const cfg = {
    literals: [...PATH_LITERALS, '/Users/qiaoquanming', ...BANNED_CODES],
    regexes: ['-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----', 'sourceMappingURL='],
    codeRegex: CODE_RX.source,
    allowedCodes: [...ALLOWED_CODES],
    bannedCodes: BANNED_CODES,
    firstPartyPrefixes: ['engine', 'sidecar_main'],
  };
  if (edition === 'public') {
    cfg.forbiddenModules = PUBLIC_FORBIDDEN_MODULES;
    cfg.publicLiterals = PUBLIC_LITERALS;
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const r = spawnSync(py, [helper, exePath, cfgPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 300000 });
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  if (r.error) return { ok: false, error: `无法执行归档扫描：${r.error.message}` };
  let parsed = null;
  try { parsed = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* ignore */ }
  if (!parsed) return { ok: false, error: `归档扫描输出无法解析（exit=${r.status}）：${(r.stderr || r.stdout || '').slice(0, 300)}` };
  if (r.status !== 0 || !parsed.ok) return { ok: false, error: parsed.error || `归档扫描失败 exit=${r.status}` };
  return { ok: true, hitCount: parsed.hitCount, hits: parsed.hits, stats: parsed.stats, exe: relRoot };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const edition = args.edition;
  verifyEngineCodes();
  let roots = args.roots.length ? args.roots : defaultRoots();
  roots = roots.map((r) => path.resolve(r)).filter((r) => fs.existsSync(r));
  if (!roots.length) {
    console.error('未找到可扫描的目录：请先执行 npm run build:desktop / build_sidecar.py / tauri build，或使用 --root 指定');
    process.exit(2);
  }
  const hits = [];
  const unknown = [];
  const inventory = args.inventory ? [] : null;
  const archiveReports = [];
  let fileCount = 0;
  let byteCount = 0;
  for (const root of roots) {
    const rootStat = fs.statSync(root);
    const rootLabel = path.relative(LAB, root) || root;
    const exeCandidate = path.join(root, process.platform === 'win32' ? 'etf-sidecar.exe' : 'etf-sidecar');
    if (rootStat.isFile()) {
      hits.push({ file: rootLabel, issue: '扫描根必须是目录' });
      continue;
    }
    const rootIsFrontend = path.basename(root) === 'dist-desktop' || fs.existsSync(path.join(root, 'index.html')) && fs.existsSync(path.join(root, 'assets'));
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const rel = path.relative(root, full) || ent.name;
        if (ent.isDirectory()) {
          if (ent.name === '.git') { hits.push({ file: rel, issue: '禁止 .git 目录进入产物' }); continue; }
          stack.push(full);
        } else {
          fileCount++;
          try { byteCount += fs.lstatSync(full).size; } catch { /* ignore */ }
          classifyAndScan(root, rel, full, hits, unknown, inventory, rootIsFrontend, edition);
        }
      }
    }
    if (fs.existsSync(exeCandidate) && fs.statSync(exeCandidate).isFile()) {
      archiveReports.push(scanPyInstallerArchive(exeCandidate, rootLabel, edition));
    } else {
      // 在 .app 中定位 Resources/etf-sidecar-dist/etf-sidecar
      if (root.endsWith('.app')) {
        const alt = path.join(root, 'Contents', 'Resources', 'etf-sidecar-dist', 'etf-sidecar');
        if (fs.existsSync(alt)) archiveReports.push(scanPyInstallerArchive(alt, rootLabel, edition));
      }
    }
  }
  if (edition === 'public' && !publicDemoSeen) {
    hits.push({ file: '(public-edition)', issue: '公开隔离版扫描未发现 DEMO_MA 教学策略（疑似非 public 产物或构建配置错误）' });
  }
  for (const ar of archiveReports) {
    if (!ar.ok) hits.push({ file: ar.exe, issue: `PyInstaller 归档无法扫描：${ar.error}` });
    for (const h of ar.hits || []) hits.push({ file: `${ar.exe} [archive]`, issue: h });
  }
  const report = {
    scannedAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    edition,
    roots: roots.map((r) => path.relative(LAB, r) || r),
    totals: { files: fileCount, bytes: byteCount },
    archive: archiveReports.map((a) => ({ exe: a.exe, ok: a.ok, hitCount: a.hitCount ?? null, stats: a.stats ?? null, error: a.error || null })),
    hits,
    unknown,
    inventory,
  };
  const outPath = args.out || path.join(LAB, 'local_only', 'desktop_scan_report.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`桌面构建防泄漏扫描（EQL_EDITION=${edition}）：根目录 ${roots.length}，文件 ${fileCount}，${(byteCount / 1048576).toFixed(1)} MB，命中 ${hits.length}，未知文件 ${unknown.length}，归档 ${archiveReports.length}`);
  for (const a of archiveReports) {
    if (a.ok) console.log(`  归档 ${a.exe}: 模块 ${a.stats?.modules ?? '?'}，常量字符串 ${a.stats?.strings ?? '?'}，命中 ${a.hitCount}`);
    else console.log(`  归档 ${a.exe}: 失败 ${a.error}`);
  }
  for (const h of hits.slice(0, 30)) console.log(`  HIT ${h.file}: ${h.issue}`);
  for (const u of unknown.slice(0, 30)) console.log(`  UNKNOWN ${u.file}: ${u.issue}`);
  console.log(`报告：${path.relative(LAB, outPath)}`);
  if (hits.length || unknown.length) {
    console.error('桌面构建防泄漏扫描失败');
    process.exit(1);
  }
  console.log('桌面构建防泄漏扫描通过（0 命中 / 0 未知文件）');
}

main();
