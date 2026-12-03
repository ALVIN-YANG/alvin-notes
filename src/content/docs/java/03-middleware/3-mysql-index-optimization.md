---
title: "MySQL 从底层原理到面试精通：一张架构图与五大核心场景"
description: "先用两层架构建立全局地图，再按读存储、写持久、高并发、慢查询调优和分布式扩展五大场景，打通 MySQL 底层原理与高频面试考点。"
sidebar:
  order: 3
date: 2025-12-11
lastUpdated: 2026-12-03
---

学 MySQL 最容易卡壳的，不是某一个概念太难，而是 B+ 树、Buffer Pool、三大日志、MVCC、间隙锁和分库分表散落在不同层级，死记硬背很快就会混成一团。把这些机制真正串起来，只需要两步：**先用一张两层架构图划清所有组件的归属边界，再沿着系统从单机读、单机写、高并发、慢查询调优到分布式扩展的五大真实场景逐层拆解。**

下文全程用一张电商订单表 `orders` 作为示例（SQL 语法与默认行为基于 [MySQL 8.4 官方文档](https://dev.mysql.com/doc/refman/8.4/en/)）：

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

## 1. 先建地图：MySQL 两层架构总览

进入具体细节之前，先把 MySQL 拆成上下两层来看，避免后面把不同层的组件张冠李戴：

- **Server 层（大脑）**：负责建立连接、解析 SQL、制定执行计划、协调执行，以及记录面向全库的逻辑日志 **binlog**。
- **存储引擎层（仓库）**：负责数据怎么落盘、索引怎么组织、内存页怎么缓存，以及事务、锁和崩溃恢复。MySQL 采用插件式引擎架构，但业务表几乎统一使用 **InnoDB**。

[![MySQL Server 与 InnoDB 的架构总览，包含 SQL 往返、页读写和两阶段提交](/images/java/middleware/mysql/01-architecture.svg)](/images/java/middleware/mysql/01-architecture.svg)

### 1.1 一条 SQL 怎样穿过 Server 层

以查询用户最近订单为例：

```sql
SELECT id, status, amount
FROM orders
WHERE user_id = 42
ORDER BY id DESC
LIMIT 10;
```

语句在 Server 层按顺序经过 4 个组件，再进入 InnoDB：

1. **连接器**：完成 TCP 握手、身份认证并加载该账号的权限。应用连接池复用的是长连接，权限变更通常只对新建连接生效。
2. **分析器**：先做词法分析识别关键字、表名、列名，再做语法分析生成语法树；预处理阶段核对表与列是否存在，并做对象级权限校验。**MySQL 8.0 已彻底移除 Query Cache**（命中率低且表一更新就整表失效），不要再把它画进执行链路。
3. **优化器**：基于成本（CBO），结合索引和统计信息决定走哪个索引、多表怎么定 Join 顺序、子查询是否改写。
4. **执行器**：按执行计划循环调用存储引擎接口取行，完成引擎层没做完的过滤、排序（如 `filesort`）和汇总，返回客户端；遇到写事务提交时，还要负责把变更写入 Server 层的 binlog。

排查执行计划时，`EXPLAIN` 展示优化器**准备怎么跑**；`EXPLAIN ANALYZE` 会**实际执行一遍语句**并给出真实扫描行数与耗时，对写语句或线上大查询慎用。

### 1.2 为什么业务表几乎都选 InnoDB（vs MyISAM）

| 对比维度 | InnoDB（默认） | MyISAM |
| --- | --- | --- |
| 事务与崩溃恢复 | 支持 ACID，具备 redo/undo 恢复能力 | 不支持事务，异常宕机容易损表 |
| 锁粒度与并发 | 支持行级锁与 MVCC，读写互不阻塞 | 仅支持表级锁，写入阻塞整表读写 |
| 数据与索引组织 | 聚簇索引，主键叶子页直接保存整行 | 非聚簇索引，索引与数据文件分离，叶子存行地址 |
| 外键约束 | 支持 | 不支持 |
| `COUNT(*)` | 不缓存总行数，按索引实时统计 | 元数据维护表级行数，无 `WHERE` 时 O(1) 返回 |

另外还有把数据放内存的 `MEMORY` 引擎（重启丢数据、支持 Hash 索引），偶尔用于可丢失的临时中间表；线上持久化业务表统一使用 InnoDB。

> **本章面试抓手**：回答“一条 SQL 怎么执行”时，按 **连接器 → 分析器 → 优化器 → 执行器 → InnoDB** 五步展开，主动点出 **MySQL 8.0 已移除 Query Cache** 和 **binlog 属于 Server 层、redo/undo 属于 InnoDB** 这两个边界。

---

## 2. 场景一 · 读数据：两千万行订单为什么能毫秒查到

磁盘随机 I/O 比内存慢几个数量级，如果两千万行订单一条条扫盘，一次查询要几十秒。InnoDB 能把点查和范围查压到毫秒级，靠三层配合：**按 16KB 页批量读写、用 B+ 树把寻址压到 3 层、用 Buffer Pool 把热点页留在内存**。

![InnoDB 数据页、聚簇索引和二级索引](/images/java/middleware/mysql/02-pages-btree.svg)

### 2.1 数据页与 B+ 树：3 层为什么能存约 2190 万行

InnoDB 不按“单行”读写磁盘，而是按**页（Page）**管理磁盘与内存缓存。默认页大小 `innodb_page_size = 16KB`（初始化实例时可配为 4KB ~ 64KB，之后无法在线修改），这是在单次 I/O 吞吐、树高和随机写放大之间的折中。

B+ 树的每一层节点都是 16KB 的页，页内记录按键有序，叶子页之间用双向链表串联：

- **非叶子节点（内部页）**：只存「路由键 + 子页指针」，不存业务数据，以便单页塞进尽量多分支。假设主键 `id` 是 8 字节 `BIGINT`，子页指针 6 字节，每项 14 字节，单页可放 \(16384 / 14 \approx 1170\) 个指针。
- **叶子节点（数据页）**：聚簇索引的叶子页存完整订单行。假设单行 1KB，每叶子页约存 16 行。
- **3 层 B+ 树总容量**：根页 → 中间页 → 叶子页，可存约 \(1170 \times 1170 \times 16 \approx 2190\) 万行。

只要根页和中间页常驻内存，查两千万行中的任意一条记录，**最多 1 次磁盘 I/O**。这也是业内常把单表 2000 万行当作关注归档或拆表的经验水位之一。

对比其他常见数据结构，就能明白为什么数据库都选 B+ 树：

- **vs 红黑树 / 二叉平衡树**：每个节点只有 2 个分支，两千万行树高约 24 层，磁盘 I/O 次数不可接受。
- **vs B 树**：B 树内部节点也存完整行，导致单页指针数锐减、树变高；且叶子页无双向链表，范围扫描必须反复回溯父节点。
- **vs Hash**：等值查询 O(1)，但无序，无法支持 `>`、`<`、`BETWEEN`、`ORDER BY` 和最左前缀匹配。

### 2.2 聚簇索引、二级索引、回表与主键设计

每张 InnoDB 表**有且仅有一棵聚簇索引**（表数据本身就挂在这棵树的叶子上），选择顺序为：

1. 显式定义的 `PRIMARY KEY`。
2. 若无主键，选第一个所有列均为 `NOT NULL` 的唯一索引。
3. 都没有，InnoDB 自动生成隐藏的 6 字节自增 `ROW_ID` 建聚簇索引。

除聚簇索引外，手动建的普通索引、唯一索引和联合索引都是**二级索引**，其叶子页只存「**二级索引列 + 主键**」。以 `orders` 上的联合索引为例：

```sql
CREATE INDEX idx_user_status_id ON orders (user_id, status, id);
```

- **覆盖索引**：执行 `SELECT id, status FROM orders WHERE user_id = 42 AND status = 1`，所需列全在二级索引叶子上，直接返回，零回表。
- **回表**：若改为 `SELECT id, status, amount ...`，二级索引不含 `amount`，InnoDB 必须拿出主键 `id`，**重新从聚簇索引根页查一遍**拿到整行。若需要回表的行数过多，优化器会认为回表成本高于顺序扫盘，转而直接全表扫描聚簇索引。

**为什么推荐用短且自增/趋势递增的 `BIGINT` 做主键，而不是 36 字节随机 UUID？**

1. **省空间**：主键值会冗余进每一张二级索引的叶子节点，主键越宽，所有二级索引一起膨胀，缓存命中率越低。
2. **少页分裂**：趋势递增主键只往最右叶子页顺序追加，页空间利用率高；随机 UUID 频繁插到已有页中间，会触发大量页分裂和磁盘碎片。

### 2.3 内存提速：Buffer Pool、改进 LRU 与自适应哈希

读数据时，InnoDB 先按页号查内存中的 **Buffer Pool**，命中直接返回，未命中才从磁盘加载 16KB 页。

![Buffer Pool、Change Buffer 与自适应哈希索引](/images/java/middleware/mysql/03-memory.svg)

**为什么普通 LRU 在数据库里会失效？** 如果用普通 LRU，一次全表扫描或凌晨备份会把大量只读一次的冷页塞到链表头，把真正的热点业务页全部挤出内存，导致命中率断崖下跌。

InnoDB 的解法是**分代（midpoint）LRU**：

- 链表默认按 **5/8 young（热区）+ 3/8 old（冷区）** 拆分。
- 新从磁盘读入的页先放到 **old 区头部**，而不是整个链表头部。
- 页在 old 区停留超过 `innodb_old_blocks_time`（默认 1000ms）后再次被访问，才会晋升到 young 区头部。全表扫描对同一页的读取往往在几毫秒内结束，不会触发晋升，很快从 old 区尾部被淘汰。

线上通常将 `innodb_buffer_pool_size` 设为专用数据库主机物理内存的 60%~75%，并开启多实例 `innodb_buffer_pool_instances` 缓解锁争用，同时预留 OS 缓存与排序内存，防止触发 swap。

Buffer Pool 内部还包含**自适应哈希索引（AHI）**：InnoDB 发现某些 B+ 树热点页频繁按相同前缀做等值查找时，自动在内存里建 Hash 实现 O(1) 定位。但它不支持范围扫描，高并发写场景下可能带来内部锁争用，是否开启（`innodb_adaptive_hash_index`）需按实际负载压测判断。

> **本章面试抓手**：能口算 **3 层 B+ 树 ≈ 2190 万行**；能说清 **回表是拿主键重查聚簇 B+ 树**；能解释 **young/old 3/8 + 1 秒晋升** 如何挡住全表扫描污染缓存。

---

## 3. 场景二 · 写数据：怎么写得快，还能断电不丢、主从不乱

读靠缓存可以很快，但写数据面临一个经典矛盾：**如果每次 `UPDATE` 都立刻把 16KB 脏页随机写回 `.ibd` 磁盘文件，写吞吐会崩掉；如果只改 Buffer Pool 内存页，机器突然断电数据就丢了。**

InnoDB 的答案是 **WAL（Write-Ahead Logging，预写日志）**：事务提交时只把很小的顺序日志（redo log）刷盘，数据页留给后台线程慢慢合并刷回；同时用 **undo log** 兜底回滚、用 **binlog + 两阶段提交** 保证主从一致、用 **Doublewrite** 防止写半页断电损坏数据。

### 3.1 脏页、刷脏抖动与 Change Buffer

更新内存页后，内存页与磁盘 `.ibd` 文件不一致，称为**脏页（Dirty Page）**。以下 4 种情况会触发刷脏，其中前两种就是**“平时 5ms 的 SQL 突然抖动到几百毫秒”**的常见元凶：

1. **redo log 写满**：循环写的 redo 追上了 checkpoint，系统必须暂停更新，紧急把对应脏页刷盘来推进 checkpoint。
2. **Buffer Pool 内存不足**：淘汰冷页时挑中了脏页，必须先刷盘再腾空页框（需监控脏页比例 `innodb_max_dirty_pages_pct`）。
3. **后台空闲刷脏**：系统压力低时后台平滑清理。
4. **实例正常关闭**：全部脏页落盘。

在写路径上，Buffer Pool 内还配有 **Change Buffer**：修改**非唯一二级索引**且目标页不在内存时，先暂存变更，等该页后续被读入内存再合并，省去写入时的随机读盘。唯一索引必须立刻读页判重，因此无法使用 Change Buffer。注意 **MySQL 8.4 已将 `innodb_change_buffering` 默认值改为 `none`**（SSD 时代随机读成本低，且延迟合并可能引入 I/O 尖刺）。

### 3.2 核心日志分工与一条 UPDATE 的 6 步落盘

先看清各日志的层级和分工：

| 日志 | 所属层次 | 记录内容 | 核心作用 |
| --- | --- | --- | --- |
| undo log | InnoDB | 修改前的逻辑逆操作信息 | 事务回滚（原子性）+ MVCC 版本链 |
| redo log | InnoDB | 数据页变更的物理/逻辑恢复记录 | 崩溃恢复（持久性），支撑 WAL 延迟刷脏 |
| binlog | Server 层 | 数据库结构与行变更逻辑事件 | 主从复制、全量备份后的时间点恢复（PITR） |
| relay log | Replica 从库 | 从主库拉取、待重放的 binlog | 解耦主从传输与本地应用 |
| slow log / error log | Server 层 | 慢 SQL 统计 / 启停与故障死锁诊断 | 线上排障与监控 |

![一条 UPDATE 的日志与两阶段提交链路](/images/java/middleware/mysql/04-update-logs.svg)

执行一条更新事务：

```sql
START TRANSACTION;
UPDATE orders SET status = 2 WHERE id = 1001;
COMMIT;
```

完整落盘顺序分 6 步：

1. InnoDB 按主键定位 `id = 1001` 的当前记录并加行排他锁（X 锁）。
2. 先把旧值写入 **undo log**，用于失败回滚和并发读构造旧版本。
3. 目标页不在 Buffer Pool 则先读盘，随后修改内存页并标为脏页。
4. 写入 **redo log**，提交阶段标记为 **prepare** 状态并按策略刷盘（阶段 1）。
5. Server 层将完整事务事件写入 **binlog** 并按策略刷盘。
6. InnoDB 将 redo log 标为 **commit**，释放行锁并向客户端返回成功（阶段 2）；脏页由后台稍后刷回 `.ibd`。

### 3.3 为什么必须两阶段提交（2PC）

redo log 在 InnoDB，binlog 在 Server 层，拆开直接写会产生主从分裂：

- **先写 redo 直接 commit，写 binlog 前崩溃**：主库重启靠 redo 恢复为 `status = 2`，binlog 没记，从库和备份恢复库仍是 `status = 1`。
- **先写 binlog，写 redo 前崩溃**：从库同步成 `status = 2`，主库重启后没有 redo 仍是 `status = 1`。

两阶段提交把两者绑成一个原子判定，崩溃重启时按事务 XID 核对：

- **有 redo prepare、无完整 binlog**：直接回滚，主从都未生效。
- **有 redo prepare、有完整 binlog**：自动补齐 commit，主从都生效。

高并发下 MySQL 通过 **组提交（Group Commit）** 将多个事务的日志合并一次 `fsync`，在保一致的同时降低磁盘 I/O。

### 3.4 redo vs binlog，以及“有 redo 为什么还要 Doublewrite”

- **redo log vs binlog**：redo 是 InnoDB 专用的固定大小**循环写**日志（`write pos` 往前写，`checkpoint` 随刷脏往前追），只管崩溃恢复；binlog 是 Server 层通用的**追加写**日志，用于复制和归档。binlog 生产默认用 **`ROW`** 格式（记录每行前后镜像，主从最安全，不受 `NOW()`/`UUID()` 等非确定性函数影响；`STATEMENT` 体积小但易漂移；`MIXED` 由系统混合切换）。
- **为什么有了 redo 还需要 Doublewrite Buffer（双写缓冲）**：InnoDB 页是 16KB，操作系统文件系统块常为 4KB。如果后台把 16KB 脏页写进 `.ibd` 写到一半（8KB）突然断电，磁盘上会留下半新半旧的**损坏页（Partial Page Write）**。redo log 记录的是基于完整页偏移量的增量修改，**无法在一个已经写坏的页上安全重放**。Doublewrite 的做法是：刷脏前先把完整 16KB 页顺序写进独立的双写缓冲区域，再写 `.ibd`；万一 `.ibd` 发生页断裂，重启先从双写缓冲拷回完好原页，再重放 redo。

### 3.5 持久化底线：双 1 刷盘配置

| 参数 | 值 | 行为与掉电风险 |
| --- | --- | --- |
| `innodb_flush_log_at_trx_commit` | `1`（核心库必选） | 每次提交都将 redo 写入并 `fsync` 落盘，最安全 |
| `innodb_flush_log_at_trx_commit` | `2` | 每次提交只写到 OS Page Cache，每秒刷盘；MySQL 挂不丢，宿主机断电可能丢约 1s 数据 |
| `innodb_flush_log_at_trx_commit` | `0` | 留在 Log Buffer 每秒写盘；MySQL 进程崩就可能丢约 1s 数据 |
| `sync_binlog` | `1`（核心库必选） | 每次提交组都 `fsync` 刷盘 binlog；设 `0` 或 `N>1` 提升吞吐但机器宕机可能丢 binlog |

核心交易库坚持 **双 1（`1` + `1`）**；非核心日志库可根据吞吐与丢数容忍度放宽。

> **本章面试抓手**：用反证法讲清 **2PC 为什么防主从不一致**；用 **16KB 页 vs 4KB 块断电写半页** 讲清 **Doublewrite 不可替代**；记住 **redo 循环写满和脏页过高** 会引起 SQL 偶发抖动。

---

## 4. 场景三 · 高并发读写：多请求同时操作，怎么不乱也不死锁

单机读写没问题后，并发马上带来两类难题：**读和写撞车**（读到未提交脏数据、或同一事务两次读结果变了）以及 **写和写撞车**（互相覆盖、锁排队甚至死锁）。如果读写全靠互斥锁，并发直接归零。InnoDB 的解法是分而治之：**普通读走无锁的 MVCC，写与锁定读走细粒度索引锁**。

### 4.1 事务 ACID 与四种隔离级别

先记住 ACID 各自的底层支柱：**原子性（A）靠 undo log、持久性（D）靠 redo + 双 1 + Doublewrite、隔离性（I）靠 MVCC + 锁、一致性（C）是上述三者加业务约束的最终目标。**

再分清三个并发问题：

- **脏读**：读到了别的事务**还没提交**的修改（对方一回滚，数据凭空消失）。
- **不可重复读**：同一事务内两次读**同一条记录**，因为别的事务**提交了 UPDATE**，值变了。
- **幻读**：同一事务内按同一条件两次查询，因为别的事务**提交了 INSERT / DELETE**，结果集多出或少了行。

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | InnoDB 行为要点 |
| --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 可能 | 可能 | 可能 | 几乎不用 |
| READ COMMITTED（RC） | 不会 | 可能 | 可能 | 每条普通 `SELECT` 生成新 Read View；通常不加间隙锁 |
| REPEATABLE READ（RR，默认） | 不会 | 不会 | 大部分避免，仍有边界 | 复用首次普通 `SELECT` 的 Read View；当前读加 Next-Key 锁 |
| SERIALIZABLE | 不会 | 不会 | 不会 | 普通 `SELECT` 也加共享锁，并发最差 |

### 4.2 无锁读怎么做到：MVCC 版本链与 Read View

InnoDB 聚簇索引每行记录都隐藏了两个字段：`DB_TRX_ID`（最近修改该行的事务 ID）和 `DB_ROLL_PTR`（指向 undo log 旧版本的回滚指针）。每次修改都会在 undo 里串出一条**历史版本链**。

普通 `SELECT`（**快照读**）不加锁，而是生成一份 **Read View**，包含四个要素：

- `creator_trx_id`：当前查询事务自己的 ID。
- `m_ids`：创建视图那一刻，系统中所有**活跃（未提交）**读写事务 ID 集合。
- `min_trx_id`：`m_ids` 的最小值。
- `max_trx_id`：系统下一个即将分配的事务 ID（高水位）。

![MVCC 版本链与 Read View 可见性判断](/images/java/middleware/mysql/05-mvcc-read-view.svg)

查数据时从最新记录出发，按四条规则检查版本 `trx_id`，**命中第一个可见版本立即返回并停止遍历**。以 `creator = 70`、`m_ids = {60, 70, 80}`、`min = 60`、`max = 100` 为例：

| 版本 `trx_id` | 可见性 | 原因 |
| --- | --- | --- |
| `70` | 可见 | 等于 `creator_trx_id`，能看到本事务自己的修改 |
| `55` | 可见 | `< 60`，创建视图前早已提交 |
| `100` | 不可见 | `≥ 100`，创建视图后才开启的事务 |
| `60`、`80` | 不可见 | 在 `[60, 100)` 且属于 `m_ids`，创建视图时尚未提交 |
| `90` | 可见 | 在 `[60, 100)` 且不在 `m_ids`，创建视图前已提交 |

**RC 与 RR 的唯一本质区别在于 Read View 何时生成**：RC 每条普通 `SELECT` 都新建视图，因此能立刻读到他人最新提交；RR 只在事务内**首次普通 `SELECT`** 时生成并复用，从而实现可重复读。

注意**长事务（哪怕是只读长事务）**会一直持有旧 Read View，导致 undo purge 线程无法回收其后的历史版本，引起 undo 表空间膨胀和查询变慢。

### 4.3 面试必考：RR 到底有没有彻底解决幻读？

答案是**没有彻底解决**。纯快照读靠复用 Read View 不会看到新行，纯当前读靠 Next-Key 锁拦住新行插入；但**同一事务里混用快照读与当前读**时，依然会触发“半幻读”：

假设表中目前没有 `id = 2000` 的订单：

| 时序 | 事务 A（RR） | 事务 B（RR） | 发生了什么 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 2000;`（空） | | A 生成 Read View |
| 2 | | `INSERT INTO orders(id, ...) VALUES (2000, ...); COMMIT;` | B 插入并提交 |
| 3 | `SELECT * FROM orders WHERE id = 2000;`（仍为空） | | A 复用旧视图，看不到 B |
| 4 | `UPDATE orders SET status = 2 WHERE id = 2000;`（影响 1 行！） | | **当前读**改到 B 的新行，并将 `DB_TRX_ID` 改成了 **A 自己** |
| 5 | `SELECT * FROM orders WHERE id = 2000;`（查出 1 行！） | | 再次快照读命中 `trx_id == creator(A)`，新行突然现身 |

规避方法：要求严格防幻读的事务，一开始就用 `SELECT ... FOR UPDATE` 走当前读锁住目标范围，不要先快照读再写。

### 4.4 写并发怎么控：表级锁、MDL 与四种行级锁

**核心前提：InnoDB 行锁锁的是索引记录及其间隙，而不是脱离索引的物理行。**

![记录锁、间隙锁与 Next-Key 锁的范围](/images/java/middleware/mysql/06-locks.svg)

先看两个自动维护的表级锁：

- **意向锁（IS / IX）**：事务准备给行加共享锁 S 或排他锁 X 前，自动先给表加 `IS` 或 `IX`。`IS` 和 `IX` 彼此兼容、不会锁整表；它们的意义是让整表锁只需看表级意向锁就能判断是否冲突，不必逐行扫描。
- **元数据锁（MDL）**：Server 层维护。普通增删改查自动加 **MDL 读锁**（互不阻塞），`ALTER TABLE` 等 DDL 需要 **MDL 写锁**（与读写锁全互斥）。

再看决定并发度的**四种行级锁**（以索引键值 `10、11、13、20` 为例）：

- **记录锁（Record Lock）**：只锁单条索引记录，如 `10`。
- **间隙锁（Gap Lock）**：只锁开区间，如 `(10, 11)`，防止往区间里插入新值。**间隙锁之间彼此兼容**。
- **临键锁（Next-Key Lock）**：记录 + 前间隙，左开右闭，如 `(11, 13]`，是 RR 下当前读的默认加锁单位。
- **插入意向锁**：`INSERT` 前申请的特殊间隙锁。**多个事务在同一间隙申请插入意向锁彼此兼容，不会互相阻塞**；它只会被其他事务已持有的间隙锁 / Next-Key 锁（或唯一键冲突）阻塞。

**RR 下四条高频加锁规律（面试必背）**：

1. **唯一索引等值命中**：Next-Key 锁退化为**记录锁**，只锁该行，并发最高。
2. **唯一索引等值未命中**：退化为该值所在区间的**间隙锁**。
3. **非唯一索引或范围查询**：加 **Next-Key 锁**，并锁住边界右侧间隙防止幻行插入。
4. **无可用索引（走全表扫描）**：沿聚簇索引锁住扫描到的所有记录和间隙，**效果等同锁全表**（但本质仍是大量 Next-Key 锁，并非升级成表锁）。

对比 **RC 隔离级别**：普通扫描通常不加间隙锁，且会及时释放不匹配行的锁。因此互联网高并发业务如果不需要严格 RR 语义，常会选择 **RC + `binlog_format = ROW`** 来显著减少间隙锁死锁。

### 4.5 经典死锁复现与排查

死锁是多个事务形成循环等待。最典型的就是 **RR 间隙锁 + 插入意向锁死锁**：

假设 `orders` 已有 `id = 10` 和 `id = 20`，不存在 `id = 15`：

| 时序 | 事务 A（RR） | 事务 B（RR） | 锁状态 |
| --- | --- | --- | --- |
| 1 | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | | A 拿到间隙锁 `(10, 20)` |
| 2 | | `SELECT * FROM orders WHERE id = 15 FOR UPDATE;` | 间隙锁兼容，B 也拿到间隙锁 `(10, 20)` |
| 3 | `INSERT INTO orders(id, ...) VALUES (15, ...);` | | A 申请插入意向锁，被 B 的间隙锁阻塞 |
| 4 | | `INSERT INTO orders(id, ...) VALUES (15, ...);` | B 申请插入意向锁，被 A 的间隙锁阻塞 → **死锁！** |

开启 `innodb_deadlock_detect`（默认开启）时，InnoDB 会立刻检测到循环等待并回滚代价较小的一方。

- **排查**：`SHOW ENGINE INNODB STATUS` 看 `LATEST DETECTED DEADLOCK`；实时阻塞查 `performance_schema.data_locks` 和 `data_lock_waits`。
- **预防**：多行更新按**统一顺序**加锁；事务尽量短、严禁在事务内调外部 RPC/HTTP；条件走高选择性索引缩小锁范围；应用层对错误码 1213 做有界幂等重试；按需评估切 RC。

### 4.6 乐观锁 vs 悲观锁，以及 Online DDL 怎么避免把库拖垮

- **悲观锁 vs 乐观锁**：冲突高、临界区复杂不能轻易重试（如扣余额/库存）用悲观锁 `SELECT ... FOR UPDATE`（事务务必短小）；冲突少用乐观锁版本号 CAS，且所有写入口都必须带 `version` 条件：

```sql
UPDATE orders
SET status = 2, version = version + 1
WHERE id = 1001 AND version = 7;
```

- **Online DDL 与 MDL 雪崩**：MySQL 8.0+ 的 `ALTER TABLE` 分三种算法——**`INSTANT`**（只改元数据，毫秒级，如表尾加列）、**`INPLACE`**（原地重建并记增量日志，允许并发读写，如加二级索引）、**`COPY`**（拷临时表，阻塞写，如改字段类型）。
- **大表加字段最经典的线上故障**：就算算法本身很快，只要表上正巧有一个**未提交长事务**持有 MDL 读锁，`ALTER TABLE` 就会卡在等待 MDL 写锁上；更致命的是 MDL 排队讲究先来后到，**后面新进来的所有普通 `SELECT` / `UPDATE` 全会被堵在 DDL 后面**，几秒打满连接池。因此大表 DDL 前必须先查 `SHOW FULL PROCESSLIST` 清掉长事务、加 `lock_wait_timeout`，超大规模表优先用 `gh-ost` 或 `pt-online-schema-change`。

> **本章面试抓手**：**RC/RR 差异**（Read View 生成时机 + 间隙锁）；**RR 半幻读**（快照读 + 当前读混用改写了 `DB_TRX_ID`）；**RR 四条加锁规律**；手画一个 **间隙锁 + 插入意向锁死锁**；解释 **大表 DDL 为什么会被长事务拖垮（MDL 队列阻塞）**。

---

## 5. 场景四 · 慢 SQL 调优：索引怎么设计，变慢怎么查、怎么改

上线初期很快的 SQL，随着订单涨到几百万行往往会突然变慢。调优不是背零散的“失效口诀”，而是按 **建好联合索引 → 避开失效写法 → 用 `EXPLAIN` 定位瓶颈 → 搞定高频慢查询模式** 的闭环推进。

### 5.1 联合索引列顺序与最左前缀

假设高频查询是“查某用户待支付订单并按创建时间倒序分页”：

```sql
CREATE INDEX idx_user_status_created ON orders (user_id, status, created_at);
```

B+ 树会先按 `user_id` 排，相同 `user_id` 按 `status` 排，再按 `created_at` 排。设计列顺序遵循三条原则：

1. **等值过滤列放最前**（区分度高或更常被单独查询的列排前面便于复用）。
2. **范围过滤列放等值列之后**（如 `created_at >= '...'`）。
3. **排序列与少量覆盖列放最后**，尽量同时消除 `filesort` 和回表。

两个面试高频纠偏点：

- **`WHERE` 书写顺序不影响命中**：`WHERE status = 1 AND user_id = 42` 与 `WHERE user_id = 42 AND status = 1` 等价，优化器会自动重排。
- **范围查询后面的列不是“彻底失效”**：`>`、`<`、`BETWEEN` 之后的列确实不能继续缩小 B+ 树的范围定位区间，但依然可以参与**索引下推（ICP）**和**覆盖索引**。另外当前导列取值极少时，MySQL 8.0 在满足条件时可能启用 **Index Skip Scan**，跳过前导列直接利用后续列。

### 5.2 索引下推（ICP）怎样减少回表

假设 `orders` 有联合索引 `(user_id, created_at, status)`，执行：

```sql
SELECT id, amount
FROM orders
WHERE user_id = 42
  AND created_at >= '2026-01-01'
  AND status = 1;
```

因为 `created_at` 是范围条件，`status = 1` 无法继续缩小 B+ 树扫描范围：

- **没有 ICP**：InnoDB 按 `(user_id = 42, created_at >= '2026-01-01')` 查出所有候选主键，**逐条回表**拿整行交给 Server 层，再判断 `status = 1`。
- **开启 ICP（默认开启）**：因为 `status` 就在索引叶子上，InnoDB 在存储引擎层直接先滤掉 `status != 1` 的记录，**只对真正匹配的行回表取 `amount`**，大幅减少回表 I/O。

在 `EXPLAIN` 的 `Extra` 中：**`Using index condition`** 表示走了索引下推，**`Using index`** 表示覆盖索引（零回表），面试常考两者的区别。

### 5.3 常见“索引失效”条件与索引数量控制

| 写法或场景（以 `orders` 为例） | 原理与改写方式 |
| --- | --- |
| `WHERE YEAR(created_at) = 2026` 或 `id + 1 = 1001` | 对索引列套函数或做算术运算破坏有序性；改写成 `created_at >= '2026-01-01' AND created_at < '2027-01-01'` 或建函数索引 |
| `WHERE order_no LIKE '%9527'` | 前导通配符无法利用 B+ 树前缀有序性；`LIKE '2026%'` 可走范围，中后段模糊搜索交给 ES |
| 隐式类型 / 字符集转换 | 字符串列 `order_no` 写成 `WHERE order_no = 1001`（等价对列做数值转换函数）；保持参数类型与字符集一致 |
| `WHERE user_id = 42 OR amount = 100` | `amount` 无索引则整句退化为全表扫描；两列均有索引时可能走 Index Merge，也可评估改写为 `UNION ALL` |
| `!=`、`<>`、`NOT IN`、`IS NOT NULL` | 不是语法上绝对不能用索引，而是常命中表中大半数据，优化器算成本后主动放弃索引改扫全表 |
| `IS NULL` | B+ 树可以索引 NULL，区分度高时正常走索引；字段建 `NOT NULL` 主要是简化业务和省 1 字节 NULL 位图 |
| 统计信息过期 | 大批量删改后估算失真选错索引，执行 `ANALYZE TABLE orders` 刷新统计信息 |

长字符串可建**前缀索引**（如 `note(20)`），通过 `COUNT(DISTINCT LEFT(note, N)) / COUNT(*)` 找拐点长度，但前缀索引无法服务 `ORDER BY` 和覆盖索引。单表二级索引建议控制在 **5 个左右**，避免写放大过重，及时清理冗余索引（有 `(user_id, status)` 就删单独的 `(user_id)`）。

### 5.4 慢 SQL 排查闭环与 `EXPLAIN` 实战对照

排查分四步：**1. 慢查询日志（`slow_query_log` + `long_query_time`）捞出 Top 模板 SQL → 2. `SHOW FULL PROCESSLIST` 与 `data_lock_waits` 分清是“锁等待”还是“执行慢” → 3. `EXPLAIN` 看访问路径 → 4. 改写后用 `EXPLAIN ANALYZE` 验证真实扫描行数与耗时。**

`EXPLAIN` 重点盯 4 列：

- **`type`**：性能排序 `const` > `eq_ref` > `ref` > `range` > `index` > `ALL`，核心在线查询至少优化到 `range` / `ref`。
- **`key` / `key_len`**：命中哪个索引，以及联合索引具体用到了前几列。
- **`rows` / `filtered`**：估算扫描行数与条件过滤后的保留比例。
- **`Extra`**：好信号看 `Using index`、`Using index condition`；警惕信号看 `Using filesort`、`Using temporary`。

看 `orders` 表一条真实查询的**三阶段优化前后 `EXPLAIN` 对照**：

```sql
SELECT id, status, created_at
FROM orders
WHERE user_id = 42 AND status = 1
ORDER BY created_at DESC
LIMIT 20;
```

| 阶段 | 索引设计 | `type` | `key` | `rows`（估算） | `Extra` | 变化解读 |
| --- | --- | --- | --- | --- | --- | --- |
| 优化前 | 无二级索引 | `ALL` | `NULL` | `2,000,000` | `Using where; Using filesort` | 全表扫描 + 额外排序 |
| 加单列索引 | `(user_id)` | `ref` | `idx_user` | `15,000` | `Using where; Using filesort` | 需大量回表再按时间重排 |
| 优化后 | `(user_id, status, created_at)` | `ref` | `idx_user_status_created` | `120` | `Backward index scan; Using index` | **零回表 + 免排序** |

### 5.5 四个高频 SQL 面试题：`COUNT`、Join、排序与深分页

**1. `COUNT(*)`、`COUNT(1)`、`COUNT(id)`、`COUNT(col)` 有什么区别？**

因为 MVCC 让不同并发事务看到的行数不同，InnoDB 无法缓存表级总行数，必须实时扫描。效率排序一般为 **`COUNT(*) ≈ COUNT(1) > COUNT(id) > COUNT(col)`**：

- **`COUNT(*)`（最推荐）**：MySQL 专门优化，不取字段值直接按行计数，并优先挑**体积最小的二级索引**扫描以减少 I/O。
- **`COUNT(1)`**：不取字段值，每行判常量 `1` 非空后计数，性能几乎与 `COUNT(*)` 相同。
- **`COUNT(id)`**：需要解析出 `id` 列返回给 Server 层判非空，多一层取值开销。
- **`COUNT(col)`**：必须读 `col` 值并跳过 `NULL`，无索引时可能回表或全表扫描，最慢。

千万级大表要展示总数：精确计数靠独立计数表（同事务更新）或 Redis 计数 + 异步对账；非精确场景用估算行数或限制最大页码。

**2. Join 优化**

- 务必给**被驱动表（内表）的连接键建索引**，走 Index Nested-Loop Join；无索引等值连接时 MySQL 8.0 会用 **Hash Join** 取代低效的 Block Nested-Loop。
- **“小表驱动大表”的“小”指 `WHERE` 过滤后参与 Join 的结果集小**，而非原表总行数小。
- 高并发核心接口尽量控制在 3 张表以内 Join；超多表或跨库关联优先拆多次点查在应用层组装，或适度冗余高频字段。

**3. 排序与 `UNION` 优化**

- 让 `ORDER BY` 复用联合索引后缀（MySQL 8.0 支持真正降序索引，混合升降序也能免 `filesort`）。遇到 `Using filesort` 优先减少待排序行数并避开 `SELECT *`，不要盲目调大按会话分配的 `sort_buffer_size`。
- 各分支互斥或业务允许重复时，用 **`UNION ALL`** 替代会建临时表去重的 `UNION`，并把 `WHERE` 条件下推到各分支内部。

**4. 深分页优化（`LIMIT 1000000, 10`）**

大 `OFFSET` 会先扫描并回表前 100 万零 10 行再扔掉前 100 万行。按业务需求选两种改法：

- **必须支持跳页 → 延迟关联**：先用覆盖索引 `(status, created_at, id)` 拿到目标 10 条主键，再回表取整行（把 100 万次回表降到 10 次，但内层仍要扫 100 万条索引项，通常配合产品限制最大页数）：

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

- **连续翻页（推荐）→ 游标分页**：记住上一页最后一条的 `(created_at, id)`，用行值表达式直接定位起点，无论翻到多深耗时都恒定（加唯一列 `id` 防止 `created_at` 相同导致漏行或重复）：

```sql
SELECT *
FROM orders
WHERE status = 1
  AND (created_at, id) < ('2026-01-01 10:00:00', 9527000)
ORDER BY created_at DESC, id DESC
LIMIT 10;
```

> **本章面试抓手**：回答“慢 SQL 怎么排查”时按 **慢日志 → `PROCESSLIST` 排锁 → `EXPLAIN` 看 `type`/`key`/`rows`/`Extra` → 改索引或 SQL → `EXPLAIN ANALYZE` 验证** 五步走；牢记 **`Using index` vs `Using index condition`**、**`COUNT(*)` 最优原因** 和 **深分页延迟关联 vs 游标分页**。

---

## 6. 场景五 · 单机扛不住：主从复制、高可用与分库分表

SQL 和索引都优化到位，但读 QPS、写吞吐或单表磁盘容量仍然顶到单机天花板时，再按 **先读写分离 → 再分库分表** 演进，避免过早引入分布式复杂度。

![binlog 主从复制与三种分片路由](/images/java/middleware/mysql/07-replication-sharding.svg)

### 6.1 主从复制链路、半同步与主从延迟

MySQL 8.4 把主从称为 **Source（主库）** 与 **Replica（从库）**，依靠三个线程协作：

1. 主库提交事务写 **binlog**，主库 **Binlog Dump 线程**向从库推送事件。
2. 从库 **I/O 接收线程**拉取事件，顺序写入本地 **relay log**，并记录位点或 **GTID**（全局事务 ID，故障切主自动对齐位点）。
3. 从库 **Applier（SQL）线程**读取 relay log 重放变更（8.0+ 支持基于 WriteSet / 逻辑时钟的多线程并行复制）。

- **异步 vs 半同步**：异步复制主库提交不等从库，主库宕机可能丢最新提交；**半同步复制**要求至少一个从库写完 relay log 返回 ACK 后主库才响应客户端，大幅降低丢数风险——但**“写入 relay log”不等于“已重放生效”**，从库仍可能短时间读不到新数据。
- **主从延迟成因**：主库执行大事务（如一次删几十万行，提交后一次性推送阻塞从库重放）、表无主键导致 `ROW` 格式全表扫、从库机器规格低或读流量过重。
- **读写分离“刚写完读不到（读己之写）”解法**：
  - **强一致链路直连主库**（下单后查订单详情、支付结果校验）。
  - **缓存过渡**：写库后同步更新缓存，短时间读取走缓存（双写一致性见 [Redis 缓存与数据库双写一致性](/java/03-middleware/1-redis-cache-consistency/)）。
  - **GTID 等待**：从库读前等待应用进度追平本次写入的 GTID，超时降级读主库。

### 6.2 什么时候分库分表，怎么拆分与路由

当单表超过约 2000 万行（或体积超 10~20GB 导致缓冲池命中率骤降）、单机写 QPS 或磁盘 I/O 成为瓶颈、且冷热归档仍无法缓解时，再考虑拆分：

- **垂直拆分**：按业务拆库（用户库、订单库、商品库）或按冷热字段拆表（订单主表与大文本详情表分离）。
- **水平拆分**：把同一张 `orders` 按分片键打散到多个库表，解决单表容量与写入并发瓶颈。

分片键优先贴合最高频查询条件（如 C 端查个人订单以 `user_id` 分片），路由策略有三种：

| 路由策略 | 路由方式 | 优点 | 主要代价 |
| --- | --- | --- | --- |
| 范围路由 | 按 `created_at` 或 `id` 区间分片 | 范围查询、按月归档和扩容方便 | 最新区间成写入热点，各片数据量不均 |
| Hash 路由 | `hash(user_id)` 取模或一致性哈希 | 数据和写入均匀，单用户点查直达 | 跨用户范围查会广播全片，普通取模扩容搬迁成本高 |
| 映射路由 | 查路由表/配置中心定位分片 | 头部大商户可灵活迁往独享库 | 映射服务需高可用、多级缓存和版本同步 |

### 6.3 分库分表后的四个核心难题

1. **全局唯一 ID**：单表自增失效，改用**雪花算法（Snowflake）**、数据库号段模式或分布式发号器生成趋势递增 `BIGINT` 主键。
2. **跨分片查询与分页**：按 `user_id` 分片后，若还要按订单号查订单，可用**基因法**（把 `user_id` 末尾几比特嵌进 `order_id`，实现单靠订单号也能算出目标分片）；后台多维搜索与全量分页则通过 Canal/Debezium 订阅 binlog 同步到 **Elasticsearch** 做异构索引，避免数据库全片广播聚合。
3. **跨分片事务**：尽量把同一次业务写入收敛在同一分片；必须跨库时按一致性要求选用本地消息表 / Outbox 最终一致、TCC 或 Saga 补偿（详见 [分布式事务](/architecture/distributed-transaction/)）。
4. **平滑扩容**：避免停机全量重算，常用**翻倍扩容 + 双写迁移**（存量迁移 + binlog 增量追平 + 数据校验 + 灰度切读切写），并保留回滚开关。

> **本章面试抓手**：主从记住 **binlog → I/O → relay log → Applier** 与 **半同步 ≠ 无延迟**；分库分表记住 **先单机优化/归档/读写分离再拆分**，以及拆完必答的四大难题：**全局 ID、基因法/ES 跨片查询、分布式事务、翻倍双写平滑扩容**。

---

## 7. 线上排障常用命令速查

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
