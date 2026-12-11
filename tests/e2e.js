#!/usr/bin/env node
// 端到端测试：把设计规格一路跑到 Gerber，断言每一步的结果。
// 需要本机安装嘉立创EDA专业版；CLI 路径可用环境变量 LCEDA_CLI 指定。
// 用法: node tests/e2e.js [designs/xxx.json ...]   不带参数则跑 designs/ 下全部设计
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUILD = path.join(ROOT, 'tools', 'build.js');

function phase(specFile, name) {
  const out = execFileSync(process.execPath, [BUILD, specFile, name], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  });
  const text = out.trim();
  try { return JSON.parse(text); } catch (e) { /* 输出里混了别的内容，退回按括号配平提取 */ }
  const start = Math.max(text.indexOf('{'), text.indexOf('['));
  if (start < 0) return null;
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  return null;
}

function main() {
  const args = process.argv.slice(2);
  const specs = args.length
    ? args
    : fs.readdirSync(path.join(ROOT, 'designs')).filter(f => f.endsWith('.json')).map(f => path.join(ROOT, 'designs', f));

  let failed = 0;
  const GATE_STOP = Symbol('gate-stop');
  for (const file of specs) {
    const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
    const checks = [];
    let stoppedAt = null;
    // 闸门：任何一项不通过就抛 GATE_STOP，后续阶段不再执行，也不会导出制造文件。
    const check = (label, ok, detail) => {
      checks.push({ label, ok: !!ok, detail });
      if (!ok) { stoppedAt = label; throw GATE_STOP; }
    };
    const note = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });

    try {
      const created = phase(file, 'new');
      check('创建工程与板子', created.reused === true || (created.boards && created.boards.length >= 1),
        created.reused ? '复用已有工程' : JSON.stringify((created.boards || []).map(b => b.name)));

      phase(file, 'open');
      const cleaned = phase(file, 'clean');
      check('清空原理图', cleaned.errors.length === 0, JSON.stringify(cleaned));

      const placed = phase(file, 'place');
      check(`放置 ${spec.components.length} 个器件`,
        placed.failed.length === 0 && placed.placed.length === spec.components.length,
        JSON.stringify(placed.failed));

      const wired = phase(file, 'wire');
      check(`连线 ${wired.planned} 条且无短接`,
        wired.errors.length === 0 && wired.conflicts.length === 0 && wired.wires === wired.planned,
        JSON.stringify({ errors: wired.errors, conflicts: wired.conflicts }));

      const verified = phase(file, 'verify');
      check('原理图 DRC 无错误且网表与规格一致', verified.pass === true,
        JSON.stringify({ drc: verified.drc, problems: verified.problems }));

      const pcb = phase(file, 'pcb');
      check(`导入 PCB ${spec.components.length} 个器件并建板框`,
        pcb.imported && pcb.compCount === spec.components.length && pcb.outlineCount === 1,
        JSON.stringify({ imported: pcb.imported, compCount: pcb.compCount, outlineCount: pcb.outlineCount }));

      const layout = phase(file, 'layout');
      check('自动布局完成', layout.state === 'completed', JSON.stringify({ state: layout.state, error: layout.error }));

      const route = phase(file, 'route');
      check('自动布线完成', route.state === 'completed', JSON.stringify({ state: route.state, error: route.error }));

      const pcbVerified = phase(file, 'pcbverify');
      check('飞线清零且 PCB DRC 通过',
        pcbVerified.ratlineTotal === 0 && pcbVerified.drcPassed === true,
        JSON.stringify({ ratlineTotal: pcbVerified.ratlineTotal, drcPassed: pcbVerified.drcPassed, drc: pcbVerified.drc }));

      const exported = phase(file, 'export');
      check('导出 Gerber / BOM / 坐标文件', exported.length === 3 && exported.every(f => !f.err), JSON.stringify(exported));
    } catch (e) {
      if (e !== GATE_STOP) note('执行过程无异常', false, String(e && e.message ? e.message : e).slice(0, 500));
    } finally {
      try { phase(file, 'close'); } catch (e) { /* 会话可能已失效 */ }
    }

    console.log(`\n== ${spec.name} ==`);
    for (const c of checks) {
      if (!c.ok) failed++;
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.label}`);
      if (!c.ok) console.log('        ' + c.detail);
    }
    if (stoppedAt) console.log(`  STOP  闸门在「${stoppedAt}」拦停，后续阶段未执行，未导出任何制造文件`);
  }

  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
