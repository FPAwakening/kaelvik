# 小组部署

给开发小组（约 3–30 人）的一机部署：登录、签名策略、模型网关、审批、
审计、管理后台和无人值守 Runner 都在一个容器里，数据放在 `/data` 卷
（内嵌数据库加签名密钥），备份就是备份这个卷。

## 要求

- 一台组里人都能访问、常开的机器：开发机、NAS、内网虚拟机或低配云主机。
- Docker（带 Compose 插件）。不用 Docker 的方式见文末。
- 机器关机时成员用不了团队模型，无人值守任务也不会跑。

## 开始

```bash
cd deploy/team
./init.sh                    # 生成 .env，写入随机管理员令牌
# 编辑 .env：模型网关、GitHub OAuth、管理员名单、对外地址
docker compose up -d --build
```

起好后：

1. 浏览器打开 `http://<机器地址>:7420/admin/`，用管理员 GitHub 账号登录。
2. 在「成员」里把人加进来（或预填 `KAELVIK_GITHUB_MEMBERS`）。
3. 在「项目」里登记代码仓库；需要审批路由的在「审批」里看。
4. 成员的桌面端：设置 → 接入组织，填 `KAELVIK_SERVER_PUBLIC_URL`
   同一个地址和页面「概览」里显示的公钥指纹，然后登录。

## .env 里要填的

| 项                           | 说明                                                          |
| ---------------------------- | ------------------------------------------------------------- |
| `KAELVIK_SERVER_ADMIN_TOKEN` | init.sh 已生成；应急管理员口令，别泄露                        |
| `KAELVIK_SERVER_PUBLIC_URL`  | 成员和 Runner 回调用的对外地址，如 `http://192.168.1.10:7420` |
| `KAELVIK_GITHUB_CLIENT_ID`   | 开了设备流的 GitHub OAuth App                                 |
| `KAELVIK_GITHUB_ADMINS`      | 管理员 GitHub 登录名，逗号分隔                                |
| `KAELVIK_MODEL_*`            | 团队共用模型（OpenAI 兼容端点），成员桌面端不需要自己的密钥   |

其余变量（GitLab/Gitea 提交审核、飞书/钉钉/企业微信卡片、OIDC、
审计保留期等）见仓库根的 `.env.example`，按需加进 `.env` 即可。

## 无人值守任务（Runner）

容器内已带安全核心与 CLI：任务在容器里克隆仓库、跑构建测试，用
`KAELVIK_SERVER_PUBLIC_URL` 回调控制面。容器要能访问代码托管；任务
要跑的工具链（如别的语言环境）需要另外装进镜像或改用宿主机方式部署。

命令在容器里没有席位带/进程容器级的宿主沙箱——隔离边界是容器本身，
审计与策略照常生效。要更强隔离就把 Runner 部分放到有对应能力的
宿主机部署里跑。

## 不用 Docker

机器上有 Node ≥ 22.19、Rust ≥ 1.90 和 git 就行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @kaelvik/server... --filter @kaelvik/admin --filter @kaelvik/cli build
cargo build --release -p kaelvik-core
./deploy/team/init.sh && cp deploy/team/.env .env   # 仓库根的 .env
KAELVIK_SERVER_HOST=0.0.0.0 \
  KAELVIK_CORE=target/release/kaelvik-core \
  node apps/server/dist/main.js
```

数据落在 `.kaelvik-server/`（`KAELVIK_SERVER_DATA` 可改）。后台运行交给
systemd 或 pm2。

## 公开到公网

需要 HTTPS：前面放任意反向代理（nginx、Caddy）终结证书，
`KAELVIK_SERVER_PUBLIC_URL` 改成 https 地址。设备流登录、IM 卡片回调
都要求成员和外部服务能解析到这个地址。

## 备份与升级

- 备份：停容器后打包 `/data` 卷（或运行时 `docker run --rm -v
  kaelvik-data:/data -v $PWD:/backup alpine tar czf /backup/data.tgz
  /data`）。签名密钥在里面，丢了要全员重新配对。
- 升级：拉新代码后 `docker compose up -d --build`；数据卷不动。
- 审计/回放的保留期由 `KAELVIK_AUDIT_RETENTION_DAYS` 控制，默认永久。
