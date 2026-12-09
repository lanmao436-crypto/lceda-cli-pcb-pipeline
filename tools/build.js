#!/usr/bin/env node
// 嘉立创EDA专业版 CLI 构建器：把设计规格 JSON 翻译成编辑器内执行的脚本。
// 用法: node tools/build.js <spec.json> <phase> [--session <id>]
//   phase: new | reset | open | place | wire | verify | close
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CLI = process.env.LCEDA_CLI || 'D:/Program Files/lceda-pro/lceda-pro.exe';
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tmp');
const OUT = path.join(ROOT, 'out');
const SID_FILE = path.join(TMP, 'sid.txt');
const PROJ_FILE = path.join(TMP, 'proj.json');
const DATA_DIR = process.env.LCEDA_DATA || 'D:/Users/LOGH/Documents/LCEDA-Pro';

function projectFile(friendlyName) {
  const cfg = readJson(path.join(DATA_DIR, 'config.json'));
  const dir = cfg.APP_PROJECT_DIR[0];
  return path.join(dir, friendlyName, friendlyName + '.eprj3');
}

function runCli(args, opts = {}) {
  const out = execFileSync(CLI, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  const line = out.trim().split('\n').filter(Boolean).pop();
  return JSON.parse(line);
}

function invoke(session, code, timeout = 180000, tag = 'invoke') {
  fs.mkdirSync(TMP, { recursive: true });
  const file = path.join(TMP, `${tag}.js`);
  fs.writeFileSync(file, code);
  const res = runCli(['invoke', '--session', session, '--code-file', file, '--timeout', String(timeout)], { timeout: timeout + 30000 });
  if (!res.ok) throw new Error(`invoke failed: ${JSON.stringify(res.error)}`);
  return res.value;
}

function openBareSession() {
  const res = runCli(['open', '--headless', 'true']);
  if (!res.ok) throw new Error(`open failed: ${JSON.stringify(res.error)}`);
  return res.value.sessionId;
}

function closeSession(session) {
  return runCli(['session', 'close', '--session', session, '--destroy']);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function identityBlock() {
  return `const sleep = ms => new Promise(r => setTimeout(r, ms));
let projectId, sch;
for (let i = 0; i < 20; i++) {
  const cur = await eda.dmt_Project.getCurrentProjectInfo();
  const boards = await eda.dmt_Board.getAllBoardsInfo();
  const list = await eda.dmt_Schematic.getAllSchematicsInfo();
  if (cur && boards && boards.length && list && list.length) {
    projectId = cur.uuid;
    sch = list.find(s => s.parentBoardName === boards[0].name) || list[0];
    break;
  }
  await sleep(2000);
}
if (!projectId) throw new Error('project not ready');
const schematicName = sch.name;
const pageName = sch.page[0].name;
const ID = { projectId, schematicName, pageName };`;
}

function newCode(spec) {
  return `const out = {};
const friendly = ${JSON.stringify(spec.project.friendlyName)};
const name = ${JSON.stringify(spec.project.projectName)};
const projectUuid = await eda.dmt_Project.createProject(friendly, name, undefined, undefined, ${JSON.stringify(spec.title)});
out.projectUuid = projectUuid;
await eda.dmt_Project.waitForReady(projectUuid, 60000);
await eda.dmt_Project.openProject(projectUuid);
await eda.dmt_Project.waitForReady(projectUuid, 60000);
await new Promise(r => setTimeout(r, 2500));
const existing = await eda.dmt_Board.getAllBoardsInfo();
if (!existing || existing.length === 0) {
  out.boardName = await eda.dmt_Board.createBoard();
  await eda.dmt_Project.waitForReady(projectUuid, 60000);
  await new Promise(r => setTimeout(r, 2500));
}
out.schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
out.boards = await eda.dmt_Board.getAllBoardsInfo();
return out;`;
}

function resetCode(uuid) {
  return `const ok = await eda.dmt_Project.deleteProject(${JSON.stringify(uuid)});
return { deleted: ok };`;
}

function placeCode(spec) {
  return `const spec = ${JSON.stringify(spec.components)};
${identityBlock()}
const out = { placed: [], failed: [] };
for (const c of spec) {
  try {
    const dev = await eda.lib_Device.getByLcscIds(c.lcsc);
    if (!dev || !dev.uuid) { out.failed.push({ ref: c.ref, err: 'device not found: ' + c.lcsc }); continue; }
    const res = await eda.sch_SourcePrimitiveComponent.add({
      ...ID,
      libraryUuid: dev.libraryUuid,
      name: dev.name,
      x: c.x,
      y: c.y,
      designator: c.ref
    });
    if (!res.ok) { out.failed.push({ ref: c.ref, err: res.error.code + ': ' + res.error.message }); continue; }
    out.placed.push({ ref: c.ref, lcsc: c.lcsc, device: dev.name, libraryUuid: dev.libraryUuid, primitiveId: res.value.primitiveId ?? res.value.id });
  } catch (e) {
    out.failed.push({ ref: c.ref, err: String(e && e.message ? e.message : e) });
  }
}
await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 60000 });
return out;`;
}

// 先规划全部引线，校验无意外短接，再落盘。
function wireCode(spec) {
  return `const REFS = ${JSON.stringify(spec.components.map(c => c.ref))};
const NETS = ${JSON.stringify(spec.nets)};
const NOCONNECT = ${JSON.stringify(spec.noConnect)};
const STUB = ${spec.stubLength || 20};
${identityBlock()}
const out = { wires: 0, noconnect: 0, errors: [], conflicts: [], pins: {} };
const plan = [];
const pinPts = [];
const pinIds = {};
for (const ref of REFS) {
  const got = await eda.sch_SourcePrimitiveComponent.get({ ...ID, designator: ref });
  if (!got.ok) { out.errors.push({ ref, err: 'get: ' + got.error.code }); continue; }
  const primitiveId = got.value.primitiveId || got.value.id;
  const geo = await eda.sch_SourcePin.getGeometry({ ...ID, primitiveId });
  if (!geo.ok) { out.errors.push({ ref, err: 'geometry: ' + geo.error.code }); continue; }
  out.pins[ref] = geo.value.map(p => ({ num: p.pinNumber, x: p.x, y: p.y, side: p.side }));
  for (const p of geo.value) {
    const key = ref + '.' + p.pinNumber;
    const net = NETS[key];
    pinPts.push({ key, net: net || null, x: p.x, y: p.y });
    pinIds[key] = { primitiveId, pinId: p.pinId };
    if (!net) continue;
    const dx = p.side === 'left' ? -STUB : p.side === 'right' ? STUB : 0;
    const dy = p.side === 'top' ? STUB : p.side === 'bottom' ? -STUB : 0;
    plan.push({ key, net, x1: p.x, y1: p.y, x2: p.x + dx, y2: p.y + dy });
  }
}

const onSeg = (px, py, s) => {
  if (s.x1 === s.x2 && px === s.x1) return py >= Math.min(s.y1, s.y2) && py <= Math.max(s.y1, s.y2);
  if (s.y1 === s.y2 && py === s.y1) return px >= Math.min(s.x1, s.x2) && px <= Math.max(s.x1, s.x2);
  return false;
};
const conflict = (a, b, why) => out.conflicts.push({ a, b, why });

for (let i = 0; i < plan.length; i++) {
  for (let j = i + 1; j < plan.length; j++) {
    const a = plan[i], b = plan[j];
    if (a.net === b.net) continue;
    for (const [px, py] of [[a.x1, a.y1], [a.x2, a.y2]]) if (onSeg(px, py, b)) conflict(a.key, b.key, 'wire endpoint on other wire @' + px + ',' + py);
    for (const [px, py] of [[b.x1, b.y1], [b.x2, b.y2]]) if (onSeg(px, py, a)) conflict(b.key, a.key, 'wire endpoint on other wire @' + px + ',' + py);
  }
}
for (const s of plan) {
  for (const p of pinPts) {
    if (p.key === s.key) continue;
    if (onSeg(p.x, p.y, s)) conflict(s.key, p.key, 'wire crosses pin @' + p.x + ',' + p.y);
  }
}
for (let i = 0; i < pinPts.length; i++) {
  for (let j = i + 1; j < pinPts.length; j++) {
    const a = pinPts[i], b = pinPts[j];
    if (a.x === b.x && a.y === b.y && a.net !== b.net) conflict(a.key, b.key, 'pins coincide');
  }
}
out.planned = plan.length;

if (out.conflicts.length === 0 && out.errors.length === 0) {
  for (const s of plan) {
    const w = await eda.sch_SourcePrimitiveWire.add({ ...ID, line: [[s.x1, s.y1], [s.x2, s.y2]], net: s.net });
    if (!w.ok) out.errors.push({ key: s.key, err: w.error.code + ': ' + w.error.message });
    else out.wires++;
  }
  for (const key of NOCONNECT) {
    const id = pinIds[key];
    if (!id) { out.errors.push({ key, err: 'noConnect pin not found' }); continue; }
    const n = await eda.sch_SourcePin.setNoConnect({ ...ID, primitiveId: id.primitiveId, pinId: id.pinId, noConnect: true });
    if (!n.ok) out.errors.push({ key, err: n.error.code + ': ' + n.error.message });
    else out.noconnect++;
  }
  await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 60000 });
}
return out;`;
}

function verifyCode(spec) {
  return `${identityBlock()}
const out = {};
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page = pages.find(p => p.name === pageName) || pages[0];
out.tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
await eda.dmt_EditorControl.waitForDocumentReady(page.uuid, 60000);
await new Promise(r => setTimeout(r, 3000));

try {
  const errors = await eda.sch_Drc.check(true, false, true);
  const list = Array.isArray(errors) ? errors : [];
  out.drc = list.map(e => ({ type: e.type, rule: e.rule, net: e.net, prims: (e.primitives || []).map(p => p.name || p.designator) }));
  out.drcByRule = {};
  for (const e of out.drc) out.drcByRule[e.rule] = (out.drcByRule[e.rule] || 0) + 1;
} catch (e) { out.drcErr = String(e && e.message ? e.message : e); }

const expected = ${JSON.stringify(spec.nets)};
const noConnect = ${JSON.stringify(spec.noConnect)};
try {
  const f = await eda.sch_ManufactureData.getNetlistFile('netlist', 'Protel2');
  const text = await f.text();
  const lines = text.split(/\\r?\\n/);
  const nets = {};
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === '[') { while (i < lines.length && lines[i].trim() !== ']') i++; i++; continue; }
    if (t === '(') {
      i++;
      const name = (lines[i] || '').trim();
      i++;
      const pins = [];
      while (i < lines.length && lines[i].trim() !== ')') {
        const tok = lines[i].trim().split(/\\s+/)[0];
        if (tok) {
          const k = tok.indexOf('-');
          if (k > 0) pins.push(tok.slice(0, k) + '.' + tok.slice(k + 1));
        }
        i++;
      }
      if (name) (nets[name] = nets[name] || []).push(...pins);
    }
    i++;
  }
  out.netCount = Object.keys(nets).length;
  out.nets = nets;

  const problems = [];
  const seen = {};
  for (const [key, net] of Object.entries(expected)) {
    const pin = key.slice(key.indexOf('.') + 1);
    if (!nets[net]) { problems.push({ key, net, why: 'net missing from netlist' }); continue; }
    if (!nets[net].includes(key)) problems.push({ key, net, why: 'pin not on net; actual: ' + JSON.stringify(nets[net]) });
    seen[key] = net;
  }
  for (const key of noConnect) {
    for (const [net, pins] of Object.entries(nets)) {
      if (pins.includes(key)) problems.push({ key, net, why: 'noConnect pin is on a net' });
    }
  }
  for (const [net, pins] of Object.entries(nets)) {
    for (const key of pins) if (!seen[key] && !noConnect.includes(key)) problems.push({ key, net, why: 'unexpected pin on net' });
  }
  out.problems = problems;
} catch (e) { out.netlistErr = String(e && e.message ? e.message : e); }

out.pass = !out.drcErr && !out.netlistErr
  && (out.drc || []).every(e => e.type !== 'error')
  && (out.problems || []).length === 0;
return out;`;
}

// PCB 阶段共用：打开 PCB 文档并等待就绪
function pcbOpenBlock() {
  return `const sleep = ms => new Promise(r => setTimeout(r, ms));
const boards = await eda.dmt_Board.getAllBoardsInfo();
const board = boards[0];
const pcbUuid = board.pcb.uuid;
await eda.dmt_EditorControl.openDocument(pcbUuid);
await eda.dmt_EditorControl.waitForDocumentReady(pcbUuid, 60000);
await sleep(2000);`;
}

function pcbCode(spec) {
  return `${pcbOpenBlock()}
const out = { pcbUuid, board: board.name };
try { out.routingCleared = await eda.pcb_Document.clearRouting('all'); }
catch (e) { out.clearErr = String(e && e.message ? e.message : e); }
out.imported = await eda.pcb_Document.importChanges(board.schematic.uuid, true);
await sleep(3000);

const comps = await eda.pcb_PrimitiveComponent.getAll();
out.compCount = comps.length;
let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
for (const c of comps) {
  minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x);
  minY = Math.min(minY, c.y); maxY = Math.max(maxY, c.y);
}
out.compExtent = { minX, minY, maxX, maxY };

const W = eda.sys_Unit.mmToMil(${spec.board.widthMm});
const H = eda.sys_Unit.mmToMil(${spec.board.heightMm});
const x0 = Math.round((minX + maxX) / 2 - W / 2);
const y0 = Math.round((minY + maxY) / 2 - H / 2);
out.boardSizeMil = { W, H, x0, y0 };

const existing = await eda.pcb_PrimitivePolyline.getAll();
const hasOutline = existing.some(l => l.getState_Layer() === 11);
if (!hasOutline) {
  const polygon = eda.pcb_MathPolygon.createPolygon(['R', x0, y0, W, H, 0, 0]);
  const line = await eda.pcb_PrimitivePolyline.create('', 11, polygon, 10, false);
  out.outlineCreated = line.getState_PrimitiveId();
} else {
  out.outlineExisted = true;
}
await sleep(1500);
out.outlineCount = (await eda.pcb_PrimitivePolyline.getAll()).filter(l => l.getState_Layer() === 11).length;
return out;`;
}

function layoutCode() {
  return `${pcbOpenBlock()}
const out = {};
const handle = await eda.pcb_Document.startAutoLayout();
out.jobId = handle.jobId;
for (let i = 0; i < 300; i++) {
  const st = await eda.pcb_Document.getAutoJobStatus(handle.jobId);
  if (!st) { out.lost = true; break; }
  out.state = st.state; out.progress = st.progress;
  if (st.state === 'completed' || st.state === 'failed' || st.state === 'canceled') {
    out.error = st.error || null;
    out.partial = st.partial;
    break;
  }
  await sleep(2000);
}
const comps = await eda.pcb_PrimitiveComponent.getAll();
out.positions = comps.map(c => ({ ref: c.designator, x: Math.round(c.x), y: Math.round(c.y), layer: c.layer }));
return out;`;
}

function pcbVerifyCode() {
  return `${pcbOpenBlock()}
const out = {};
const count = async (cls) => { try { return (await cls.getAll()).length; } catch (e) { return 'ERR ' + String(e && e.message ? e.message : e); } };
out.components = await count(eda.pcb_PrimitiveComponent);
out.polylines = await count(eda.pcb_PrimitivePolyline);
out.lines = await count(eda.pcb_PrimitiveLine);
out.vias = await count(eda.pcb_PrimitiveVia);
out.pads = await count(eda.pcb_PrimitivePad);

try {
  const r = await eda.pcb_Document.getRatlines({ limit: 500 });
  out.ratlineTotal = r.total ?? r.items.length;
  out.ratlines = r.items.map(x => ({ net: x.net, from: x.from ?? x.start, to: x.to ?? x.end }));
} catch (e) { out.ratlineErr = String(e && e.message ? e.message : e); }

try {
  const details = await eda.pcb_Drc.check(true, false, true);
  out.drcPassed = await eda.pcb_Drc.check(true, false, false);
  out.drcCount = Array.isArray(details) ? details.length : null;
  out.drc = Array.isArray(details) ? details.slice(0, 60).map(d => typeof d === 'string' ? d : JSON.stringify(d).slice(0, 300)) : details;
} catch (e) { out.drcErr = String(e && e.message ? e.message : e); }
return out;`;
}

function cleanCode() {
  return `${identityBlock()}
const out = { components: 0, wires: 0, errors: [] };
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page = pages.find(p => p.name === pageName) || pages[0];
await eda.dmt_EditorControl.openDocument(page.uuid);
await eda.dmt_EditorControl.waitForDocumentReady(page.uuid, 60000);
await sleep(2000);
const compIds = (await eda.sch_PrimitiveComponent.getAllPrimitiveId()) || [];
for (const id of compIds) {
  const r = await eda.sch_SourcePrimitiveComponent.remove({ ...ID, primitiveId: id, withWires: true });
  if (r.ok) out.components++; else out.errors.push({ id, err: r.error.code + ': ' + r.error.message });
}
const wireIds = (await eda.sch_PrimitiveWire.getAllPrimitiveId()) || [];
for (const id of wireIds) {
  const r = await eda.sch_SourcePrimitiveWire.remove({ ...ID, primitiveId: id });
  if (r.ok) out.wires++; else out.errors.push({ id, err: r.error.code + ': ' + r.error.message });
}
await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 60000 });
return out;`;
}

function mediaCode(spec, only) {
  const target = only === 'schematic'
    ? `await openDoc(page.uuid);
const f = await guard('getPngFile', eda.sch_ManufactureData.getPngFile(${JSON.stringify(spec.name + '-schematic')}, { width: 2400 }));
out.image = f ? { size: f.size, b64: await toB64(f) } : null;`
    : only === 'schematicCanvas'
    ? `const tab = await openDoc(page.uuid);
const f = await guard('getCurrentRenderedAreaImage', eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab));
out.image = f ? { size: f.size, b64: await toB64(f) } : null;`
    : only === 'pcbCanvas'
    ? `const tab = await openDoc(board.pcb.uuid);
try { await eda.pcb_Document.zoomToBoardOutline(); } catch (e) { out.zoomErr = String(e && e.message ? e.message : e); }
await sleep(2000);
const f = await guard('getCurrentRenderedAreaImage', eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab));
out.image = f ? { size: f.size, b64: await toB64(f) } : null;`
    : `const tab = await openDoc(board.pcb.uuid);
const rt = await guard('rayTracerInit', eda.pcb_RayTracerEngine.init());
out.rayTracer = rt === undefined ? 'unavailable' : 'ok';
if (rt !== undefined) {
  await sleep(8000);
  const f = await guard('rayTracerExport', eda.pcb_RayTracerEngine.exportImage());
  out.image = f ? { size: f.size, b64: await toB64(f) } : null;
  try { await eda.pcb_RayTracerEngine.dispose(); } catch (e) {}
}`;

  return `${identityBlock()}
const out = { tag: ${JSON.stringify(only)} };
const toB64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
// 这些 API 在无头环境下可能永不返回，必须自带超时，否则整个 invoke 会被拖死
const guard = async (name, promise, ms = 30000) => {
  let timer;
  const timeout = new Promise(res => { timer = setTimeout(() => res(undefined), ms); });
  try {
    const v = await Promise.race([promise, timeout]);
    if (v === undefined) out.timedOut = (out.timedOut || []).concat(name);
    return v;
  } catch (e) {
    out.err = (out.err || []).concat(name + ': ' + String(e && e.message ? e.message : e));
    return undefined;
  } finally { clearTimeout(timer); }
};
const openDoc = async (uuid) => {
  const tab = await eda.dmt_EditorControl.openDocument(uuid);
  await eda.dmt_EditorControl.waitForDocumentReady(uuid, 30000);
  await sleep(3000);
  return tab;
};
const boards = await eda.dmt_Board.getAllBoardsInfo();
const board = boards.find(b => b.pcb && b.pcb.uuid) || boards[0];
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page = pages.find(p => p.name === pageName) || pages[0];
${target}
return out;`;
}

function exportCode(spec) {
  return `${pcbOpenBlock()}
const out = { files: [] };
const toB64 = async (f) => {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const grab = async (tag, p) => {
  try {
    const f = await p;
    if (!f) { out.files.push({ tag, err: 'undefined' }); return; }
    out.files.push({ tag, name: f.name, size: f.size, b64: await toB64(f) });
  } catch (e) { out.files.push({ tag, err: String(e && e.message ? e.message : e) }); }
};
await grab('gerber', eda.pcb_ManufactureData.getGerberFile(${JSON.stringify(spec.name + '-Gerber')}, true, 'mm'));
await grab('bom', eda.pcb_ManufactureData.getBomFile(${JSON.stringify(spec.name + '-BOM')}, 'csv'));
await grab('pnp', eda.pcb_ManufactureData.getPickAndPlaceFile(${JSON.stringify(spec.name + '-PickAndPlace')}, 'csv', 'mm'));
return out;`;
}

function routeCode() {  return `${pcbOpenBlock()}
const out = {};
const handle = await eda.pcb_Document.startAutoRouting({
  optimization: 1,
  cornerStyle: 0,
  existingPrimitiveMode: 'remove',
  layers: [1, 2]
});
out.jobId = handle.jobId;
for (let i = 0; i < 500; i++) {
  const st = await eda.pcb_Document.getAutoJobStatus(handle.jobId);
  if (!st) { out.lost = true; break; }
  out.state = st.state; out.progress = st.progress;
  if (st.state === 'completed' || st.state === 'failed' || st.state === 'canceled') {
    out.error = st.error || null;
    out.partial = st.partial;
    break;
  }
  await sleep(3000);
}
try { out.log = (await eda.pcb_Document.getAutoJobLog(handle.jobId))?.slice?.(-2000) ?? null; }
catch (e) { out.logErr = String(e && e.message ? e.message : e); }
return out;`;
}

function main() {
  const [specPath, phase] = process.argv.slice(2);
  if (!specPath || !phase) { console.error('usage: build.js <spec.json> <new|reset|open|place|wire|verify|close> [--session id]'); process.exit(2); }
  const spec = readJson(specPath);
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });

  if (phase === 'new') {
    const file = projectFile(spec.project.friendlyName);
    if (fs.existsSync(file)) {
      console.log(JSON.stringify({ reused: true, path: file }, null, 2));
      return;
    }
    const sid = openBareSession();
    try {
      const value = invoke(sid, newCode(spec), 180000, 'build-new');
      writeJson(PROJ_FILE, { projectUuid: value.projectUuid, friendlyName: spec.project.friendlyName });
      console.log(JSON.stringify(value, null, 2));
    } finally { closeSession(sid); }
    return;
  }

  if (phase === 'reset') {
    const { projectUuid } = readJson(PROJ_FILE);
    const sid = openBareSession();
    try { console.log(JSON.stringify(invoke(sid, resetCode(projectUuid), 120000, 'build-reset'), null, 2)); }
    finally { closeSession(sid); }
    fs.rmSync(PROJ_FILE, { force: true });
    return;
  }

  if (phase === 'open') {
    const file = projectFile(spec.project.friendlyName);
    const res = runCli(['open', '--path', file, '--headless', 'true']);
    if (!res.ok) throw new Error(`open failed: ${JSON.stringify(res.error)}`);
    fs.writeFileSync(SID_FILE, res.value.sessionId);
    console.log(JSON.stringify({ sessionId: res.value.sessionId, path: file }, null, 2));
    return;
  }

  const sIdx = process.argv.indexOf('--session');
  const session = sIdx > 0 ? process.argv[sIdx + 1] : fs.readFileSync(SID_FILE, 'utf8').trim();

  if (phase === 'close') {
    console.log(JSON.stringify(closeSession(session), null, 2));
    return;
  }

  if (phase === 'media') {
    const dir = path.join(OUT, `${spec.name}-media`);
    fs.mkdirSync(dir, { recursive: true });
    const summary = [];
    for (const tag of ['schematic', 'schematicCanvas', 'pcbCanvas', 'pcb3d']) {
      let value;
      try { value = invoke(session, mediaCode(spec, tag), 120000, 'build-media-' + tag); }
      catch (e) { summary.push({ tag, err: String(e.message).slice(0, 300) }); continue; }
      if (value.rayTracer) summary.push({ tag, rayTracer: value.rayTracer });
      if (value.zoomErr) summary.push({ tag, zoomErr: value.zoomErr });
      if (value.timedOut) summary.push({ tag, timedOut: value.timedOut });
      if (value.err) summary.push({ tag, err: value.err });
      if (!value.image) { summary.push({ tag, err: 'undefined' }); continue; }
      const target = path.join(dir, `${spec.name}-${tag}.png`);
      fs.writeFileSync(target, Buffer.from(value.image.b64, 'base64'));
      summary.push({ tag, size: value.image.size, path: target });
    }
    writeJson(path.join(OUT, `${spec.name}-media.json`), summary);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const code = phase === 'place' ? placeCode(spec)
    : phase === 'clean' ? cleanCode()
    : phase === 'wire' ? wireCode(spec)
    : phase === 'verify' ? verifyCode(spec)
    : phase === 'pcb' ? pcbCode(spec)
    : phase === 'layout' ? layoutCode()
    : phase === 'route' ? routeCode()
    : phase === 'pcbverify' ? pcbVerifyCode()
    : phase === 'export' ? exportCode(spec)
    : null;
  if (!code) { console.error('unknown phase: ' + phase); process.exit(2); }
  const value = invoke(session, code, 900000, 'build-' + phase);
  if (phase === 'export') {
    const dir = path.join(OUT, `${spec.name}-export`);
    fs.mkdirSync(dir, { recursive: true });
    const summary = [];
    const ext = { gerber: '.zip', bom: '.csv', pnp: '.csv' };
    for (const f of value.files || []) {
      if (f.err) { summary.push({ tag: f.tag, err: f.err }); continue; }
      const name = path.extname(f.name) ? f.name : f.name + (ext[f.tag] || '');
      const target = path.join(dir, name);
      fs.writeFileSync(target, Buffer.from(f.b64, 'base64'));
      summary.push({ tag: f.tag, name, size: f.size, path: target });
    }
    writeJson(path.join(OUT, `${spec.name}-export.json`), summary);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  writeJson(path.join(OUT, `${spec.name}-${phase}.json`), value);
  console.log(JSON.stringify(value, null, 2));
}

main();
