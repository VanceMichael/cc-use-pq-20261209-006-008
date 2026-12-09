# 场边比赛技术台

技术台从本地二进制文件接收场边记录。它依照赛程、名单和事件顺序复核换人、进球与判罚。确认结束的比赛参加小组积分，未结束的比赛只显示技术记录。所有示例均为合成；本项目不连接真实赛场、报名系统或比分平台。

## 启动

使用 Node.js 22.15 或较新 22.x，安装锁定依赖后执行 `npm test`，或者执行 `npm run build && npm run acceptance`。验收会生成本地比赛文件，演示坏包隔离、比赛归档、成绩复查以及查询换人。程序是离线命令行工具。`npm run catalog-demo` 额外演示双组目录定点复核、截断拷贝隔离、256 KiB 读取预算与旧目录换用补齐档案。

## 日常工作

- `npm start -- pack MATCH-JSON BUNDLE` 将编辑记录转换为比赛包，`inspect BUNDLE` 显示解析后的事件。
- `npm start -- archive SCHEDULE ARCHIVE [BUNDLE...]` 检查场地登记和全部来件后合并原始证据。完全相同的场边档案可重发，同一设备序号的不同内容或同一比赛的两份不同档案需人工处理。检查不通过时原输出不被替换。归档成功后会在 `ARCHIVE` 旁同步写出 `ARCHIVE.catalog.json` 总档案目录；也可用 `catalog ARCHIVE CATALOG` 随时为已有合档另存目录。
- `npm start -- catalog ARCHIVE CATALOG` 读取合档框架，记录赛程、每条比赛字节流的绝对偏移、长度与内容摘要，生成带整体校验和的 JSON 目录。目录是可单独拷贝的小文件；查询命令的 `ARCHIVE` 位置既可以传 PSAR 合档，也可以传该目录（按内容自动识别）。传目录时优先使用目录同目录下的同名合档拷贝，其次使用目录记录的路径。
- `npm start -- inventory ARCHIVE` 复核已归档比赛、来源大小和重复次数；传入目录时只汇总目录元数据，不读取比赛字节。
- `npm start -- review ARCHIVE REPORT` 产生可复算的 JSON，`check ARCHIVE REPORT` 核对历史报表与源材料，发现不同返回退出码 2。传入目录时按目录定点读出全部可核验成员，损坏成员隔离为未核实而不参与报表。
- `npm start -- group ARCHIVE GROUP` 查询小组积分、比赛状态和比分来源。已完赛按胜三分、平一分、负零分排列，依次比较积分、净胜球、进球。相同数值按球队编号稳定展示。传目录时输出额外带 `verification` 行，列出该组已核实完赛、仍在进行与未核实的场次。`qualify ARCHIVE GROUP SLOTS` 只在排定比赛均核实结束时给出确定晋级人选，晋级边界同分时列出待决队；组内存在未核实比赛时 `complete` 为 false、`definite` 为空，并在 `unverified` 与 `verification.unverified` 中列明场次。
- `npm start -- timeline ARCHIVE MATCH FIRST LAST` 按包含起止序号的范围回看，`score-at ARCHIVE MATCH SECOND` 查询某秒内行动结束后的比分。相同时钟秒按事件顺序记录。传入目录时只定点读取目标场次（外加 4 字节长度前缀），输出附 `readAccounting`（实际归档读取字节、次数、256 KiB 预算与判定）。`action ARCHIVE_OR_CATALOG MATCH SEQUENCE` 直接调出指定比赛第几条动作、动作后比分与归属（球队/球员/受益方/换入换出）。
- `npm start -- verify ARCHIVE_OR_CATALOG [GROUP]`（别名 `status`）逐场核验并给出 `unverifiedGroups`/`completeGroups` 与每组 `verifiedFinal`、`verifiedOpen`、`unverified`（含 `unreadable`、`checksum`、`mispointed` 等原因）；这是“哪些小组仍有未核实赛果”的固定出口。
- `npm start -- players ARCHIVE MATCH` 查看换人和红黄牌影响下的个人在场时间，`bench ARCHIVE TEAM` 查看换人出处，`discipline ARCHIVE [GROUP]` 汇总已完赛的处罚，`lead ARCHIVE MATCH` 查询领先时间，`team ARCHIVE TEAM` 查询积分证据和赛程。这些命令同样接受目录路径。
- `npm start -- compare BEFORE-ARCHIVE AFTER-ARCHIVE` 比较同一参赛范围两次检查的名次、比分变化与原始来源。

## 资料契约

赛程 JSON 的 `teams` 每项有 `id`、`group`、`name`、`sheet`。名单项包含运动员编号 `id`、球衣号 `jersey`、名字 `name`、资格标识 `eligible`。一场比赛有 `id`、`home`、`away`、独立登记号 `recorder`、半场时长 `half`、比赛时间上限 `maximum`、换人上限 `substitutions`、两队首发球衣号数组 `selections`。比赛组别取自球队。相同赛程中每两支队只安排一次交锋。

单场编辑记录声明 `match`、`recorder`、`serial` 及按写入顺序排列的 `actions`。每项有 `kind`、`second` 和可选的 `sequence`。阶段动作为 `start`、`half`、`resume`、`finish`。开场在零时刻，休息采用停止的比赛时钟，进球按当前有效球员确认，乌龙计入对方；换入者必须有资格且未曾上场。已被红牌或同场两黄罚下的球员不能参与后续动作。具体字段可参考 `examples/sample.ts`。

单场包与证据合档分别带有版本、小端长度、内部条目范围和内容摘要。非法字段、截断、额外尾部、声明冲突均有独立报错。摘要供离线发现不一致，在信任的本地环境使用。已知设备许可取自另行准备的赛程资料。

## 总档案目录与定点复核契约

`catalog` 生成的目录是 `pitch-side-archive-catalog` v1 JSON：含绑定信息（合档路径、文件名、字节数、前 12 字节框架头、合档摘要）、已校验赛程、每场一条 `entries`（主范围与全部重复 `ranges`、设备序号、包摘要）以及按合档顺序排列的 `members`，末字段 `checksum` 是对其余规范化 JSON 的 SHA-256。目录本身损坏（JSON 非法、校验和不符、字段越界）时任何查询都不得认定结果。

- **读取预算**：已有目录时，复核一场首尾完整且包大小不超过 128 KiB 的比赛，只读取该场的 4 字节长度前缀与包体，从归档实际读取的总字节（按 `FileHandle.read` 返回值累计）不超过 256 KiB；CLI 输出 `readAccounting`，库层可用 `FileRangeSource.accounting` 或 `BufferRangeSource` 核验。目录文件自身的读取不计入归档字节。
- **逐条验证**：定点读出的字节必须同时满足长度前缀一致、比赛包自身框架与尾摘要正确、包摘要等于目录条目、包内 `match` 等于目录场次、设备登记与赛程规则全部通过 `play()`。目录错指其他场次、摘要不符、范围越界或尾部读不全时，该场判为未核实；`timeline`/`score-at`/`action` 等单场查询以退出码 1 拒绝，绝不返回推测比分。
- **坏包隔离与小组责任**：`verify` 按赛程逐场核验并聚合到小组。某场所在小组只要存在未核实场次，该组 `qualify` 不得给出确定名额；其他小组的完整证据不能跨组借用。摄影组、纪律组只查一场时，目标场完整即可作答，同时 `verify` 仍会指出其余小组的未核实赛果。
- **完整与局部一致**：目录单场复核复用与 `review`/`audit` 完全相同的 `parseLeague`、`admission`、`play` 推演，因此目录回看的事件、比分、进球归属、换人出处与整档复核逐项一致；`timeline` 的入口/出口比分与 `score-at` 也来自同一视图。
- **反复查询与旧目录**：同一会话内重复查同一场命中已核验视图缓存，不再读归档。旧目录配合后来补齐的合档时，若旧条目对应的字节范围与摘要仍逐项吻合（典型情况是新证据追加在末尾、旧范围不变），旧条目照常可复核；新增场次不在旧目录中，`verify` 会列为缺目录条目，用 `catalog` 对新合档重新生成目录即可全覆盖。目录绑定的合档大小/框架头变化会在 `archiveBinding` 中显式报告，但不影响范围与摘要仍逐项吻合的条目。
