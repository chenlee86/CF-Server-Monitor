# 在 CT8 上运行 CF-Server-Monitor

基于 [huilang-me/CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor) 的单进程适配。保留原 Cloudflare 部署入口。Node.js 22.23 的内置 SQLite、ws 和进程内广播分别承担 D1 和 Durable Object 的工作。进程重启后探针需要重连，不能同时启动多个实例共享同一数据库。

## 从已有 D1 迁移

1. Windows 本机运行 npm ci 和 npm run build:frontend。服务器上建立权限为 0700 的 ~/cf-server-monitor，复制 package.json、src、dist、ct8 和 node_modules/ws 到该目录，保留目录结构。只将反向代理指向 Node，不要将项目目录设为公开静态目录。
2. 快照脚本需要 Python 3.11+、cryptography 41+ 和本机 requests。先确认 Wrangler 的当前账户、Worker cf-server-monitor、D1 server-monitor-db 和可读的 API_SECRET 绑定。导出会短暂锁定 D1，快照包含上报凭据和私有配置。
3. 在目标工作目录运行 python3 ct8/receive.py live。通过可信 SSH 连接读取本次生成的 live.pub，在本机执行 python ct8/snapshot.py PUBLIC_VALUE live.enc，将 PUBLIC_VALUE 替换为该公钥。用 SFTP 上传密文后，在目标目录执行 touch live.ready。接收端最多等 15 分钟，只创建新的 live.sqlite。测试时统一将 live 换成 stage。不要将这些文件提交到 Git。
4. 在 Devil 分配 TCP 端口，设置网站反代到 127.0.0.1 的该端口，配置有效 HTTPS。导出环境变量 MONITOR_HOST（站点主机名，不带协议）和 MONITOR_PORT（默认 55351）。在目标目录执行 sh ct8/start.sh。守护进程将子进程日志写入 live.log。若用 crontab 做保活，也需传入这两个环境变量。
5. 验证首页、管理区、WebSocket 和历史查询，再切换域名。过渡期可用 delta 开头的新任务名重复第 3 步，在 snapshot.py 命令末尾追加起始毫秒时间戳，按主键补录至多 1000 条缺失历史数据。不会同步设置变更。
6. 确认探针都在新库写入后，停用旧 Worker 的两条 Cron，再在目标目录执行 touch cron.enabled，启用每分钟和每小时的 UTC 任务。回退前先暂停新任务并核对增量数据。保留原 Worker 和 D1 直到验证完成。

## Horizon 外观

苹果风格样式参考 [Apple Liquid Glass](https://github.com/naplesblue/apple-design-skill)。将 ct8/orchard.css 复制为 dist/orchard-v1.css，在外观设置的自定义 head 中追加以下内容。重新构建 dist 后需重新复制。移除此行可恢复原样式，配置缓存约两分钟。

```html
<link rel="stylesheet" href="/orchard-v1.css">
```

规则限定于 Horizon 公开页面，保留原主题的搜索、分组、实时数据和明暗切换。需要支持 CSS 嵌套及 :has() 的现代浏览器。
