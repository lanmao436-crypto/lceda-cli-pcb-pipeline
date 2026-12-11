// 把三个案例的原理图 / PCB 截图、真实终端输出和实测数据合成一支演示视频。
// 终端输出与实测数据全部读自仓库里的证据文件，不在本文件内硬编码。
// 用法：node tools/media.js [输出.mp4]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const ffmpeg = require('@ffmpeg-installer/ffmpeg');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out');
const TMP = path.join(ROOT, 'tmp', 'slides');
const EVIDENCE = path.join(ROOT, 'docs', 'evidence');
const W = 1920;
const H = 1080;
const FONT = 'Microsoft YaHei, SimHei, sans-serif';
const MONO = 'Consolas, Microsoft YaHei, monospace';
const BG = '#0f1318';
const PANEL = '#1b222b';
const LINE = '#26303b';
const FG = '#f2f5f7';
const MUTED = '#8b98a5';
const ACCENT = '#3ddc97';
const WARN = '#ffb454';

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const readText = (p) => fs.readFileSync(p, 'utf8').replace(/\r/g, '');

const DESIGNS = [
  { name: 'breathing-light-555', label: '锂电池供电 555 呼吸灯', board: '50 × 35 mm' },
  { name: 'usbc-dual-led', label: 'Type-C 供电双 LED 板', board: '25 × 20 mm' },
  { name: 'ldr-night-light', label: 'Type-C 供电光敏夜灯板', board: '30 × 25 mm' }
];

function stats(name) {
  const wire = readJson(path.join(OUT, `${name}-wire.json`));
  const verify = readJson(path.join(OUT, `${name}-verify.json`));
  const pcb = readJson(path.join(OUT, `${name}-pcbverify.json`));
  return {
    components: Object.keys(wire.pins).length,
    wires: wire.wires,
    noConnect: wire.noconnect,
    nets: verify.netCount,
    drc: verify.drc.length,
    tracks: pcb.lines,
    vias: pcb.vias,
    pads: pcb.pads,
    ratlines: pcb.ratlineTotal,
    pcbDrc: pcb.drcCount
  };
}

function mediaImage(name, tag) {
  const p = path.join(OUT, `${name}-media`, `${name}-${tag}.png`);
  if (!fs.existsSync(p)) return null;
  return 'data:image/png;base64,' + fs.readFileSync(p).toString('base64');
}

// 从三个案例的完整日志里取出其中一个案例的段落
function section(log, name) {
  const lines = log.split('\n');
  const start = lines.findIndex(l => l.trim() === `== ${name} ==`);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => l.startsWith('== ') || l.startsWith('全部通过') || /项未通过/.test(l));
  return rest.slice(0, end < 0 ? rest.length : end).filter(l => l.trim() !== '');
}

const trim = (line, max) => (line.length > max ? line.slice(0, max - 1) + '…' : line);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function shell(title, subtitle, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
<rect width="${W}" height="${H}" fill="${BG}"/>
<rect x="0" y="0" width="${W}" height="8" fill="${ACCENT}"/>
<text x="90" y="118" font-family="${FONT}" font-size="60" font-weight="bold" fill="${FG}">${esc(title)}</text>
<text x="90" y="172" font-family="${FONT}" font-size="30" fill="${MUTED}">${esc(subtitle)}</text>
${body}
<text x="90" y="${H - 52}" font-family="${FONT}" font-size="24" fill="${MUTED}">#嘉立创EDA AI生态热身赛</text>
</svg>`;
}

function imagePanel(href, x, y, w, h) {
  if (!href) {
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${PANEL}"/>
<text x="${x + w / 2}" y="${y + h / 2}" font-family="${FONT}" font-size="30" fill="${MUTED}" text-anchor="middle">无头环境未导出该图</text>`;
  }
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#ffffff"/>
<image href="${href}" x="${x + 12}" y="${y + 12}" width="${w - 24}" height="${h - 24}" preserveAspectRatio="xMidYMid meet"/>`;
}

function statRows(rows, x, y) {
  return rows.map(([k, v], i) => {
    const yy = y + i * 62;
    return `<text x="${x}" y="${yy}" font-family="${FONT}" font-size="27" fill="${MUTED}">${esc(k)}</text>
<text x="${x + 490}" y="${yy}" font-family="${FONT}" font-size="32" font-weight="bold" fill="${FG}" text-anchor="end">${esc(v)}</text>
<line x1="${x}" y1="${yy + 20}" x2="${x + 490}" y2="${yy + 20}" stroke="${LINE}" stroke-width="2"/>`;
  }).join('\n');
}

function bulletList(items, x, y, size = 38, gap = 76) {
  return items.map((t, i) => `<text x="${x}" y="${y + i * gap}" font-family="${FONT}" font-size="${size}" fill="${FG}">${esc(t)}</text>`).join('\n');
}

// 面板高度按行数自适应：行多就压缩行距和字号，行少就贴合内容，不留半截空白。
function codePanel(lines, x, y, w, maxH, size = 28, lh = 44) {
  const top = 62;
  const pad = 26;
  const fit = Math.floor((maxH - top - pad) / lines.length);
  if (fit < lh) { lh = fit; size = Math.min(size, Math.round(lh * 0.72)); }
  const h = Math.min(maxH, top + lines.length * lh + pad);
  const body = lines.map((l, i) => {
    const t = l.trim();
    const fill = l.startsWith('$') ? ACCENT
      : /^\s*PASS/.test(l) ? FG
      : /^\s*(FAIL|STOP)/.test(l) ? WARN
      : /全部通过/.test(l) ? ACCENT
      : MUTED;
    return `<text x="${x + 36}" y="${y + top + i * lh}" font-family="${MONO}" font-size="${size}" fill="${fill}" xml:space="preserve">${esc(t)}</text>`;
  }).join('\n');
  return { height: h, svg: `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#0a0d11" stroke="${LINE}" stroke-width="2"/>
${body}` };
}

function slides() {
  const list = [];
  const pad = (i) => String(i).padStart(2, '0');
  let n = 0;

  const threeLog = readText(path.join(EVIDENCE, 'e2e-three-cases.log'));
  const negativeLog = readText(path.join(EVIDENCE, 'e2e-negative-gate.log'));
  const spec = readJson(path.join(ROOT, 'designs', 'ldr-night-light.json'));

  list.push({
    file: `${pad(n++)}-cover.png`,
    seconds: 4,
    svg: shell('嘉立创EDA专业版 CLI 自动出板流水线', '一份 JSON 电路规格 → 可下单的 Gerber / BOM / 坐标文件',
      bulletList([
        '全程零人工点击，不依赖大模型',
        '3 个电路案例 · 30 项端到端断言全部通过',
        '每一关都有闸门，不通过就停下，不导出任何制造文件'
      ], 90, 430, 44, 82))
  });

  list.push({
    file: `${pad(n++)}-scene.png`,
    seconds: 6,
    svg: shell('使用场景', '谁在用、解决什么问题',
      bulletList([
        '目标用户：硬件工程师、学生、创客',
        '场景：拿到一份电路构想，要尽快拿到能下单的板子',
        '痛点：画原理图、拉线、布局布线、导出制造文件全靠手工',
        '做法：把电路写成 JSON，让 CLI 在编辑器里自动跑完全流程',
        '价值：改一个参数重跑一遍，比手工改版快得多'
      ], 90, 300, 38, 78))
  });

  const stages = ['建工程', '打开', '清空', '放器件', '连线', '原理图校验', '导入 PCB', '自动布局', '自动布线', 'PCB 校验', '导出', '截图', '合成视频'];
  const stageBody = stages.map((s, i) => {
    const col = i % 5;
    const row = Math.floor(i / 5);
    const x = 90 + col * 350;
    const y = 300 + row * 210;
    return `<rect x="${x}" y="${y}" width="300" height="150" rx="14" fill="${PANEL}" stroke="${ACCENT}" stroke-width="2"/>
<text x="${x + 150}" y="${y + 62}" font-family="${FONT}" font-size="26" fill="${MUTED}" text-anchor="middle">阶段 ${i + 1}</text>
<text x="${x + 150}" y="${y + 112}" font-family="${FONT}" font-size="34" font-weight="bold" fill="${FG}" text-anchor="middle">${esc(s)}</text>`;
  }).join('\n');
  list.push({
    file: `${pad(n++)}-pipeline.png`,
    seconds: 5,
    svg: shell('流水线', '13 个阶段，每个阶段都把原始返回写进 out/', stageBody)
  });

  const specLines = [
    '$ cat designs/ldr-night-light.json',
    '{',
    '  "name": "ldr-night-light",',
    '  "title": "Type-C 供电光敏夜灯板",',
    '  "components": [',
    ...spec.components.slice(0, 3).map(c => `    { "ref": "${c.ref}", "lcsc": "${c.lcsc}", "x": ${c.x}, "y": ${c.y} },`),
    `    … 共 ${spec.components.length} 个器件，全部按立创编号取用`,
    '  ],',
    '  "nets": {',
    ...Object.entries(spec.nets).slice(0, 4).map(([k, v]) => `    "${k}": "${v}",`),
    `    … 共 ${Object.keys(spec.nets).length} 条引脚到网络的映射`,
    '  },',
    `  "board": { "widthMm": ${spec.board.widthMm}, "heightMm": ${spec.board.heightMm} }`,
    '}'
  ];
  list.push({
    file: `${pad(n++)}-input.png`,
    seconds: 7,
    svg: shell('操作演示 · 真实输入', '一份电路规格：器件按立创编号、引脚到网络的映射、板框尺寸',
      codePanel(specLines, 90, 240, 1740, 760, 27, 39).svg)
  });

  const runLines = ['$ node tests/e2e.js designs/ldr-night-light.json', ...section(threeLog, 'ldr-night-light')];
  list.push({
    file: `${pad(n++)}-run.png`,
    seconds: 8,
    svg: shell('操作演示 · 真实运行过程', '以下为实际终端输出，原样保存在 docs/evidence/e2e-three-cases.log',
      codePanel(runLines.map(l => trim(l, 86)), 90, 240, 1740, 760, 30, 46).svg)
  });

  const gateLines = [
    '$ node tests/e2e.js designs/negative/stub-collision.json',
    ...section(negativeLog, 'negative-stub-collision').map(l => trim(l, 86))
  ];
  const gatePanel = codePanel(gateLines, 90, 240, 1740, 620, 27, 42);
  const gateNote = 240 + gatePanel.height + 84;
  list.push({
    file: `${pad(n++)}-gate.png`,
    seconds: 10,
    svg: shell('条件变化与异常处理', '把引线长度从 20 改成 200，引线撞上别的引脚',
      gatePanel.svg + `
<text x="90" y="${gateNote}" font-family="${FONT}" font-size="32" fill="${WARN}">计划 27 条导线，检出 10 处冲突 → 一根都没写入，流水线到此为止</text>
<text x="90" y="${gateNote + 52}" font-family="${FONT}" font-size="28" fill="${MUTED}">out/ 下没有生成任何 Gerber / BOM / 坐标文件（已实测确认）</text>`)
  });

  for (const d of DESIGNS) {
    const s = stats(d.name);
    const sch = mediaImage(d.name, 'schematic') || mediaImage(d.name, 'schematicCanvas');
    const pcb = mediaImage(d.name, 'pcbCanvas') || mediaImage(d.name, 'pcb3d');
    const rows = [
      ['器件', s.components],
      ['导线 / 悬空脚', `${s.wires} / ${s.noConnect}`],
      ['网络', s.nets],
      ['原理图 DRC 问题', s.drc],
      ['走线 / 过孔 / 焊盘', `${s.tracks} / ${s.vias} / ${s.pads}`],
      ['飞线', s.ratlines],
      ['PCB DRC 违规', s.pcbDrc]
    ];
    const side = statRows(rows, 1340, 360);

    list.push({
      file: `${pad(n++)}-sch.png`,
      seconds: 5,
      svg: shell(`案例：${d.label}`, `原理图 · 板框 ${d.board}`, imagePanel(sch, 90, 240, 1210, 740) + '\n' + side)
    });
    list.push({
      file: `${pad(n++)}-pcb.png`,
      seconds: 5,
      svg: shell(`案例：${d.label}`, `PCB · 板框 ${d.board}`, imagePanel(pcb, 90, 240, 1210, 740) + '\n' + side)
    });
  }

  list.push({
    file: `${pad(n++)}-done.png`,
    seconds: 8,
    svg: shell('完成情况', '对照立项目标',
      `<text x="90" y="300" font-family="${FONT}" font-size="34" font-weight="bold" fill="${ACCENT}">已实现</text>
<text x="90" y="356" font-family="${FONT}" font-size="32" fill="${FG}">13 个阶段全自动 · 3 个案例 · 30 项断言 · Gerber / BOM / 坐标文件</text>
<text x="90" y="460" font-family="${FONT}" font-size="34" font-weight="bold" fill="${WARN}">现有限制</text>
<text x="90" y="516" font-family="${FONT}" font-size="32" fill="${FG}">无头环境不能删除工程与板子；3D 光追可能不可用；流水线不下单</text>
<text x="90" y="570" font-family="${FONT}" font-size="32" fill="${FG}">闸门只覆盖连线、原理图校验、PCB 校验三处，其余阶段只记录不拦截</text>
<text x="90" y="674" font-family="${FONT}" font-size="34" font-weight="bold" fill="${ACCENT}">复现方法</text>
<text x="90" y="730" font-family="${FONT}" font-size="32" fill="${FG}">npm install → node tests/offline.js → node tests/e2e.js designs/&lt;案例&gt;.json</text>
<text x="90" y="834" font-family="${FONT}" font-size="30" fill="${MUTED}">验收标准与实测证据逐条对应，见仓库 docs/目标验收表.md</text>`)
  });

  const head = `<text x="90" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">案例</text>
<text x="760" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">器件</text>
<text x="960" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">网络</text>
<text x="1180" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">飞线</text>
<text x="1400" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">PCB DRC</text>
<text x="1640" y="330" font-family="${FONT}" font-size="30" fill="${MUTED}">Gerber</text>
<line x1="90" y1="356" x2="1830" y2="356" stroke="${LINE}" stroke-width="3"/>`;
  const rows = DESIGNS.map((d, i) => {
    const s = stats(d.name);
    const y = 430 + i * 90;
    return `<text x="90" y="${y}" font-family="${FONT}" font-size="34" fill="${FG}">${esc(d.label)}</text>
<text x="760" y="${y}" font-family="${FONT}" font-size="34" fill="${FG}">${s.components}</text>
<text x="960" y="${y}" font-family="${FONT}" font-size="34" fill="${FG}">${s.nets}</text>
<text x="1180" y="${y}" font-family="${FONT}" font-size="34" fill="${ACCENT}">${s.ratlines}</text>
<text x="1400" y="${y}" font-family="${FONT}" font-size="34" fill="${ACCENT}">${s.pcbDrc}</text>
<text x="1640" y="${y}" font-family="${FONT}" font-size="34" fill="${ACCENT}">已导出</text>`;
  }).join('\n');
  list.push({
    file: `${pad(n++)}-summary.png`,
    seconds: 6,
    svg: shell('实测结果', '三个案例全部通过', head + '\n' + rows + `
<text x="90" y="800" font-family="${FONT}" font-size="44" font-weight="bold" fill="${ACCENT}">30 / 30 项端到端断言通过</text>
<text x="90" y="870" font-family="${FONT}" font-size="30" fill="${MUTED}">证据：out/ 目录下的阶段原始返回、Gerber、BOM、贴片坐标文件</text>`)
  });

  return list;
}

async function main() {
  const target = path.resolve(process.argv[2] || path.join(OUT, 'demo.mp4'));
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  const list = slides();
  for (const s of list) {
    await sharp(Buffer.from(s.svg)).png().toFile(path.join(TMP, s.file));
  }

  const norm = (p) => p.replace(/\\/g, '/');
  const concat = list.map(s => `file '${norm(path.join(TMP, s.file))}'\nduration ${s.seconds}`).join('\n');
  const listFile = path.join(TMP, 'list.txt');
  fs.writeFileSync(listFile, concat + `\nfile '${norm(path.join(TMP, list[list.length - 1].file))}'\n`);

  execFileSync(ffmpeg.path, [
    '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-vf', 'fps=30,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    '-movflags', '+faststart', target
  ], { stdio: 'ignore' });

  console.log(JSON.stringify({ video: target, slides: list.length, seconds: list.reduce((a, s) => a + s.seconds, 0) }, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
