---
title: "MySQL 底层原理与 SQL 优化：一条语句背后的完整链路"
description: "从 Server 与 InnoDB 架构出发，串起 B+ 树、Buffer Pool、三大日志、Doublewrite、MVCC、锁与死锁、Online DDL、索引与慢 SQL 优化、主从复制和分库分表。"
sidebar:
  order: 3
date: 2025-12-11
lastUpdated: 2026-12-03
---

MySQL 的一条更新语句会依次经过 Server 层、InnoDB 索引与 Buffer Pool、undo log、redo log 和 binlog；一条查询快不快，则取决于优化器选择的访问路径、扫描行数、回表次数、排序和锁等待。把存储结构、内存缓冲、日志持久化、并发控制和执行计划串成一条因果链，就能讲清绝大多数底层原理与线上性能问题。

下文以一张订单表 `orders` 贯穿全部机制（SQL 语法与默认行为基于 [MySQL 8.4 官方文档](https://dev.mysql.com/doc/refman/8.4/en/)）：

```sql
CREATE TABLE orders (
    id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    created_at DATETIME NOT NULL,
    version INT NOT NULL DEFAULT 0,
    PRIMARY KEY (id)
) ENGINE = InnoDB;
```

## 1. MySQL Server 和存储引擎各做什么

MySQL 分两层：**Server 层**负责连接、解析、优化、执行协调和 binlog；**存储引擎层**负责数据与索引的实际存储和读写。插件式架构让不同表可以选不同引擎，但业务表几乎统一使用 InnoDB。

![MySQL Server 与 InnoDB 的查询、更新链路](/images/java/middleware/mysql/01-architecture.svg)

### 1.1 一条查询语句怎样跑完

```sql
SELECT id, status, amount
FROM orders
WHERE user_id = 42
ORDER BY id DESC
LIMIT 10;
```

语句按顺序经过以下组件：

1. **连接器**：建立 TCP 会话、校验账号密码并读取用户权限。连接池复用的是长连接，权限变更通常只对新建连接生效。
2. **分析器**：词法分析拆出关键字、表名和列名，语法分析生成抽象语法树；预处理阶段核对表与列是否存在，并检查访问权限。**MySQL 8.0 已彻底移除 Query Cache**（命中率低且表一更新就整表失效），不要再把它画进执行链路。
3. **优化器**：结合索引与统计信息做基于成本（CBO）的决策，包括选哪个索引、多表 Join 顺序、子查询改写等。
4. **执行器**：调用存储引擎接口逐行取数据，完成引擎层未做完的过滤、排序（如 `filesort`）和汇总，再返回客户端；更新提交时还负责写入 Server 层的 binlog。
5. **InnoDB**：沿 B+ 树定位索引记录，按页号向 Buffer Pool 请求页（命中直返，未命中读盘）；二级索引缺少所需字段时按主键回表读聚簇索引。

排查执行路径时，`EXPLAIN` 展示优化器**准备怎样执行**；`EXPLAIN ANALYZE` 会**实际执行语句**并输出真实扫描行数、循环次数和耗时，分析写语句或线上大查询时要注意副作用。

### 1.2 为什么默认选 InnoDB 而不是 MyISAM

| 对比维度 | InnoDB（默认） | MyISAM |
| --- | --- | --- |
| 事务与 ACID | 支持，具备 redo/undo 崩溃恢复能力 | 不支持事务，异常宕机容易损表 |
| 锁粒度与并发 | 支持行级锁与 MVCC，读写互不阻塞 | 仅支持表级锁，写入会阻塞全表读写 |
| 索引与数据组织 | 聚簇索引，主键叶子页直接保存整行 | 非聚簇索引，索引与数据文件分离，叶子存行地址 |
| 外键约束 | 支持 | 不支持 |
| `COUNT(*)` | 不缓存总行数，按索引扫描统计 | 元数据维护表级行数，无 `WHERE` 时 O(1) 返回 |

另有 `MEMORY` 引擎把数据存在内存中（重启丢数据、支持 Hash 索引），只偶尔用于可丢失的临时中间表；线上持久化业务表统一使用 InnoDB。

## 2. 数据页和 B+ 树怎样组织订单

InnoDB 按**页（Page）**管理磁盘空间和 Buffer Pool 缓存，默认页大小 `innodb_page_size = 16KB`（初始化实例时可设为 4KB ~ 64KB，之后无法直接在线修改）。16KB 是在单次磁盘 I/O 吞吐、B+ 树扇出和随机更新写放大之间的经验平衡。

![InnoDB 数据页、聚簇索引和二级索引](/images/java/middleware/mysql/02-pages-btree.svg)

### 2.1 数据页和索引页的关系

B+ 树的内部节点和叶子节点都存放在 16KB 的页中，页内记录按索引键有序，同层页之间通过双向链表连接：

- **聚簇索引叶子页**保存完整行记录，即常说的数据页。
- **二级索引叶子页**只保存「二级索引列 + 对应主键」，不保存整行。
- **内部页**只保存「路由键 + 子页指针」，不存业务数据，以便塞进尽量多的分支指针。

### 2.2 为什么是 B+ 树，3 层为什么能存约 2000 万行

可以做一次直观估算：

- **非叶子节点（内部页）**：一页 16KB，假设主键 `id` 是 8 字节 `BIGINT`，子页指针 6 字节，每条路由项约 14 字节，单页可放 \(16384 / 14 \approx 1170\) 个指针。
- **叶子节点（数据页）**：假设每条订单行约 1KB，一个 16KB 叶子页大约存 16 行记录。
- **3 层 B+ 树总容量**：根页（第 1 层）→ 中间页（第 2 层）→ 叶子页（第 3 层），大约可容纳 \(1170 \times 1170 \times 16 \approx 2190\) 万行。

这意味着两千万行的大表，按主键查一行只需定位 3 个页；根页和中间页常驻 Buffer Pool 时，最多 1 次磁盘 I/O 就能命中。这也是业内常把单表 2000 万行当作关注归档或拆表的经验水位之一（真实阈值仍取决于单行大小和热点内存占比）。

对比其他数据结构，B+ 树同时兼顾了点查、范围查和磁盘 I/O：

- **vs 二叉平衡树 / 红黑树**：二叉树每个节点只有 2 个分支，两千万行树高约 24 层，磁盘 I/O 次数不可接受；B+ 树是高扇出多路树，3~4 层即可覆盖。
- **vs B 树**：B 树内部节点也存完整行数据，单个内部页能放的指针数骤降、树更高；且叶子间没有双向链表，范围扫描必须反复回溯父节点。
- **vs Hash**：等值查询 O(1)，但无序，无法支持 `>`、`<`、`BETWEEN`、`ORDER BY` 和最左前缀匹配。

### 2.3 聚簇索引、回表、覆盖索引与主键设计

每张 InnoDB 表**有且仅有一棵聚簇索引**，选择顺序为：

1. 显式定义的 `PRIMARY KEY`。
2. 若无主键，选第一个所有列都为 `NOT NULL` 的唯一索引。
3. 都没有，InnoDB 自动生成隐藏的 6 字节自增 `ROW_ID` 建聚簇索引。

假设为 `orders` 建立联合二级索引：

```sql
CREATE INDEX idx_user_status_id ON orders (user_id, status, id);
```

- **覆盖索引**：执行 `SELECT id, status FROM orders WHERE user_id = 42 AND status = 1` 时，所需列全部在二级索引叶子中，直接返回，零回表。
- **回表**：若改为 `SELECT id, status, amount ...`，二级索引里没有 `amount`，InnoDB 必须取出主键 `id`，**重新从聚簇索引根页查一遍**拿到整行。少量记录回表很划算；一旦满足条件的行数过多（如超过表数据一定比例），优化器会放弃二级索引，直接全表扫描聚簇索引。

**主键设计为什么推荐短、自增或趋势递增（如 `BIGINT AUTO_INCREMENT` 或雪花 ID）？**

- **省空间**：主键会复制到每一张二级索引的叶子节点。用 36 字节字符串 UUID 当主键，会让所有二级索引急剧膨胀、缓存页数减少。
- **减少页分裂**：顺序插入只往最右侧叶子页追加，页利用率高；完全随机的 UUID 会频繁插入已有数据页中间，触发大量页分裂与磁盘碎片。

### 2.4 索引分类边界

| 分类维度 | 常见类型 | 说明 |
| --- | --- | --- |
| 物理组织 | 聚簇索引、二级索引（非聚簇） | 决定叶子存整行还是存「索引键 + 主键」 |
| 约束用途 | 主键索引、唯一索引、普通索引 | 唯一索引增加唯一性检查，写路径无法走 Change Buffer |
| 列组合 | 单列索引、联合索引、前缀索引、函数索引 | 联合索引按列顺序排序；前缀索引用于长字符串 |
| 查询匹配关系 | 覆盖索引 | 不是独立索引类型，而是查询所需列全部命中当前索引的状态 |

## 3. Buffer Pool 里不只有数据页

InnoDB 读写都不直接操作磁盘文件，而是围绕内存中的 **Buffer Pool** 展开：读命中直接返回，未命中才从磁盘加载 16KB 页；写先改内存页标为脏页，再由后台线程异步刷回表空间。

![Buffer Pool、Change Buffer 与自适应哈希索引](/images/java/middleware/mysql/03-memory.svg)

### 3.1 改进 LRU：为什么全表扫描不会冲垮热点页

普通 LRU 只要读入一个页就放到链表头，一次全表扫描或备份就会把大量只用一次的冷页顶到前面，把业务热点页全部挤出内存。

InnoDB 使用**分代（midpoint）LRU**：

- 链表按默认 **5/8 young（热区）+ 3/8 old（冷区）** 划分。
- 从磁盘新读入的页先插入 **old 区头部**，而不是整个链表头部。
- 页在 old 区停留时间超过 `innodb_old_blocks_time`（默认 1000ms）后再次被访问，才会被晋升到 young 区头部；全表扫描对同一页的读取往往在几毫秒内完成，不会触发晋升，很快从 old 区尾部被淘汰。

线上一般将 `innodb_buffer_pool_size` 设为专用数据库主机物理内存的 60%~75%，并配合多实例 `innodb_buffer_pool_instances` 降低内部锁争用，同时给操作系统和会话排序留出余量，避免触发 swap。

### 3.2 脏页与刷脏：为什么平时很快的 SQL 偶尔抖动

更新数据页后，Buffer Pool 中的页与磁盘不一致，称为**脏页（Dirty Page）**。InnoDB 采用 **WAL（Write-Ahead Logging）** 思想：事务提交只需保证 redo log 落盘，脏页留给后台线程批量合并刷盘，将随机写转化为顺序写。

但以下 4 种时机触发刷脏，其中前两种会导致线上 SQL 偶发抖动（突然从几毫秒飙到几百毫秒）：

1. **redo log 写满**：循环写的 redo 追上 checkpoint，必须暂停更新、同步推进脏页刷盘来腾出日志空间。
2. **Buffer Pool 内存不足**：需要淘汰页时如果挑到脏页，必须先刷盘再复用（高并发下要控制脏页比例 `innodb_max_dirty_pages_pct`）。
3. **后台空闲刷脏**：系统压力低时后台线程持续平滑清理。
4. **实例正常关闭**：全部脏页落盘，加快下次启动速度。

### 3.3 Change Buffer 与自适应哈希（AHI）

这两个结构同样位于 Buffer Pool 内存区域内，各自优化特定路径：

- **Change Buffer**：当更新或插入**非唯一二级索引**、且目标索引页不在内存时，先将变更暂存在 Change Buffer，等以后该页被读入内存再合并（merge），省去写入时的随机读盘。唯一二级索引必须立即读页校验是否重复，因此无法使用 Change Buffer。注意 **MySQL 8.4 已将 `innodb_change_buffering` 默认值改为 `none`**（SSD 普及后随机读成本降低，且合并时的额外复杂度和 I/O 尖刺收益变小）。
- **自适应哈希索引（AHI）**：InnoDB 监控到某些 B+ 树热点页频繁按相同前缀做等值查询时，自动在内存里建 Hash 索引实现 O(1) 定位。它只支持等值查询、不支持范围扫描；高并发写负载下可能引起内部锁争用，需要结合压测评估 `innodb_adaptive_hash_index` 开关。

## 4. undo、redo、binlog 和 Doublewrite 为什么缺一不可

InnoDB 与 MySQL Server 协作时，每类日志各司其职，缺一不可：

| 日志 | 所属层次 | 核心内容 | 主要用途 |
| --- | --- | --- | --- |
| undo log | InnoDB | 修改前的逻辑逆操作信息 | 事务回滚（原子性）+ MVCC 历史版本链 |
| redo log | InnoDB | 数据页物理/逻辑变更记录 | 崩溃恢复（持久性），支撑 WAL 延迟刷脏 |
| binlog | Server 层 | 数据库结构与行变更逻辑事件 | 主从复制、全量备份后的时间点恢复（PITR） |
| relay log | Replica 从库 | 从主库拉取、待重放的 binlog 事件 | 解耦主从网络传输与本地重放 |
| slow log | Server 层 | 超过阈值的慢 SQL 及执行统计 | 慢查询监控与优化入口 |
| error log | Server 层 | 启动、崩溃、警告与死锁/异常记录 | 实例故障定位 |

![一条 UPDATE 的日志与两阶段提交链路](/images/java/middleware/mysql/04-update-logs.svg)

### 4.1 一条 UPDATE 怎样落盘

```sql
START TRANSACTION;
UPDATE orders SET status = 2 WHERE id = 1001;
COMMIT;
```

简化后的完整链路如下：

1. 执行器通过 InnoDB 按主键定位 `id = 1001` 的当前记录，并加上行排他锁（X 锁）。
2. InnoDB 先将旧值（`status = 1` 等）写入 **undo log**，用于回滚和 MVCC 快照读。
3. 若目标页不在 Buffer Pool 则先从磁盘读入，随后修改内存页数据并标为脏页。
4. InnoDB 将页变更记录写入 **redo log**，提交阶段标记为 **prepare** 状态并按策略刷盘（两阶段提交第一阶段）。
5. Server 层将完整事务事件写入 **binlog** 并按策略刷盘。
6. InnoDB 将 redo log 标记为 **commit**，释放行锁并向客户端返回成功（两阶段提交第二阶段）；脏数据页则交给后台稍后刷回 `.ibd`。

### 4.2 为什么需要两阶段提交（2PC）

redo log 在引擎层，binlog 在 Server 层，如果不做协调，写完一份时崩溃就会造成**主从数据不一致或恢复丢数据**：

- **先写 redo 直接 commit，再写 binlog 崩了**：主库重启后靠 redo 恢复了 `status = 2`，但 binlog 没记录，从库或按 binlog 恢复出的库里仍是 `status = 1`。
- **先写 binlog，再写 redo 崩了**：从库收到了 `status = 2`，但主库重启后没有 redo 恢复，主库仍是 `status = 1`。

两阶段提交把两者绑成一个原子决定，崩溃重启时按 redo 里的 XID（事务标识）核对 binlog：

- **redo 是 prepare，binlog 里没有完整事务**：直接回滚该事务，主从都未生效。
- **redo 是 prepare，binlog 里已有完整事务**：自动补齐 commit，主从都生效。

并发高时，MySQL 通过 **组提交（Group Commit）** 将多个并发事务的日志合并一次 `fsync`，在保证一致性的同时大幅降低磁盘刷盘次数。

### 4.3 redo log 与 binlog 的区别

- **职责不同**：redo log 面向 InnoDB 崩溃恢复，保证已提交但未刷盘的脏页不丢失；binlog 面向主从同步和归档恢复，所有存储引擎通用。
- **写入方式不同**：redo log 是固定大小的**循环写**（`write pos` 向前写，`checkpoint` 随脏页刷盘向后推进，两者追上就会触发刷脏）；binlog 是**追加写**，写满切新文件并按过期策略清理。
- **binlog 三种格式**：
  - `ROW`（生产默认）：记录每一行变更前后的值，主从重放最安全，不会因 `NOW()`、`UUID()` 等非确定性函数导致主从漂移，代价是批量改表时日志体积较大。
  - `STATEMENT`：记录原始 SQL，体积小，但非确定性函数和部分触发器/函数可能导致主从不一致。
  - `MIXED`：由 Server 自动在两者间切换。

### 4.4 有了 redo log，为什么还需要 Doublewrite Buffer

这是高频底层追问。**redo log 无法修复“已经写坏的数据页”**。

InnoDB 一页是 16KB，而操作系统文件系统块通常是 4KB。后台刷脏页时，如果刚把 16KB 的前 8KB 写进 `.ibd` 机器就突然断电，磁盘上会留下一个半新半旧的损坏页（**Partial Page Write，页断裂**）。redo log 记录的是“在某个完整页的偏移量 X 处做了什么修改”，面对一个本身已经损坏的页，redo 根本无法安全重放。

**Doublewrite Buffer（双写缓冲）** 解决了这个问题：

1. 刷脏页前，先把完整 16KB 脏页顺序写入磁盘上独立的双写缓冲区域（连续 I/O 很快）。
2. 再将脏页写入真正的 `.ibd` 表空间。
3. 如果写 `.ibd` 时断电导致页断裂，重启时 InnoDB 先从双写缓冲拷回完好的原始页，再重放 redo log 恢复最新提交。

### 4.5 双 1 刷盘配置

持久化级别由两个核心参数共同决定：

| 参数 | 值 | 含义与风险 |
| --- | --- | --- |
| `innodb_flush_log_at_trx_commit` | `1`（推荐） | 每次提交都将 redo 写入并 `fsync` 落盘，最安全 |
| `innodb_flush_log_at_trx_commit` | `2` | 每次提交只写到 OS Page Cache，每秒刷盘；MySQL 挂不丢，宿主机断电可能丢约 1s 数据 |
| `innodb_flush_log_at_trx_commit` | `0` | 留在 Log Buffer 每秒写并刷盘；MySQL 崩溃即可能丢约 1s 数据 |
| `sync_binlog` | `1`（推荐） | 每次提交组都 `fsync` 刷盘 binlog；设为 `0` 或 `N>1` 提升吞吐但机器宕机可能丢 binlog |

金融、订单等核心交易库通常坚持 **双 1（`1` + `1`）**；日志、统计等允许丢极少量数据的场景可权衡放宽以换取写吞吐。

## 5. 事务、隔离级别和 MVCC 怎样配合

事务的 **ACID** 分别由不同机制托底：

- **原子性（A）**：靠 **undo log** 实现，事务失败或回滚时逆向撤销所有修改。
- **持久性（D）**：靠 **redo log + 双 1 刷盘 + Doublewrite** 实现。
- **隔离性（I）**：靠 **MVCC（非锁定读）+ 锁机制（当前读）** 共同实现。
- **一致性（C）**：是最终目标，由 A、I、D 与表约束、业务代码共同保证。

### 5.1 四种隔离级别与三大并发问题

先分清三个容易混淆的现象：

- **脏读**：读到了其他事务**尚未提交**的修改（对方一旦回滚，读到的是无效数据）。
- **不可重复读**：同一事务内两次读**同一条记录**，因为其他事务**提交了修改（UPDATE）**，导致前后值不一致。
- **幻读**：同一事务内按同一条件两次查询，因为其他事务**提交了新增（INSERT）或删除**，结果集多出或少了行。

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | InnoDB 行为说明 |
| --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 可能 | 可能 | 可能 | 几乎不用 |
| READ COMMITTED（RC） | 不会 | 可能 | 可能 | 每条普通 `SELECT` 生成新 Read View；通常无间隙锁 |
| REPEATABLE READ（RR，默认） | 不会 | 不会 | 很大程度避免，但仍有边界 | 事务复用首次普通 `SELECT` 的 Read View；当前读加 Next-Key 锁 |
| SERIALIZABLE | 不会 | 不会 | 不会 | 普通 `SELECT` 转为锁定读，并发最差 |

### 5.2 MVCC：版本链与 Read View 怎样判断可见性

InnoDB 聚簇索引每行记录都自带两个关键隐藏列：

- `DB_TRX_ID`：最近一次修改该行的事务 ID。
- `DB_ROLL_PTR`：回滚指针，指向 undo log 中该行的上一个历史版本，多个历史版本串成**版本链**。

普通 `SELECT`（快照读）不加锁，而是通过 **Read View** 判断版本链上哪一个版本对自己可见。Read View 包含四个关键字段：

- `creator_trx_id`：创建该视图的当前事务 ID。
- `m_ids`：创建视图那一刻，系统中所有**活跃（未提交）**读写事务 ID 集合。
- `min_trx_id`：`m_ids` 中的最小值。
- `max_trx_id`：创建视图时系统将要分配给下一个事务的 ID（高水位）。

![MVCC 版本链与 Read View 可见性判断](/images/java/middleware/mysql/05-mvcc-read-view.svg)

遍历版本链时，按以下四条规则逐个检查版本的 `trx_id`，**命中第一个可见版本即返回并停止遍历**：

假设当前事务 `creator_trx_id = 70`，创建 Read View 时 `m_ids = {60, 70, 80}`，`min_trx_id = 60`，`max_trx_id = 100`：

| 版本 `trx_id` | 可见性 | 原因 |
| --- | --- | --- |
| `70` | 可见 | 等于 `creator_trx_id`，能看到本事务自己的修改 |
| `55` | 可见 | `< 60`（小于最小活跃 ID），创建视图前早已提交 |
| `100` | 不可见 | `≥ 100`（达到高水位），创建视图后才开启的事务 |
| `60`、`80` | 不可见 | 落在 `[60, 100)` 且在 `m_ids` 中，创建视图时未提交 |
| `90` | 可见 | 落在 `[60, 100)` 且不在 `m_ids` 中，创建视图前已提交 |

**RC 与 RR 的核心区别只在于 Read View 的生成时机**：

- **RC**：每次执行普通 `SELECT` 都会重新生成一个新的 Read View，因此能立刻看到其他事务刚提交的修改。
- **RR**：只在事务内**第一次执行普通 `SELECT`** 时生成 Read View，之后整个事务的普通 `SELECT` 都复用这份视图，从而实现可重复读。

### 5.3 RR 到底有没有彻底解决幻读？

面试极易被追问这个细节。**RR 在纯快照读下不会看到新插入的行，在纯当前读下靠 Next-Key 锁阻止新行插入，但“快照读 + 当前读”混用时依然会出现幻读现象**：

假设 `orders` 中目前没有 `id = 2000` 的订单：

| 时序 | 事务 A（RR） | 事务 B（RR） | 说明 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 2000;`（空） | | 事务 A 建立 Read View |
| 2 | | `INSERT INTO orders(id, user_id, status, ...) VALUES (2000, 42, 1, ...); COMMIT;` | 事务 B 插入并提交 |
| 3 | `SELECT * FROM orders WHERE id = 2000;`（仍为空） | | 复用旧 Read View，B 不可见 |
| 4 | `UPDATE orders SET status = 2 WHERE id = 2000;`（影响 1 行！） | | **当前读**改到了 B 提交的新行，并将该行 `DB_TRX_ID` 改成了 **A 自己** |
| 5 | `SELECT * FROM orders WHERE id = 2000;`（查到了 1 行！） | | 再次快照读时发现 `trx_id == creator(A)`，**原本看不见的新行突然出现了** |

避坑原则：如果业务要求严格避免幻读，事务一开始就用 `SELECT ... FOR UPDATE` 走当前读（锁住目标范围），不要先快照读再写。

### 5.4 快照读、当前读与长事务危害

- **快照读**：普通 `SELECT`，在 RC/RR 下走 MVCC 不加行锁。
- **当前读**：`UPDATE`、`DELETE`、`INSERT`、`SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`，必须读取最新已提交版本并加锁。
- **长事务的危害**：只要有一个未提交的事务（**包括只读长事务**）一直持有旧 Read View，InnoDB 的 purge 线程就不敢清理该视图之后产生的 undo 历史版本，导致 undo 表空间持续膨胀、版本链过长拖慢查询，还可能长期占锁引发大面积阻塞。

## 6. InnoDB 锁、死锁与 Online DDL

**InnoDB 行锁锁的是索引记录及其间隙，而不是表里的物理行。** 一条 SQL 到底锁多少范围，由隔离级别、是否命中索引以及索引是否唯一共同决定。

![记录锁、间隙锁与 Next-Key 锁的范围](/images/java/middleware/mysql/06-locks.svg)

### 6.1 表级锁：意向锁与元数据锁（MDL）

- **意向锁（IS / IX）**：事务在给某行加共享锁 S 或排他锁 X 前，InnoDB 会自动先给表加意向共享锁 `IS` 或意向排他锁 `IX`。`IS` 和 `IX` 彼此兼容，不会锁整表；它们的唯一作用是让后续申请整表锁（如 `LOCK TABLES`）时直接检查表级意向锁，不用逐行遍历全表看有没有行锁。
- **元数据锁（MDL）**：Server 层自动维护。所有增删改查自动加 **MDL 读锁**（互不阻塞），修改表结构（`ALTER TABLE` 等 DDL）需要 **MDL 写锁**（与读写锁都互斥）。

### 6.2 四种行级锁与 RR 加锁规律

假设某索引上有键值 `10、11、13、20`：

- **记录锁（Record Lock）**：只锁单条索引记录本身，如 `10`。
- **间隙锁（Gap Lock）**：只锁两条记录之间的开区间，如 `(10, 11)`，防止其他事务往间隙里插入新值。**间隙锁之间彼此兼容**（两个事务可以同时锁住同一个间隙）。
- **临键锁（Next-Key Lock）**：记录锁 + 该记录前面的间隙，左开右闭，如 `(11, 13]`。它是 RR 下当前读的默认加锁单位，用于阻挡范围内的幻读插入。
- **插入意向锁（Insert Intention Lock）**：`INSERT` 执行前申请的特殊间隙锁。**多个事务在同一间隙申请插入意向锁彼此兼容，不会互相阻塞**；它只会被其他事务已经持有的间隙锁 / Next-Key 锁（或唯一键冲突）阻塞。

**RR 下的核心加锁规律（面试高频）**：

1. **唯一索引等值命中**：Next-Key 锁退化为**记录锁**，只锁该记录本身，不锁间隙。
2. **唯一索引等值未命中**：退化为该不存在值所在区间的**间隙锁**。
3. **非唯一索引或范围查询**：加 **Next-Key 锁**，并对扫描边界右侧间隙加间隙锁，防止新记录插进查询范围。
4. **没有可用索引（或索引失效走全表扫描）**：沿聚簇索引扫描全表，每条记录和间隙都会被锁住，**效果近似锁全表**（但它本质仍是大量 Next-Key 锁，不是自动升级成表锁）。

对比 **RC 隔离级别**：普通查询和扫描**通常不加间隙锁**（仅外键和唯一性检查例外），且条件过滤后不匹配的行锁会被及时释放，因此互联网高并发业务中如果不需要严格 RR 语义，很多团队会显式改用 RC + `binlog_format = ROW` 来降低间隙锁死锁概率。

### 6.3 经典死锁复现与排查

死锁是指多个事务形成循环等待。下面是最常见的一类 **RR 间隙锁 + 插入意向锁死锁**：

假设 `orders` 中已有 `id = 10` 和 `id = 20`，不存在 `id = 15`：

| 时序 | 事务 A（RR） | 事务 B（RR） | 锁状态 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | | A 拿到间隙锁 `(10, 20)` |
| 2 | | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | 间隙锁兼容，B 也拿到间隙锁 `(10, 20)` |
| 3 | `INSERT INTO orders(id, ...) VALUES (15, ...);` | | A 申请插入意向锁，被 B 的间隙锁阻塞 |
| 4 | | `INSERT INTO orders(id, ...) VALUES (15, ...);` | B 申请插入意向锁，被 A 的间隙锁阻塞 → **死锁！** |

开启 `innodb_deadlock_detect`（默认开启）时，InnoDB 会立刻检测到循环等待，自动回滚代价较小的一个事务，另一个事务继续成功。

**排查与预防**：

- **排查**：执行 `SHOW ENGINE INNODB STATUS` 看 `LATEST DETECTED DEADLOCK` 段定位冲突 SQL 与索引锁；实时锁等待看 `performance_schema.data_locks` 和 `data_lock_waits`。
- **预防**：不同业务路径按**统一顺序**更新多行资源；尽量缩短事务，严禁在事务内调用外部 RPC / HTTP；确保更新条件命中高选择性索引缩小锁范围；业务代码对死锁错误（错误码 1213）做有界幂等重试；不需要间隙锁语义时可评估切换 RC 隔离级别。

### 6.4 乐观锁与悲观锁怎样选

- **悲观锁**：假设冲突多，先用 `SELECT ... FOR UPDATE` 锁住记录再修改。适合并发冲突高、临界区逻辑复杂且不能轻易重试的场景（如扣减库存/余额），但事务必须极短。
- **乐观锁**：假设冲突少，不长时间持锁，靠版本号 CAS 校验：

```sql
UPDATE orders
SET status = 2, version = version + 1
WHERE id = 1001 AND version = 7;
```

影响行数为 0 说明已被他人改过，应用层回读或有限重试。注意所有修改该行的入口都必须带上 `version` 校验，否则漏掉一条 SQL 就会击穿并发保护。

### 6.5 Online DDL 与大表加字段为什么容易把库拖垮

MySQL 8.0+ 执行 `ALTER TABLE` 支持三种算法：

| 算法 | 原理 | 对业务读写影响 | 典型场景 |
| --- | --- | --- | --- |
| `INSTANT` | 只改数据字典元数据，不拷表 | 毫秒级完成 | 表末尾加可空/带默认值列、改列默认值等 |
| `INPLACE` | 原地重建索引或表，期间记录增量修改日志 | 允许并发读写（仅开始和结束瞬间持 MDL 写锁） | 加二级索引、改列名 |
| `COPY` | 创建临时新表并逐行拷贝数据 | 阻塞写操作，耗时长、占翻倍磁盘 | 修改列数据类型、改主键 |

**大表加字段最经典的线上事故——MDL 排队雪崩**：即便用的是很快的 `INPLACE` 或 `INSTANT`，只要表上正好有一个**未提交的长事务**占着 MDL 读锁，`ALTER TABLE` 就会卡在等待 MDL 写锁上；而因为 MDL 队列讲究先来后到，**排在 `ALTER TABLE` 后面的所有普通 `SELECT` 和 `UPDATE` 都会被一并堵死**，几秒内打满应用连接池。

线上大表 DDL 规范：避开业务高峰、先用 `SHOW FULL PROCESSLIST` 确认无长事务、给 DDL 加 `lock_wait_timeout` 防长时间堵库；极大规模表或不支持 `INSTANT` 的变更，优先用 `gh-ost` 或 `pt-online-schema-change` 无锁变更。

## 7. 索引怎样设计，为什么会失效

索引设计的出发点不是单列区分度，而是**高频查询的过滤与排序模式**。

### 7.1 联合索引列顺序与最左前缀

假设核心查询是“查某用户的待支付订单并按创建时间倒序分页”：

```sql
CREATE INDEX idx_user_status_created ON orders (user_id, status, created_at);
```

联合索引的 B+ 树先按 `user_id` 排序，相同 `user_id` 再按 `status` 排序，相同 `(user_id, status)` 再按 `created_at` 排序。因此列顺序的一般规律是：

1. **等值过滤列放最前**（如 `user_id`、`status`），其中区分度更高、或更常单独查询的列排前面以便复用。
2. **范围过滤列放在等值列之后**（如 `created_at >= '...'`）。
3. **排序列与少量覆盖列放最后**，尽量消除 `filesort` 和回表。

关于最左前缀的两个高频误区：

- **`WHERE` 书写顺序不影响命中**：`WHERE status = 1 AND user_id = 42` 与 `WHERE user_id = 42 AND status = 1` 完全等价，优化器会自动重排。
- **范围条件之后不是“后面的列彻底废掉”**：遇到 `>`、`<`、`BETWEEN` 时，其后的列无法继续用来缩小 B+ 树的范围定位区间，但依然可以参与**索引条件下推（ICP）**过滤或**覆盖索引**。另外，如果前导列区分度极低（如性别、少量枚举状态），MySQL 8.0 优化器在满足条件时可能触发 **Index Skip Scan**，跳过前导列直接利用后续列，不必把所有缺最左列的情况都一刀切地说成必然全表扫描。

### 7.2 索引下推（ICP）怎样减少回表

看一个真正会触发 ICP 的场景。假设 `orders` 有联合索引 `(user_id, created_at, status)`，执行：

```sql
SELECT id, amount
FROM orders
WHERE user_id = 42
  AND created_at >= '2026-01-01'
  AND status = 1;
```

因为 `created_at >= '2026-01-01'` 是范围条件，`status = 1` 无法继续缩小 B+ 树的扫描区间：

- **没有 ICP**：InnoDB 先按 `(user_id = 42, created_at >= '2026-01-01')` 查出所有匹配主键，**逐条回表**把完整行交给 Server 层，再由 Server 层判断 `status = 1`。
- **开启 ICP（默认开启）**：因为 `status` 本身就在联合索引的叶子记录里，InnoDB 在存储引擎层直接先过滤 `status = 1`，**只有满足条件的记录才回表取 `amount`**，大幅减少回表 I/O。

在 `EXPLAIN` 的 `Extra` 列中，**`Using index condition`** 代表触发了索引下推，而 **`Using index`** 代表覆盖索引（完全不回表），面试常考两者的区别。

### 7.3 常见“索引失效”条件速查

以下全以 `orders` 表为例，区分“结构上无法利用前缀定位”与“成本上优化器放弃索引”：

| 写法或场景 | 原因与改写方式 |
| --- | --- |
| `WHERE YEAR(created_at) = 2026` 或 `id + 1 = 1001` | 对索引列做函数或计算会破坏原有有序性；改写成 `created_at >= '2026-01-01' AND created_at < '2027-01-01'` 或建函数索引 |
| `WHERE order_no LIKE '%9527'` | 前导通配符无法利用 B+ 树前缀有序性；`LIKE '2026%'` 可走范围扫描，中后段模糊检索交给搜索引擎 |
| 隐式类型 / 字符集转换 | 如字符串列 `order_no` 写成 `WHERE order_no = 1001`（MySQL 将字符串转数字，等价对索引列加函数）；保持参数类型与列定义、多表联查字符集一致 |
| `WHERE user_id = 42 OR amount = 100` | 若 `amount` 无索引，整条语句退化为全表扫描；两列均有索引时可能走 Index Merge，也可评估改写为 `UNION ALL` |
| `!=`、`<>`、`NOT IN`、`IS NOT NULL` | 不是语法上“绝对不能用索引”，而是往往匹配了表里大部分行，回表成本高于全表扫描，优化器主动放弃索引 |
| `IS NULL` | B+ 树可以索引 NULL，区分度高时正常走索引；字段设为 `NOT NULL` 主要是简化逻辑和减少 1 字节 NULL 位图开销 |
| 统计信息过期 | 大批量删改后优化器估算失真选错索引，可执行 `ANALYZE TABLE orders` 刷新统计信息 |

### 7.4 前缀索引与索引数量控制

- **前缀索引**：针对长字符串列（如备注、URL）可建 `INDEX idx_url (url(20))`，通过对比 `COUNT(DISTINCT LEFT(url, N)) / COUNT(*)` 找到区分度趋近完整列的最小长度。缺点是无法用于 `ORDER BY`、`GROUP BY` 和覆盖索引。
- **控制索引数量**：每多一张二级索引，每次 `INSERT / UPDATE / DELETE` 都要多维护一棵 B+ 树并增加写放大与内存占用。单表二级索引通常控制在 5 个左右，优先复用联合索引最左前缀，清理冗余索引（如已有 `(user_id, status)` 就删掉单独的 `(user_id)`）。

## 8. 慢 SQL 怎样排查和优化

排查慢 SQL 按**“发现 → 定位耗时点 → 看执行计划 → 改写验证”**四步闭环推进：

### 8.1 排查闭环与 EXPLAIN 前后对照

1. **找慢 SQL**：开启慢查询日志（`slow_query_log = ON`、`long_query_time` 按业务设 0.5~1s），聚合分析耗时最高与调用最频的模板 SQL。
2. **区分执行慢还是锁等待**：查 `SHOW FULL PROCESSLIST`，如果状态是 `Waiting for table metadata lock` 或在 `performance_schema.data_lock_waits` 中有阻塞，先解决锁和长事务，而不是盲目加索引。
3. **读懂 `EXPLAIN` 核心字段**：

| 字段 | 重点看什么 |
| --- | --- |
| `type` | 访问性能大致排序：`const`（主键/唯一等值）> `eq_ref`（Join 唯一匹配）> `ref`（非唯一等值）> `range`（范围）> `index`（全索引扫描）> `ALL`（全表扫描）。线上核心查询至少优化到 `range` / `ref` |
| `key` / `key_len` | 实际命中的索引，以及用到的字节长度（用于反推联合索引命中了前几列） |
| `rows` / `filtered` | 优化器估算的扫描行数与过滤后留存比例 |
| `Extra` | 好的信号：`Using index`（覆盖）、`Using index condition`（ICP）；警惕信号：`Using filesort`（额外排序）、`Using temporary`（临时表） |

以 `orders` 表的一条查询为例，看**优化前后的 `EXPLAIN` 直观变化**：

```sql
SELECT id, status, created_at
FROM orders
WHERE user_id = 42 AND status = 1
ORDER BY created_at DESC
LIMIT 20;
```

| 阶段 | 索引状态 | `type` | `key` | `rows`（估算） | `Extra` | 问题与改进 |
| --- | --- | --- | --- | --- | --- | --- |
| 优化前 | 无二级索引 | `ALL` | `NULL` | `2,000,000` | `Using where; Using filesort` | 扫全表 + 额外排序 |
| 加单列索引 | `(user_id)` | `ref` | `idx_user` | `15,000` | `Using where; Using filesort` | 大量回表 + 按时间重排 |
| 优化后 | `(user_id, status, created_at)` | `ref` | `idx_user_status_created` | `120` | `Backward index scan; Using index` | **零回表 + 免排序** |

修改后可用 `EXPLAIN ANALYZE` 核对真实耗时与扫描行数是否与估算一致。

### 8.2 `COUNT(*)`、`COUNT(1)`、`COUNT(id)`、`COUNT(col)` 的区别

这是面试必考题。因为 InnoDB 支持 MVCC，同一时刻不同事务能看到的行数不同，所以 **InnoDB 无法像 MyISAM 那样缓存表级总行数**，必须实时扫描统计。

四者的执行成本排序一般为：**`COUNT(*) ≈ COUNT(1) > COUNT(主键 id) > COUNT(普通可空列 col)`**：

- **`COUNT(*)`**：MySQL 专门优化，不取字段值，直接按行计数，优先选**体积最小的非聚簇索引**扫描（一页能装更多记录，I/O 更少），最推荐。
- **`COUNT(1)`**：不取字段值，每行放一个常量 `1` 判非空后计数，性能与 `COUNT(*)` 几乎一致。
- **`COUNT(id)`**：引擎需把 `id` 字段解析出来返回给 Server 层判断是否非空，比 `COUNT(*)` 多了一点字段取值开销。
- **`COUNT(col)`**：必须读取 `col` 的值并跳过 `NULL`；若 `col` 无索引则可能回表或全表扫描，最慢。

**千万级大表需要展示总数怎么办？** 精确计数靠事务内维护独立计数表（或 Redis 计数 + 异步对账）；不需要绝对精确时（如后台列表总页数估算），直接用 `EXPLAIN` 的估算行数或限制最大展示页数。

### 8.3 Join、排序与 `UNION` 优化

- **Join 优化**：
  - 优先保证**被驱动表（内表）的连接键有索引**，走 Index Nested-Loop Join；无索引等值连接时 MySQL 8.0 会用 **Hash Join**（内存构建哈希表，取代了老版本低效的 Block Nested-Loop）。
  - **“小表驱动大表”的“小”指的是 `WHERE` 过滤后参与 Join 的结果集小**，而不是原表总行数小。
  - 线上高并发核心接口一般限制在 3 张表以内 Join；超多表或跨库关联优先拆成多次点查在应用层组装，或适度冗余高频展示字段（同时设计好同步与对账）。
- **排序优化**：尽量让 `ORDER BY` 复用联合索引后缀顺序（MySQL 8.0 已原生支持降序索引，如 `(user_id, status, created_at DESC, id DESC)`，混合升降序也能免 `filesort`）。出现 `Using filesort` 时优先减少待排序行数和 `SELECT` 列宽（避开 `SELECT *`），不要盲目调大 `sort_buffer_size`（按会话分配，并发高时容易把内存打爆）。
- **`UNION` vs `UNION ALL`**：`UNION` 会建临时表做全局去重，各分支结果天然互斥或业务允许重复时优先用 `UNION ALL`；能下推到各分支内部的 `WHERE` 条件先下推，减少合并基数。

### 8.4 深分页优化：区分“跳页”与“连续翻页”

原查询（跳到第 10 万页）：

```sql
SELECT *
FROM orders
WHERE status = 1
ORDER BY created_at DESC, id DESC
LIMIT 1000000, 10;
```

大 `OFFSET` 会先扫描并回表前 `1,000,010` 条完整行，再扔掉前 100 万条，耗时极高。按业务形态分两种解法：

1. **必须支持跳页 → 延迟关联（减少回表，不能消除索引扫描）**：

先用覆盖索引 `(status, created_at, id)` 拿到目标 10 条的主键，再回表取整行：

```sql
SELECT o.*
FROM orders AS o
JOIN (
    SELECT id, created_at
    FROM orders
    WHERE status = 1
    ORDER BY created_at DESC, id DESC
    LIMIT 1000000, 10
) AS p ON p.id = o.id
ORDER BY p.created_at DESC, p.id DESC;
```

它把 100 万次回表降到了 10 次，但内层仍要顺序扫过 100 万条索引项，通常还要配合产品限制最大可翻页码。

2. **连续翻页（推荐）→ 游标分页（Keyset Pagination）**：

记下上一页最后一条记录的排序键 `(created_at = '2026-01-01 10:00:00', id = 9527000)`，用行值表达式直接定位起点：

```sql
SELECT *
FROM orders
WHERE status = 1
  AND (created_at, id) < ('2026-01-01 10:00:00', 9527000)
ORDER BY created_at DESC, id DESC
LIMIT 10;
```

游标中加上唯一列 `id` 可避免 `created_at` 相同导致漏数据或重复；行值表达式写法简洁且容易稳定命中复合索引的范围扫描，无论翻到第几页耗时都是恒定的。

## 9. 主从复制和分库分表解决什么问题

数据库架构演进遵循**先单机优化（索引、SQL、冷热归档）→ 再读写分离 → 最后分库分表**的顺序，避免过早引入分布式复杂度。

![binlog 主从复制与三种分片路由](/images/java/middleware/mysql/07-replication-sharding.svg)

### 9.1 主从复制、半同步与主从延迟

MySQL 8.4 将主从角色称为 **Source（主库）** 与 **Replica（从库）**，复制通过三个线程协作完成：

1. 主库提交事务写 **binlog**，主库 **Binlog Dump 线程**将事件推送给从库。
2. 从库 **I/O 接收线程**拉取事件，顺序写入本地 **relay log**，并记录位点或 **GTID**（全局事务 ID，故障切主时自动对齐位点）。
3. 从库 **Applier（SQL）线程**读取 relay log 重放变更（8.0+ 默认开启基于逻辑时钟 / WriteSet 的多线程并行复制）。

**异步 vs 半同步**：默认异步复制中主库提交不等从库，主库宕机可能丢最新已提交事务；**半同步复制**要求至少一个从库把 binlog 写入 relay log 并返回 ACK 后主库才响应客户端，大幅降低丢数风险——但**“写入 relay log”不等于“已重放生效”**，从库依然可能短时间读不到最新数据。

**主从延迟的原因与读写分离解法**：

- **常见成因**：主库出现大事务（如一次删改几十万行，提交完才一次性发 binlog 阻塞从库重放）、从库无主键导致 `ROW` 格式全表扫描、从库读流量或硬件规格低于主库。
- **读写分离“刚写完读不到（读己之写）”的常用方案**：
  - **强一致查询强制走主库**（如下单成功跳订单详情、支付结果校验）。
  - **缓存过渡**：写库后同步更新缓存，短时间读取命中缓存（双写一致性细节见 [Redis 缓存与数据库双写一致性](/java/03-middleware/1-redis-cache-consistency/)）。
  - **GTID / 位点等待**：从库读前等待应用进度追平本次写入的 GTID，超时再降级读主库。

### 9.2 什么时候分库分表，怎么拆分与路由

单表超过约 2000 万行（或单表体积超 10~20GB 导致缓冲池命中率骤降）、单机写 QPS 或磁盘 I/O 成为瓶颈、且归档历史冷数据后仍无法缓解时，再考虑拆分：

- **垂直拆分**：按业务拆库（用户库、订单库、商品库）或按冷热字段拆表（订单主表与大字段详情表分离），降低单库压力与单行宽度。
- **水平拆分**：把同一张 `orders` 表按分片键分散到多个库表，解决单表数据量与写入并发瓶颈。

**分片键优先贴合最高频查询条件**（例如 C 端查个人订单以 `user_id` 为分片键），路由策略有三种：

| 路由策略 | 路由方式 | 优点 | 主要代价 |
| --- | --- | --- | --- |
| 范围路由 | 按 `created_at` 或 `id` 区间分片 | 范围查询、按月归档和扩容方便 | 最新区间成为写入热点，各片数据量不均 |
| Hash 路由 | `hash(user_id)` 取模或一致性哈希 | 数据和写入均匀，单用户点查直达 | 跨用户范围查会广播全片，普通取模扩容搬迁成本高 |
| 映射路由 | 查路由表/配置中心定位分片 | 头部大商户可独立迁往独享库，灵活性最高 | 映射服务需高可用、多级缓存和版本一致性 |

### 9.3 分库分表后的四个核心难题

1. **全局唯一 ID**：单表自增失效，改用**雪花算法（Snowflake）**、数据库号段模式或分布式发号器生成趋势递增的 `BIGINT` 主键。
2. **跨分片查询与排序分页**：按 `user_id` 分片后，后台按订单号查订单可以用**基因法**（把 `user_id` 后几位比特嵌进 `order_id` 中，实现单靠订单号也能算出分片）；多维组合搜索与后台运营列表则通过 Canal/Debezium 订阅 binlog 同步到 **Elasticsearch** 做异构索引，避免数据库全片广播聚合。
3. **跨分片事务**：尽量把同一次业务写入收敛到同一分片；必须跨库时，按业务一致性要求选用本地消息表 / Outbox 最终一致、TCC 或 Saga 补偿（方案对比见 [分布式事务](/architecture/distributed-transaction/)）。
4. **平滑扩容**：避免简单把分片数从 4 改成 8 导致全量重算停机。常用**翻倍扩容 + 双写迁移**（存量迁移 + binlog 增量追平 + 数据校验 + 灰度切读切写），并保留回滚开关。

## 10. 线上排障常用命令速查

```sql
-- 1. 核对表结构、索引与关键持久化配置
SHOW CREATE TABLE orders;
SHOW INDEX FROM orders;
SHOW VARIABLES LIKE 'transaction_isolation';
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';

-- 2. 排查活跃连接、长事务与锁等待
SHOW FULL PROCESSLIST;
SELECT * FROM information_schema.innodb_trx ORDER BY trx_started;
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.data_lock_waits;
SHOW ENGINE INNODB STATUS;

-- 3. 分析执行计划与刷新统计信息
EXPLAIN SELECT id, status FROM orders WHERE user_id = 42 AND status = 1;
EXPLAIN ANALYZE SELECT id, status FROM orders WHERE user_id = 42 AND status = 1;
ANALYZE TABLE orders;

-- 4. 检查主从复制延迟与 binlog
SHOW REPLICA STATUS\G
SHOW BINARY LOGS;
```

生产环境执行 `EXPLAIN ANALYZE`（针对写语句）、`ANALYZE TABLE` 和任何 DDL 前，务必确认实例角色与业务负载影响。
