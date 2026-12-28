#!/usr/bin/env node
/**
 * 开源发布前自检（纯 Node 标准库，无外部依赖，CI 与本地均可直接运行）。
 *
 * 检查五类容易流出本机/内部信息或误导用户的内容：
 *  1. 私有标记：内部仓/知识库目录名、本机用户目录路径、未授权公开的个人邮箱。
 *  2. 代码注释里的「参考了哪个项目」：品牌名与参考/对齐/同一思路等语境在相邻注释行共现。
 *  3. 文档与包元数据一致性：Markdown 相对死链、已下线的 step/step-code 命令、`bin` 与 `dev` 入口。
 *  4. 提交信息：AI 协作署名 trailer 与私有标记（人类协作者署名不受影响）。
 *  5. CI workflow 与打包产物：Action 未固定 SHA、顶层写权限、高危 pull_request_target 用法；
 *     --tarball 解包检查 .tgz 内的 JS 与 source map 源码内容。
 *
 * 每次运行前先在内存里执行规则自测（该拦的样本必须拦、该放行的样本必须放行），
 * 防止规则退化后假装通过。规则变更后可用 --self-test 单独跑这组正反样本。
 *
 * 用法：
 *   node scripts/check-release.mjs                    # 检查已跟踪及未跟踪未忽略文件（含 workflows）与包元数据
 *   node scripts/check-release.mjs --staged           # 只查暂存区版本（pre-commit 用）
 *   node scripts/check-release.mjs --msg-file <path>  # 检查单条提交信息（commit-msg 用）
 *   node scripts/check-release.mjs --commits <base>   # 检查 <base>..HEAD 的提交信息
 *   node scripts/check-release.mjs --tarball <tgz>    # 解包检查 tarball 内的文件与 source map
 *   node scripts/check-release.mjs --self-test        # 只运行规则正反样本自测
 *
 * 退出码：0 通过；1 发现违规内容；2 用法错误或自检脚本自身故障（含规则自测失败）。
 * 注意：品牌词与私有标记在源码里刻意拆开/编码存放，避免本脚本自身被措辞审核扫出命中。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const BRANDS = 'S2ltaQ== Q2xhdWRl Q29kZXg= R2VtaW5p T3BlbkNvZGU= Q29waWxvdA== Q3Vyc29y V2luZHN1cmY= QWlkZXI= Q2xpbmU= SGVybWVz'
  .split(' ')
  .map((s) => Buffer.from(s, 'base64').toString('utf8'));

const REF_CONTEXT =
  /参[考照]|对照|对齐|对标|借鉴|照搬|模仿|同一(?:个)?思路|同[^。\n]{0,20}思路|受[^。\n]{0,20}启发|\b(?:follow|align|borrow|reference)\b[\s\w]{0,20}\b(?:from|to|with|the)\b/i;

// 私有标记（拼接构造，避免脚本自身命中字面量）
const PRIVATE_NEEDLES = [
  ['x-code', 'product-design'].join('-'),
  ['x-code', 'dev-scripts'].join('-'),
  ['pkm', 'hub'].join('-'),
  ['obsidian', 'projects'].join('_'),
  '参考资料' + '/',
  'targets' + '/COMPARISON',
  '前端设计' + '-pi版',
];
const USER_PATH_RE = /C:[\\/]Users[\\/](?!you\b|user\b|USERNAME\b)[A-Za-z0-9_.-]+/i;
const QQ_EMAIL = ['lixiuqixiaoke', 'qq.com'].join('@'); // 本人公开署名邮箱，允许出现
const PRIVATE_EMAIL_NEEDLES = [['nurhaida123', 'gmail.com'].join('@')]; // 私人邮箱仍拦

// 脱敏测试必须含原始私有样例才能验证脱敏效果，与主审核脚本保持一致豁免
const PRIVATE_TEST_ALLOWLIST = new Set(['tests/session/debugBundle.test.ts', 'tests/utils/redact.test.ts']);

const AI_TRAILER_RE = /^co-authored-by:\s*.*(?:claude|kimi|codex|gpt|openai|anthropic|moonshot|step@stepfun\.com).*$/gim;

const CODE_EXTS = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const WORKFLOW_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/;
const SKIP_FILES = /(?:^|\/)(?:pnpm-lock\.yaml|LICENSE)$|\.(?:png|jpe?g|gif|webp|ico|svg|woff2?|ttf|zip|gz|node|wasm|tgz)$/i;

function git(args, input) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: ROOT,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** 抽出代码注释，返回单条注释行及相邻两行拼接，供跨行语境匹配。 */
function commentUnits(src) {
  const lines = src.split('\n');
  const commentLines = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (inBlock) {
      const end = raw.indexOf('*/');
      commentLines.push({ line: i + 1, text: end >= 0 ? raw.slice(0, end) : raw });
      if (end >= 0) inBlock = false;
      continue;
    }
    const bs = raw.indexOf('/*');
    const ls = raw.indexOf('//');
    if (bs >= 0 && (ls < 0 || bs < ls)) {
      const end = raw.indexOf('*/', bs + 2);
      if (end >= 0) commentLines.push({ line: i + 1, text: raw.slice(bs + 2, end) });
      else {
        commentLines.push({ line: i + 1, text: raw.slice(bs + 2) });
        inBlock = true;
      }
    } else if (ls >= 0) {
      const before = raw.slice(0, ls);
      if ((before.match(/["'`]/g) || []).length % 2 === 0) {
        commentLines.push({ line: i + 1, text: raw.slice(ls + 2) });
      }
    }
  }
  const units = [];
  for (let i = 0; i < commentLines.length; i++) {
    const cur = commentLines[i];
    units.push({ line: cur.line, text: cur.text });
    const next = commentLines[i + 1];
    if (next && next.line === cur.line + 1) {
      units.push({ line: cur.line, text: `${cur.text}\n${next.text}` });
    }
  }
  return units;
}

function checkPrivateMarkers(rel, src, issues) {
  const norm = rel.replace(/^package\//, '');
  if (PRIVATE_TEST_ALLOWLIST.has(norm) || norm.endsWith('utils/redact.js')) return;
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    for (const needle of PRIVATE_NEEDLES) {
      if (text.includes(needle)) issues.push(`${rel}:${i + 1} 含内部私有标记（长度 ${needle.length}）`);
    }
    if (USER_PATH_RE.test(text)) issues.push(`${rel}:${i + 1} 含本机用户目录绝对路径`);
    for (const email of PRIVATE_EMAIL_NEEDLES) {
      if (text.includes(email)) issues.push(`${rel}:${i + 1} 含未授权公开的个人邮箱`);
    }
  }
}

function checkReferenceComments(rel, src, issues) {
  const seen = new Set();
  for (const unit of commentUnits(src)) {
    const plain = unit.text.replace(/https?:\/\/\S+/g, '');
    if (!REF_CONTEXT.test(plain)) continue;
    for (const b of BRANDS) {
      const key = `${unit.line}:${b}`;
      if (seen.has(key)) continue;
      if (new RegExp(`\\b${b}\\b`, 'i').test(plain)) {
        seen.add(key);
        issues.push(`${rel}:${unit.line} 注释含「参考/对齐外部项目」表述（品牌 ${b}）`);
      }
    }
  }
}

function checkDocLinks(rel, src, issues) {
  // 去掉围栏代码块，避免示例中的伪链接误报
  const body = src.replace(/```[\s\S]*?```/g, '');
  const re = /\[[^\]]*\]\(([^)\s#]+)(?:#[^)]*)?\)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const url = m[1];
    if (/^(?:https?:|mailto:|data:)/i.test(url) || url === '网址') continue;
    const abs = resolve(ROOT, dirname(rel), decodeURIComponent(url));
    if (!existsSync(abs)) {
      const line = body.slice(0, m.index).split('\n').length;
      issues.push(`${rel}:${line} 相对链接目标不存在：${url}`);
    }
  }
}

function checkDocCommands(rel, src, issues) {
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.includes('旧版') || ln.includes('Legacy')) continue;
    if (/(?<![\w/.-])step-code\s+--/.test(ln) || /(?<![\w/.-])step\s+-[a-zA-Z]/.test(ln)) {
      issues.push(`${rel}:${i + 1} 仍在示例中使用已下线的 step / step-code 命令`);
    }
  }
}

function checkWorkflowText(rel, text, issues) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/^\s*#/.test(ln)) continue;
    const m = ln.match(/\buses:\s*([^\s#]+)/);
    if (m) {
      const u = m[1];
      if (u.startsWith('./')) continue;
      if (u.startsWith('docker://')) {
        if (!/sha256:[0-9a-f]{64}$/.test(u)) issues.push(`${rel}:${i + 1} Docker Action 未固定 digest：${u}`);
      } else if (!/@[0-9a-f]{40}$/i.test(u)) {
        issues.push(`${rel}:${i + 1} Action 未固定到 40 位 commit SHA：${u}`);
      }
    }
  }

  // 顶层 permissions 块检查（job 级写权限允许，顶层只读）
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^permissions:\s*(.*)$/);
    if (!m) continue;
    const inline = m[1].trim();
    let block = inline;
    if (!inline || inline === '|') {
      for (let j = i + 1; j < lines.length && !/^[A-Za-z_]/.test(lines[j]); j++) block += `\n${lines[j]}`;
    }
    if (/write-all|:\s*write\b/.test(block)) {
      issues.push(`${rel}:${i + 1} 顶层 permissions 开放写权限，应改为 contents: read 并下沉到需要的 job`);
    }
  }

  if (/pull_request_target\b/.test(text)) {
    if (/uses:\s*[^\s#]*actions\/checkout[\s\S]*?ref:\s*[^\n]*(?:pull_request\.head|refs\/pull\/)/.test(text)) {
      issues.push(`${rel} pull_request_target 下 checkout 了不可信 PR head，存在代码注入风险`);
    }
    const runLines = lines.filter((l) => /\brun:/.test(l)).join('\n');
    if (/\$\{\{\s*github\.event\.(?:pull_request\.(?:title|body)|issue\.(?:title|body))/.test(runLines)) {
      issues.push(`${rel} run 脚本直接插值 PR/Issue 标题或正文，存在命令注入风险（应改用 env 变量）`);
    }
  }
}

function checkPackageMeta(issues) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const bad of ['step', 'step-code', 'step-community']) {
    if (pkg.bin && bad in pkg.bin) issues.push(`package.json bin 仍暴露已下线的 ${bad} 命令`);
  }
  if (!pkg.bin || pkg.bin['x-code'] !== 'dist/main.js') issues.push('package.json bin 缺少 x-code → dist/main.js');
  if (pkg.scripts && typeof pkg.scripts.dev === 'string') {
    const m = pkg.scripts.dev.match(/src\/[^\s]+\.tsx?/);
    if (m && !existsSync(join(ROOT, m[0]))) issues.push(`package.json dev 脚本入口不存在：${m[0]}`);
  }
}

function checkCommitMessage(msg, label, issues) {
  for (const m of msg.matchAll(AI_TRAILER_RE)) {
    issues.push(`${label} 含 AI 协作署名 trailer（${m[0].slice(0, 60)}）`);
  }
  for (const needle of PRIVATE_NEEDLES) {
    if (msg.includes(needle)) issues.push(`${label} 提交信息含内部私有标记`);
  }
  if (USER_PATH_RE.test(msg)) issues.push(`${label} 提交信息含本机用户目录路径`);
}

/** 解析 ustar/gzip tarball 缓冲（只处理常规文件项），返回 [{name, data}] */
function unpackTarGz(buf) {
  const raw = gunzipSync(buf);
  const out = [];
  let off = 0;
  while (off + 512 <= raw.length) {
    const head = raw.subarray(off, off + 512);
    if (head.every((b) => b === 0)) break;
    const name = head.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = head.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeStr = head.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeStr || '0', 8) || 0;
    const type = String.fromCharCode(head[156] || 48);
    const fullName = prefix ? `${prefix}/${name}` : name;
    off += 512;
    const blocks = Math.ceil(size / 512) * 512;
    if ((type === '0' || type === '\0') && size > 0 && size <= 64 * 1024 * 1024) {
      out.push({ name: fullName, data: raw.subarray(off, off + size) });
    }
    off += blocks;
  }
  return out;
}

function checkTarballBuffer(buf, label, issues) {
  for (const entry of unpackTarGz(buf)) {
    if (SKIP_FILES.test(entry.name)) continue;
    if (entry.data.includes(0)) continue;
    const src = entry.data.toString('utf8');
    checkPrivateMarkers(entry.name, src, issues);
    if (entry.name.endsWith('.map')) {
      try {
        const map = JSON.parse(src);
        const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
        for (let i = 0; i < contents.length; i++) {
          if (typeof contents[i] !== 'string') continue;
          const origin = `${entry.name}->${map.sources?.[i] || i}`;
          checkPrivateMarkers(origin, contents[i], issues);
          checkReferenceComments(origin, contents[i], issues);
        }
      } catch {
        issues.push(`${label} 内 source map 无法解析：${entry.name}`);
      }
    } else if (/\.(?:js|mjs|cjs)$/i.test(entry.name)) {
      checkReferenceComments(entry.name, src, issues);
    }
  }
}

/** 构造一个最小 ustar 项缓冲，供自测使用 */
function tarEntryForTest(name, content) {
  const data = Buffer.from(content, 'utf8');
  const head = Buffer.alloc(512, 0);
  head.write(name, 0, Math.min(name.length, 100), 'utf8');
  head.write('0000644\0', 100, 8, 'utf8');
  head.write('0000000\0', 108, 8, 'utf8');
  head.write('0000000\0', 116, 8, 'utf8');
  head.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  head.write('00000000000\0', 136, 12, 'utf8');
  head.fill(' ', 148, 156);
  head[156] = 48; // '0'
  head.write('ustar\0', 257, 6, 'utf8');
  head.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (const b of head) sum += b;
  head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length, 0);
  return Buffer.concat([head, data, pad]);
}

/** 门禁自测：返回失败说明数组（空数组表示全部正反样本符合预期） */
function runSelfTests() {
  const failures = [];
  let total = 0;
  const check = (name, cond) => { total++; if (!cond) failures.push(name); };
  const hitsOf = (fn) => { const a = []; fn(a); return a; };
  const refHits = (code) => hitsOf((a) => checkReferenceComments('selftest.ts', code, a));
  const privHits = (txt) => hitsOf((a) => checkPrivateMarkers('selftest.ts', txt, a));

  const [bKimi, bClaude, , bGemini] = BRANDS;
  check('负样本：参考对齐注释必须命中', refHits(`// 对齐 ${bGemini} CLI`).length > 0);
  check('负样本：跨行参考归因必须命中', refHits(`// 参考了某实现的做法\n// 对齐 ${bKimi}`).length > 0);
  check('负样本：同一思路表述必须命中', refHits(`// 与 ${bClaude} 是同一思路`).length > 0);
  check('负样本：同款思路表述必须命中', refHits(`// ${bKimi} 同款思路`).length > 0);
  check('正样本：只描述协议格式放行', refHits(`// ${bClaude} 协议流式格式解析`).length === 0);
  check('正样本：启动外部 CLI 子进程放行', refHits('// 通过 spawn 启动外部 CLI 子进程并管理生命周期').length === 0);

  const pkm = ['pkm', 'hub'].join('-');
  check('负样本：私有仓名必须命中', privHits(`数据目录在 ${pkm}`).length > 0);
  check('负样本：真实用户名目录必须命中', privHits('C:\\Users\\someone-real\\proj').length > 0);
  check('正样本：通用 user 目录放行', privHits('C:\\Users\\user\\proj').length === 0);
  check('正样本：QQ 公开署名邮箱放行', privHits(`署名 ${QQ_EMAIL}`).length === 0);
  check('负样本：私人 gmail 必须命中', privHits(`邮箱 ${PRIVATE_EMAIL_NEEDLES[0]}`).length > 0);

  check('负样本：AI trailer 必须命中', hitsOf((a) => checkCommitMessage(`feat: x\n\nCo-authored-by: ${bClaude} <noreply@example.com>`, 'm', a)).length > 0);
  check('负样本：内部工具署名 trailer 必须命中', hitsOf((a) => checkCommitMessage('feat: x\n\nCo-authored-by: Step <step@stepfun.com>', 'm', a)).length > 0);
  check('正样本：真人 co-author 放行', hitsOf((a) => checkCommitMessage(`feat: x\n\nCo-authored-by: Peron <peron@example.com>\n${QQ_EMAIL}`, 'm', a)).length === 0);

  check('负样本：已下线 step 命令必须命中', hitsOf((a) => checkDocCommands('docs/a.md', '运行 `step -r abc`', a)).length > 0);
  check('正样本：x-code 命令放行', hitsOf((a) => checkDocCommands('docs/a.md', '运行 `x-code -r abc`', a)).length === 0);

  const wf = (t) => hitsOf((a) => checkWorkflowText('.github/workflows/x.yml', t, a));
  check('负样本：Action 用可变标签必须命中', wf('jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n').length > 0);
  check('正样本：Action 固定 40 位 SHA 放行', wf(`jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${'a'.repeat(40)} # v4\n`).length === 0);
  check('正样本：本地复合 Action 放行', wf('jobs:\n  a:\n    steps:\n      - uses: ./.github/actions/setup\n').length === 0);
  check('负样本：顶层 contents: write 必须命中', wf('permissions:\n  contents: write\njobs: {}\n').length > 0);
  check('正样本：顶层 contents: read 放行', wf('permissions:\n  contents: read\njobs: {}\n').length === 0);
  check('负样本：pull_request_target 检出 PR head 必须命中', wf('on: pull_request_target\nsteps:\n  - uses: actions/checkout@' + 'a'.repeat(40) + '\n    with:\n      ref: ${{ github.event.pull_request.head.sha }}\n').length > 0);
  check('正样本：pull_request_target 不检出代码放行', wf('on: pull_request_target\njobs:\n  a:\n    steps:\n      - uses: actions/labeler@' + 'a'.repeat(40) + '\n').length === 0);

  const cleanTar = gzipSync(Buffer.concat([tarEntryForTest('package/dist/a.js', '// 普通注释\nexport const a = 1;\n'), Buffer.alloc(1024)]));
  const dirtyTar = gzipSync(Buffer.concat([tarEntryForTest('package/dist/b.js', `// ${pkm}\nexport const b = 2;\n`), Buffer.alloc(1024)]));
  check('正样本：干净 tarball 放行', hitsOf((a) => checkTarballBuffer(cleanTar, 't', a)).length === 0);
  check('负样本：tarball 内私有标记必须命中', hitsOf((a) => checkTarballBuffer(dirtyTar, 't', a)).length > 0);
  const dirtyMapTar = gzipSync(Buffer.concat([
    tarEntryForTest('package/dist/c.js.map', JSON.stringify({ sources: ['../src/c.ts'], sourcesContent: [`// 对齐 ${bGemini} CLI\n`] })),
    Buffer.alloc(1024),
  ]));
  check('负样本：source map sourcesContent 内参考注释必须命中', hitsOf((a) => checkTarballBuffer(dirtyMapTar, 't', a)).length > 0);

  return { failures, total };
}

function failAndExit(issues, okMsg) {
  if (issues.length) {
    console.error(`✗ 发现 ${issues.length} 处问题：`);
    for (const s of issues.slice(0, 50)) console.error(`  - ${s}`);
    if (issues.length > 50) console.error(`  ... 其余 ${issues.length - 50} 处省略`);
    process.exit(1);
  }
  console.log(okMsg);
}

function main() {
  const argv = process.argv.slice(2);
  const { failures: selfTestFailures, total: selfTestTotal } = runSelfTests();
  if (selfTestFailures.length) {
    console.error('✗ 发布自检脚本自身的规则自测未通过（门禁故障，不执行内容判定）：');
    for (const s of selfTestFailures) console.error(`  - ${s}`);
    process.exit(2);
  }
  if (argv.includes('--self-test')) {
    console.log('✓ 规则自测通过（正样本放行与负样本拦截共 ' + selfTestTotal + ' 项全部符合预期）');
    return;
  }

  const issues = [];
  const tarIdx = argv.indexOf('--tarball');
  if (tarIdx >= 0) {
    const file = argv[tarIdx + 1];
    if (!file) {
      console.error('--tarball 需要 .tgz 文件路径');
      process.exit(2);
    }
    if (!existsSync(file)) {
      console.error(`--tarball 文件不存在：${file}`);
      process.exit(2);
    }
    checkTarballBuffer(readFileSync(file), file, issues);
    failAndExit(issues, `✓ tarball 解包检查通过：${file}`);
    return;
  }

  const msgIdx = argv.indexOf('--msg-file');
  if (msgIdx >= 0) {
    const file = argv[msgIdx + 1];
    if (!file) {
      console.error('--msg-file 需要文件路径');
      process.exit(2);
    }
    checkCommitMessage(readFileSync(file, 'utf8'), file, issues);
    failAndExit(issues, '✓ 提交信息合规检查通过');
    return;
  }

  const rangeIdx = argv.indexOf('--commits');
  if (rangeIdx >= 0) {
    const base = argv[rangeIdx + 1];
    if (!base) {
      console.error('--commits 需要 <base> 提交范围');
      process.exit(2);
    }
    const revs = git(['rev-list', `${base}..HEAD`]).trim().split('\n').filter(Boolean);
    for (const sha of revs) {
      checkCommitMessage(git(['log', '-1', '--format=%B', sha]), sha.slice(0, 8), issues);
    }
    failAndExit(issues, `✓ 提交范围合规检查通过（${revs.length} 条提交信息）`);
    return;
  }

  const staged = argv.includes('--staged');
  // Unstaged renames appear as a missing tracked path plus a new untracked path.
  const deleted = new Set(staged ? [] : git(['ls-files', '--deleted', '-z']).split('\0'));
  const files = staged
    ? git(['diff', '--cached', '--name-only', '--diff-filter=ACM']).trim().split('\n').filter(Boolean)
    : git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(path => path && !deleted.has(path));

  for (const rel of files) {
    if (SKIP_FILES.test(rel)) continue;
    let src;
    try {
      src = staged ? git(['show', `:${rel}`]) : readFileSync(join(ROOT, rel), 'utf8');
    } catch {
      issues.push(`${rel} 无法读取内容进行审核`);
      continue;
    }
    if (src.includes(String.fromCharCode(0))) continue;
    checkPrivateMarkers(rel, src, issues);
    if (CODE_EXTS.test(rel)) checkReferenceComments(rel, src, issues);
    if (WORKFLOW_RE.test(rel)) checkWorkflowText(rel, src, issues);
    if (rel.endsWith('.md')) {
      checkDocLinks(rel, src, issues);
      if (rel.startsWith('docs/')) checkDocCommands(rel, src, issues);
    }
  }

  if (!staged) checkPackageMeta(issues);

  failAndExit(issues, `✓ 开源发布前检查通过（${staged ? '暂存区' : '工作区已跟踪及未忽略文件'} ${files.length} 个文件，规则自测、包元数据、workflow 与文档链接已核）`);
}

main();
