# Cloudflare Worker 部署说明

目录包含三套 Worker：

| 文件 | 说明 |
| --- | --- |
| `Vless_workers.js` | VLESS over WebSocket |
| `Trojan_workers.js` | Trojan over WebSocket |
| `Vless_xhttp_workers.js` | 纯 VLESS over XHTTP（stream-one），不含 WS |
| `obfuscator.json` | 推荐的混淆配置（Workers 兼容，不生成 eval） |
| `_Vless_xhttp_worker.js` | 按本地配置生成的混淆产物（部署前请用自己的配置重新生成） |

---

## 一、VLESS / Trojan（WS 版）

1. 修改 `Trojan_workers.js`：`let Pswd = 'trojan';` 改成自己的密码。
2. 修改 `Vless_workers.js`：`let userID = '...';` 改成自己的 UUID。
3. Trojan 需要自己的域名；VLESS 没域名可以用 `*.workers.dev` 的 http 端口，https 端口需自定义域名。
4. HTTPS 端口可选：`443、8443、2053、2083、2087、2096`。
5. `proxyIPs` 可自行修改，例如 `www.test.com:4065`；它用于中转 Cloudflare 前置站点。
6. 访问 `xxx/userID` 或 `xxx/Pswd` 可查看节点配置。

部署方式参考：https://peanut996.com/vless-on-cloudflare-workers/

---

## 二、VLESS over XHTTP（纯 XHTTP）

### 1. 服务端配置

编辑 `Vless_xhttp_workers.js` 顶部：

```js
let userID = '你的UUID';
const transportPath = '/你的随机路径';
const proxyIPs = ['proxyip.cmliussss.net'];
const strictXHTTPPadding = false;
```

说明：

- `userID`：VLESS 用户 UUID。
- `transportPath`：XHTTP 路径，客户端需完全一致。
- `proxyIPs`：Cloudflare 前置站点的中转地址列表；未设置环境变量 `proxyip` 时随机取一个。
- `strictPadding`：设为 `true` 时校验客户端请求 `Referer` 中的 `x_padding` 长度。

Node 变量（可选）：

```text
proxyip = proxyip.cmliussss.net:443
```

未设置时使用脚本里的 `proxyIPs` 默认值。

### 2. 路由行为

| 路径 | 行为 |
| --- | --- |
| `POST /<transportPath>/` | XHTTP `stream-one` 入口，VLESS over XHTTP |
| `GET /<userID>` | 分享页：VLESS 链接（带 `sni`）、Xray JSON、Mihomo YAML |
| `GET /cf` | 返回 Cloudflare 请求元数据 JSON |
| 其他路径 | 反代到 `maimai.sega.jp` 作为伪装页，不返回 404 |

出站分流逻辑：

- 目标 IP 属于 Cloudflare IP 段 → 通过 `proxyip` 中转（用于 x.com 等 CF 前置站点）。
- 目标 IP 非 Cloudflare → 直接从 Worker 出口连接。
- 直连失败时回退到 `proxyip`。
- 仅支持 TCP；UDP/MUX 不支持；端口 25 被 Workers 禁止。

### 3. 干扰与混淆

- 响应带随机长度的 `X-Padding`、随机干扰头、`X-Request-Id`。
- `stream-one` 响应使用 `text/event-stream`、`Cache-Control: no-store`、`X-Accel-Buffering: no`。
- 部署前建议重新混淆：

```bash
npm i -D javascript-obfuscator
npx javascript-obfuscator cf/Vless_xhttp_workers.js \
  --config cf/obfuscator.json \
  --output cf/_Vless_xhttp_worker.js
node --check cf/_Vless_xhttp_worker.js
```

注意：`javascript-obfuscator` 只是代码混淆，不是加密；链路加密由 Cloudflare HTTPS 完成。不要使用会生成 `eval` / `new Function` 的选项，Workers 运行时禁止动态代码。

### 4. 部署

```bash
npx wrangler deploy cf/_Vless_xhttp_worker.js \
  --name cf-xhttp-pure \
  --compatibility-date 2026-12-16 \
  --domain 你的自定义域名 \
  --var proxyip:proxyip.cmliussss.net:443
```

自定义域名要求该域名在同一个 Cloudflare 账号下；Wrangler 会自动创建/管理对应 DNS 记录，若之前手动建过记录需先删除。

也可以在 Workers 控制台直接粘贴 `cf/_Vless_xhttp_worker.js` 的内容部署，并在「变量和机密」里设置 `proxyip`。

### 5. 客户端配置

分享页 `https://<域名>/<userID>` 会生成带 `sni` 的分享链接、Xray JSON 和 Mihomo YAML。

分享链接示例：

```text
vless://<UUID>@<域名>:443?encryption=none&security=tls&sni=<域名>&type=xhttp&host=<域名>&path=<路径>&alpn=h3&mode=stream-one#<域名>-xhttp
```

Mihomo YAML 示例：

```yaml
proxies:
  - name: "xhttp"
    type: vless
    server: 你的域名
    port: 443
    uuid: 你的UUID
    encryption: ""
    udp: false
    tls: true
    servername: 你的域名
    alpn:
      - h3
    network: xhttp
    xhttp-opts:
      host: 你的域名
      path: /你的随机路径
      mode: stream-one
```

注意：

- 分享链接必须带 `sni`，否则客户端需要手动填写。
- H3 需要客户端 UDP 443 可达；不稳定时把 `alpn` 改为 `h2`。
- XHTTP `stream-one` 需要较新的 Xray 或 Mihomo 内核。
- 如果目标是非 Cloudflare 的 HTTPS 站点（如 Google），由 Worker 直接出站；如果目标是 Cloudflare 前置站点（如 x.com），走 `proxyip`。
- 公共 `proxyip` 可能波动，长期使用建议换成自己的稳定中继。

### 6. 限制

- Workers 出站 socket 禁止连接 Cloudflare IP 段、localhost、私有地址和 25 端口。
- Workers 对 80/443 HTTP(S) 服务限制较严格，CF 前置站点需要依赖 `proxyip` 中转。
- Worker 无 UDP 出站，不能转发 UDP/mux.cool。
- 长时间无下行数据的连接可能被 Cloudflare 中断，SSH 等长连接需配置应用层 keepalive。

---

## 三、IP 优选

可以使用 https://github.com/XIU2/CloudflareSpeedTest 做 IP 优选。
