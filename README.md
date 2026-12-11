# 嘉立创EDA专业版 CLI 自动出板流水线

用嘉立创EDA专业版（lceda-pro）内置的 CLI 和 Source API，把一份 **JSON 电路规格**自动跑成**可下单的 PCB**：
建工程 → 放器件 → 连线 → 原理图 DRC 与网表校验 → 导入 PCB → 自动布局 → 自动布线 → PCB DRC → 导出 Gerber / BOM / 坐标文件。

全程不需要点一下鼠标。仓库里带了 3 个已经跑通并通过全部校验的测试案例。

> 参赛话题：`#嘉立创EDA AI生态热身赛`

## 三个测试案例与预期结果

每个案例都能用 `node tests/e2e.js designs/<案例>.json` 独立跑完，预期结果是 **10 项断言全部 PASS、末尾输出「全部通过」**。

| 案例 | 规格文件 | 器件 | 导线 / 悬空脚 | 网络 | 板框 | 走线段 / 过孔 / 焊盘 | 飞线 | PCB DRC | Gerber |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 锂电池供电 555 呼吸灯（Type-C 充电） | `designs/breathing-light-555.json` | 23 | 73 / 8 | 18 | 50×35 mm | 274 / 27 / 81 | 0 | 0 违规 | 267 014 B |
| Type-C 供电双 LED 板 | `designs/usbc-dual-led.json` | 7 | 22 / 6 | 6 | 25×20 mm | 67 / 5 / 28 | 0 | 0 违规 | 94 655 B |
| Type-C 供电光敏夜灯板 | `designs/ldr-night-light.json` | 9 | 27 / 6 | 7 | 30×25 mm | 79 / 2 / 33 | 0 | 0 违规 | 116 605 B |

三个案例覆盖了三种不同的电路形态：模拟定时（555 + RC 充放电）、纯电平驱动（USB-C CC 下拉 + LED）、
模拟分压阈值判断（光敏电阻分压 + MOS 开关）。三者共用同一条流水线、同一份规格格式，差异只在 JSON。

每个案例都产出了 Gerber 压缩包、BOM、贴片坐标文件，见 `out/<案例>-export/`。
Gerber 里除常规层与钻孔文件外，还带 `Fabrication_Colorful*` 彩色板制造层，可直接用于彩色 PCB 打样。
逐项验收标准与实测证据见 [docs/目标验收表.md](docs/目标验收表.md)。

## 环境要求

- Windows + 嘉立创EDA专业版桌面客户端（本仓库在 **4.1.117.3627a1cf** 上验证），**半离线模式**，本地工程
- Node.js ≥ 18
- Git Bash（PowerShell 抓不到这个客户端的 stdout）

安装步骤：

```bash
npm install
```

`sharp` 与 `@ffmpeg-installer/ffmpeg` 只在生成演示视频时用到，跑流水线和测试不需要它们。

两个环境变量可以覆盖默认路径：

| 变量 | 含义 | 默认值 |
| --- | --- | --- |
| `LCEDA_CLI` | 客户端可执行文件 | `D:/Program Files/lceda-pro/lceda-pro.exe` |
| `LCEDA_DATA` | 客户端数据目录（含 `config.json`） | `D:/Users/LOGH/Documents/LCEDA-Pro` |

## 快速开始

```bash
# 1. 离线自检：不需要启动 EDA，只校验规格与缓存证据
node tests/offline.js

# 2. 单个阶段
node tools/build.js designs/ldr-night-light.json open      # 打开工程，拿到会话
node tools/build.js designs/ldr-night-light.json clean     # 清空原理图
node tools/build.js designs/ldr-night-light.json place     # 放器件
node tools/build.js designs/ldr-night-light.json wire      # 连线（含防短接预检）
node tools/build.js designs/ldr-night-light.json verify    # 原理图 DRC + 网表比对
node tools/build.js designs/ldr-night-light.json pcb       # 导入 PCB 并建板框
node tools/build.js designs/ldr-night-light.json layout    # 自动布局
node tools/build.js designs/ldr-night-light.json route     # 自动布线
node tools/build.js designs/ldr-night-light.json pcbverify # 飞线与 PCB DRC
node tools/build.js designs/ldr-night-light.json export    # Gerber / BOM / 坐标
node tools/build.js designs/ldr-night-light.json close     # 关闭会话

# 3. 端到端测试：一次跑完 10 项断言
node tests/e2e.js designs/ldr-night-light.json
```

`node tests/e2e.js designs/*.json` 可以把三个案例全部跑一遍。

## 流水线阶段

| 阶段 | 做什么 | 关键 API |
| --- | --- | --- |
| `new` | 建工程与板子（幂等：已存在则复用） | `dmt_Project.createProject` / `dmt_Board.createBoard` |
| `open` | 用 `lceda-pro open --path <eprj3> --headless true` 开一个会话 | CLI |
| `clean` | 删除全部器件与导线 | `sch_SourcePrimitiveComponent.remove` / `sch_SourcePrimitiveWire.remove` |
| `place` | 按位号 + LCSC 编号放器件 | `lib_Device.getByLcscIds` / `sch_SourcePrimitiveComponent.add` |
| `wire` | 每个引脚拉一根短线并在导线上写网络名；悬空脚打无连接标记 | `sch_SourcePrimitiveWire.add` / `setNoConnect` |
| `verify` | 原理图 DRC + 导出 Protel2 网表逐网络比对 | `sch_Drc.check` / `sch_ManufactureData.getNetlistFile` |
| `pcb` | 清空走线、导入原理图改动、按规格建板框 | `pcb_Document.importChanges` / `pcb_MathPolygon.createPolygon` |
| `layout` | 自动布局并轮询任务状态 | `pcb_Document.startAutoLayout` / `getAutoJobStatus` |
| `route` | 自动布线并轮询任务状态 | `pcb_Document.startAutoRouting` |
| `pcbverify` | 统计图元、查飞线、跑 PCB DRC | `pcb_Document.getRatlines` / `pcb_Drc.check` |
| `export` | 导出 Gerber / BOM / 坐标文件到 `out/<案例>-export/` | `pcb_ManufactureData.getGerberFile` 等 |
| `media` | 导出原理图 PNG 与 PCB 画布截图 | `sch_ManufactureData.getPngFile` / `dmt_EditorControl.getCurrentRenderedAreaImage` |

## 规格文件格式

一份规格就是一个 JSON，描述「放什么器件、怎么连、板子多大」：

```json
{
  "name": "ldr-night-light",
  "title": "Type-C 供电光敏夜灯板",
  "project": { "friendlyName": "光敏夜灯", "projectName": "LdrNightLight" },
  "board": { "widthMm": 30, "heightMm": 25 },
  "components": [
    { "ref": "R5", "lcsc": "C125627", "x": 520, "y": 420 }
  ],
  "nets": {
    "GATE": ["R3.2", "R5.1", "Q1.1"]
  },
  "noConnect": ["U1.1"]
}
```

- `components[].x / y` 是**原理图坐标**，单位 10 mil，A4 图纸 1169×827，**+y 向上**
- `nets` 的值是「位号.引脚号」列表；`noConnect` 里的引脚会被打上无连接标记
- `board` 是**毫米**；PCB 内部单位是 mil，流水线用 `sys_Unit.mmToMil` 换算

## 踩过的坑（都是实际卡住过的地方）

这些是 4.1.117 上真实存在的限制，写在这里是为了让后来的人不用重新踩一遍。

1. **枚举值在运行时拿不到。** `eda.EPCB_AutoRoutingOptimization.COMPLETION` 会抛
   `Cannot read properties of undefined (reading 'COMPLETION')`。所有枚举必须写字面量：
   `optimization: 1`、`cornerStyle: 0`、`existingPrimitiveMode: 'remove'`、图层 `TOP = 1` / `BOTTOM = 2` / `BOARD_OUTLINE = 11`。
2. **`ok: true` 不代表成功。** `invoke` 的 `ok` 只说明 JS 跑完了，Source 方法自己还会返回
   `{ok:false, error:{code,message}}`。必须再看一层 `value`。
3. **板框多边形的锚点在左上角。** `pcb_MathPolygon.createPolygon(['R', x, y, w, h, ...])` 的 `(x, y)`
   是**左上角**，高度向下延伸（y 递减）。按中心点算会整个偏出板外。
4. **无头环境下拿不到工程列表。** `dmt_Project.getAllProjectsUuid()` 返回 `[]`，
   `deleteProject()` / `deleteBoard()` 返回 `false`。所以流水线靠「工程文件是否存在」做幂等判断，
   而不是靠删除重来。
5. **客户端按工程名缓存工程。** 工程 uuid 由工程名决定，删掉磁盘目录再用同名重建会命中旧缓存。
   重建必须换工程名，或者直接复用。
6. **`open` 之后不能立刻调 API。** 会话刚起来时 `getCurrentProjectInfo()` / `getAllBoardsInfo()`
   会返回 `undefined`，直接下标访问就炸。`identityBlock()` 里做了 20×2s 的就绪轮询。
7. **器件模糊搜索会无限挂起。** `lib_Device.search` 可能十几分钟不返回，
   `batchSearchDevices` 在这个版本上不可用，模糊搜索还会返回 `C99xxxxxxx` 社区伪编号。
   所以规格里必须写死 LCSC 编号，走 `lib_Device.getByLcscIds`。
8. **两个 LED 的引脚顺序是反的。** C2889166（红）1 脚是 K、2 脚是 A；C2843416（绿）1 脚是 A、2 脚是 K。
   规格里必须按器件实际引脚写，不能按「1 脚都是正极」想当然。
9. **`ATTRMATCHCODE` 规则要求器件的 `Name` 是模板。** 值必须是 `={Manufacturer Part}` 这样的模板并能匹配到料号。
   选到没有 LCSC 属性的通用符号（比如 `N_MOS`）就会一直报警告。
10. **导线靠写网络名而不是靠拉长线。** 每个引脚拉一根短线，用导线的 `net` 参数指定网络。
    这样既不会短接，也不依赖自动连线。写之前先做一遍几何预检：
    不同网络的线段端点不能落在对方线段上、不能跨过对方引脚，有冲突就**一根都不写**。

## 测试

| 命令 | 需要 EDA | 内容 |
| --- | --- | --- |
| `node tests/offline.js` | 否 | 规格自检、引线防短接重放、缓存的 DRC/网表结果 |
| `node tests/e2e.js <spec>` | 是 | 10 项断言：建工程 / 清空 / 放置 / 连线 / 原理图校验 / 导入 / 布局 / 布线 / PCB 校验 / 导出 |

三个案例各自的 e2e 结果：全部 10 项 PASS，合计 30 项，原始终端输出见
[docs/evidence/e2e-three-cases.log](docs/evidence/e2e-three-cases.log)。

**闸门：任何一项不通过就停。** `tests/e2e.js` 里的 `check()` 一旦失败就抛 `GATE_STOP`，
后面的阶段不再执行，也不会导出任何制造文件。`designs/negative/stub-collision.json` 是一个
故意做坏的反例——把 `stubLength` 从 20 改成 200，引线会撞上别的引脚：

```bash
node tests/e2e.js designs/negative/stub-collision.json
```

预期结果是在「连线」这一关 FAIL 并 STOP：计划 27 条导线、检出 10 处冲突、**一根都没写入**，
`out/` 下不会生成 `negative-stub-collision-export/`。原始输出见
[docs/evidence/e2e-negative-gate.log](docs/evidence/e2e-negative-gate.log)。

自动布局与自动布线每次结果不完全相同，所以上表里的走线段 / 过孔数量重跑后会有小幅变化，
飞线 0、DRC 0 违规这两项是稳定的。

## 演示视频

```bash
node tools/media.js          # 输出 out/demo.mp4
```

视频由 `tools/media.js` 生成：把 `out/<案例>-media/` 里的原理图与 PCB 截图、
`docs/evidence/` 里的真实终端输出和 `out/` 里的实测数据排成幻灯片，用 `sharp` 渲染、`ffmpeg` 编码。
素材由 `node tools/build.js <spec> media` 从 EDA 导出。视频里的终端输出全部读自证据文件，没有手写的假输出。

## 目录结构

```
tools/build.js          流水线主体，13 个阶段
tools/media.js          演示视频合成
designs/*.json          3 份电路规格
designs/negative/       故意做坏的反例，验证闸门会拦停
tests/offline.js        离线自检
tests/e2e.js            端到端测试
out/                    每个阶段的原始返回 + 导出的 Gerber/BOM/坐标 + 演示视频
docs/evidence/          真实跑出来的终端输出
docs/目标验收表.md      验收标准与实测证据
```

## 已知限制

- 3D 光追渲染在无头环境下不可用：`pcb_RayTracerEngine.init()` 实测 30 秒内不返回，
  流水线按超时跳过，Gerber 照常导出
- 截图与光追这类 API 在无头环境下可能永不返回，所以 `media` 阶段给每个调用都套了 JS 侧超时，
  一个卡住不会拖死整个阶段
- 流水线只产出制造文件，不负责下单；打板需在嘉立创下单平台完成
- 闸门只覆盖连线、原理图校验、PCB 校验三处；建工程、放置、布局、布线、导出只记录结果，不拦截

## 参考与致谢

- 嘉立创EDA专业版内置的 `lceda-pro` CLI 与 Source API 是本项目唯一的执行手段，
  器件库、DRC、自动布局布线、Gerber 导出全部由客户端完成
- 官方 CLI 文档与官方 Skill 只作为接口参考阅读，本仓库没有复制或改写其代码

