#!/usr/bin/env node
// 离线测试：不需要嘉立创EDA客户端，直接校验设计规格与已落盘的运行证据。
// 用法: node tests/offline.js [designs/*.json ...]
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SHEET = { w: 1169, h: 827, margin: 40 };

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function lintSpec(spec) {
  const problems = [];
  const refs = new Set();
  for (const c of spec.components) {
    if (refs.has(c.ref)) problems.push(`${c.ref}: 位号重复`);
    refs.add(c.ref);
    if (!/^C\d{1,8}$/.test(c.lcsc) || /^C99/.test(c.lcsc)) problems.push(`${c.ref}: 立创编号不合法 ${c.lcsc}`);
    if (c.x < SHEET.margin || c.x > SHEET.w - SHEET.margin || c.y < SHEET.margin || c.y > SHEET.h - SHEET.margin) {
      problems.push(`${c.ref}: 坐标 (${c.x},${c.y}) 超出 A4 图纸可用范围`);
    }
  }
  const keys = new Set();
  for (const [key, net] of Object.entries(spec.nets)) {
    const ref = key.slice(0, key.indexOf('.'));
    if (!refs.has(ref)) problems.push(`${key}: 引用了不存在的器件 ${ref}`);
    if (!net) problems.push(`${key}: 网络名为空`);
    keys.add(key);
  }
  for (const key of spec.noConnect) {
    const ref = key.slice(0, key.indexOf('.'));
    if (!refs.has(ref)) problems.push(`${key}: 引用了不存在的器件 ${ref}`);
    if (keys.has(key)) problems.push(`${key}: 同时出现在 nets 和 noConnect`);
    keys.add(key);
  }
  for (const ref of refs) {
    if (![...keys].some(k => k.startsWith(ref + '.'))) problems.push(`${ref}: 没有任何引脚定义`);
  }
  return problems;
}

// 用引线阶段记录的引脚几何重放防短接校验
function checkGeometry(spec, wireReport) {
  const problems = [];
  const pins = wireReport.pins || {};
  const stub = spec.stubLength || 20;
  const plan = [];
  for (const c of spec.components) {
    for (const p of pins[c.ref] || []) {
      const key = c.ref + '.' + p.num;
      const net = spec.nets[key];
      if (!net) continue;
      const dx = p.side === 'left' ? -stub : p.side === 'right' ? stub : 0;
      const dy = p.side === 'top' ? stub : p.side === 'bottom' ? -stub : 0;
      plan.push({ key, net, x1: p.x, y1: p.y, x2: p.x + dx, y2: p.y + dy });
    }
  }
  const onSeg = (px, py, s) => {
    if (s.x1 === s.x2 && px === s.x1) return py >= Math.min(s.y1, s.y2) && py <= Math.max(s.y1, s.y2);
    if (s.y1 === s.y2 && py === s.y1) return px >= Math.min(s.x1, s.x2) && px <= Math.max(s.x1, s.x2);
    return false;
  };
  for (let i = 0; i < plan.length; i++) {
    for (let j = i + 1; j < plan.length; j++) {
      const a = plan[i], b = plan[j];
      if (a.net === b.net) continue;
      for (const [px, py] of [[a.x1, a.y1], [a.x2, a.y2]]) if (onSeg(px, py, b)) problems.push(`${a.key} 与 ${b.key} 引线在 (${px},${py}) 相接`);
      for (const [px, py] of [[b.x1, b.y1], [b.x2, b.y2]]) if (onSeg(px, py, a)) problems.push(`${b.key} 与 ${a.key} 引线在 (${px},${py}) 相接`);
    }
  }
  for (const s of plan) {
    for (const c of spec.components) {
      for (const p of pins[c.ref] || []) {
        const key = c.ref + '.' + p.num;
        if (key === s.key) continue;
        if (onSeg(p.x, p.y, s)) problems.push(`${s.key} 的引线压到 ${key} 的引脚 (${p.x},${p.y})`);
      }
    }
  }
  const covered = new Set();
  for (const c of spec.components) {
    for (const p of pins[c.ref] || []) {
      const key = c.ref + '.' + p.num;
      if (!spec.nets[key] && !spec.noConnect.includes(key)) problems.push(`${key}: 既没有网络也没有 noConnect`);
      covered.add(key);
    }
  }
  for (const key of [...Object.keys(spec.nets), ...spec.noConnect]) {
    if (!covered.has(key)) problems.push(`${key}: 规格里有、器件上找不到这个引脚`);
  }
  return { problems, planned: plan.length };
}

function checkVerify(verifyReport) {
  const problems = [];
  if (verifyReport.drcErr) problems.push('DRC 调用失败: ' + verifyReport.drcErr);
  if (verifyReport.netlistErr) problems.push('网表调用失败: ' + verifyReport.netlistErr);
  for (const e of verifyReport.drc || []) {
    if (e.type === 'error') problems.push(`DRC error: ${e.rule} ${JSON.stringify(e.prims)}`);
  }
  for (const p of verifyReport.problems || []) problems.push(`网表不一致: ${p.key} ${p.why}`);
  return problems;
}

function main() {
  const files = process.argv.slice(2);
  const specs = files.length ? files : fs.readdirSync(path.join(ROOT, 'designs')).filter(f => f.endsWith('.json')).map(f => path.join(ROOT, 'designs', f));
  let failed = 0;
  for (const file of specs) {
    const spec = readJson(file);
    const name = spec.name;
    const results = [];
    results.push(['规格自检', lintSpec(spec)]);

    const wireFile = path.join(ROOT, 'out', `${name}-wire.json`);
    if (fs.existsSync(wireFile)) {
      const g = checkGeometry(spec, readJson(wireFile));
      results.push([`引线防短接（${g.planned} 条）`, g.problems]);
    } else {
      results.push(['引线防短接', ['缺少 out/' + name + '-wire.json，先跑 wire 阶段']]);
    }

    const verifyFile = path.join(ROOT, 'out', `${name}-verify.json`);
    if (fs.existsSync(verifyFile)) {
      const v = readJson(verifyFile);
      const p = checkVerify(v);
      p.push(...(v.drc || []).map(e => `DRC ${e.type}: ${e.rule} ${JSON.stringify(e.prims)}`));
      results.push([`DRC 与网表（${v.netCount} 个网络）`, p]);
    } else {
      results.push(['DRC 与网表', ['缺少 out/' + name + '-verify.json，先跑 verify 阶段']]);
    }

    console.log(`\n== ${name} ==`);
    for (const [label, problems] of results) {
      const ok = problems.length === 0;
      if (!ok) failed++;
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
      for (const p of problems) console.log('        - ' + p);
    }
  }
  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
