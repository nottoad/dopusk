[English](../SECURITY-HARDENING.md) · [Русский](../ru/SECURITY-HARDENING.md) · 简体中文

# 安全加固

## 混合 TLS 1.3

以下配置指南已于 2026-12-03 核验。`X25519MLKEM768` 将 X25519 与 ML-KEM-768 结合，用于保护被录制的流量免受日后解密攻击。每条 TLS 连接会单独协商所使用的密钥交换组。通信双方仍通过证书验证身份，且混合密钥交换兼容传统的证书签名算法。[RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)

项目锁定的 Bun 1.4.5 运行时在 `fetch` 与 `node:tls` 中默认提供 `X25519MLKEM768`。`dopusk` 发起的出站 HTTPS 请求以及连接 PostgreSQL 和 SMTP 的 TLS 会话，会在对端支持协商时使用该混合密钥交换组。建议将出站密钥交换组的选择交由运行时自动管理，以便后续平滑获取默认值更新。若对端不支持混合组，默认协商可回退至传统密钥交换组。[Bun TLS 文档](https://bun.com/docs/runtime/http/tls)

WireGuard 与 AmneziaWG 的浏览器端配置文件下载 API 在应用层采用混合封装。持有人提交设备公钥与一次性接收方公钥，`worker` 使用 ML-KEM-768 + X25519 将包含 PSK 在内的配置其余部分加密封装给接收方公钥，设备私钥始终保留在客户端。持有人可通过带 `Cache-Control: no-store` 的请求一次性领取密文。`worker` 会清理过期未领取的记录并回收长期未领取的设备。Web 面板在标签页中生成密钥并解封配置；即使浏览器不支持 ML-KEM-768，仍可使用邮件发送方式。[VPN 设计文档](../adr/0009-vpn-module.md#8-post-quantum)

### PostgreSQL

请使用 PostgreSQL 18 或更高版本，并搭配支持该密钥交换组的 TLS 库（如 OpenSSL 3.5 或更高版本）。在服务端已启用 TLS 的前提下，在 `postgresql.conf` 或托管数据库的参数组中添加以下配置并使之生效。PostgreSQL 18 默认值为 `X25519:prime256v1`，示例中的两个传统密钥交换组用于保持对不支持混合组客户端的兼容性。[PostgreSQL `ssl_groups`](https://www.postgresql.org/docs/18/runtime-config-connection.html#GUC-SSL-GROUPS)

```conf
ssl_groups = 'X25519MLKEM768:X25519:prime256v1'
```

请保持证书与主机名校验处于启用状态。若连接池（pooler）端终止 TLS，请分别独立配置并校验“客户端到连接池”和“连接池到数据库”的两段连接。[数据库 TLS 配置](INSTALL.md#1-数据库)

### Ingress、Gateway 与 Keycloak

在终止 HTTPS 连接的监听器上启用 TLS 1.3 并允许 `X25519MLKEM768`。对于使用 OpenSSL 3.5 及以上版本构建的 NGINX TLS 终结器，如果库默认配置已协商该组，建议直接保留默认设置；如需显式指定组列表，可在对应 `server` 块中配置 `ssl_conf_command Groups X25519MLKEM768:X25519:prime256v1;`。在兼容的 Envoy Gateway 上，应在监听器的 `ClientTrafficPolicy` 中将 `spec.tls.ecdhCurves` 设置为 `X25519MLKEM768`、`X25519` 和 `P-256`。应用策略后，请检查实际部署的代理构建版本和监听器状态。[NGINX 指令文档](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_conf_command) · [Envoy TLS 密钥交换组](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/security/ssl.html#post-quantum-cryptography-pqc) · [Envoy Gateway TLS 策略](https://gateway.envoyproxy.io/docs/tasks/security/secure-gateways/#customize-gateway-tls-parameters)

当 Keycloak 的运行时不支持混合 TLS（例如使用原生的 JDK 21 TLS 提供程序）时，可在其前置 HTTPS 监听器上采用相同配置。将浏览器与 `dopusk` 指向支持混合 TLS 的监听器，并确认签发方 URL 仍与 OIDC discovery 文档中的 `issuer` 一致。代理仅保护其自身终止的那一段 TLS 连接；代理到 Keycloak 的后端连接仍需单独保护，且 Keycloak 仍使用配置的 Realm 密钥签发 OIDC 令牌。[OpenJDK 混合 TLS](https://openjdk.org/jeps/527) · [公开面板](INSTALL.md#公开面板)

### SMTP 中继

请使用 587 端口的 STARTTLS 或 465 端口的隐式 TLS，并配置受信任的中继证书。在负责接收投递请求的中继监听器上启用 TLS 1.3 与混合密钥交换组。例如，搭配 OpenSSL 3.5 或更高版本的 Postfix 3.10 可将 `tls_eecdh_auto_curves` 与 `tls_ffdhe_auto_groups` 均留空，以使用 OpenSSL 的密钥交换组配置。请核实 `worker` 实际使用的传输模式与端口。该配置仅保护 `dopusk` 到中继服务器之间的连接；后续每一跳邮件服务器都有各自独立的 TLS 策略，且已投递存储的邮件保留明文消息内容。[邮件配置](INSTALL.md#邮件通知) · [Postfix 3.10 TLS 变更](https://www.postfix.org/announcements/postfix-3.10.0.html) · [OpenSSL 密钥交换组默认值](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/)

### 逐端点校验

从客户端所在网络路径使用 OpenSSL 3.5 或更高版本执行对应的校验命令。请将示例中的主机名与端口替换为实际端点的地址；若使用私有 CA，请添加 `-CAfile /path/to/ca.pem`。

```sh
openssl s_client -connect access.example.com:443 -servername access.example.com \
  -verify_hostname access.example.com -verify_return_error -tls1_3 \
  -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect db.example.com:5432 -starttls postgres \
  -servername db.example.com -verify_hostname db.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect smtp.example.com:587 -starttls smtp \
  -servername smtp.example.com -verify_hostname smtp.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null
```

对于隐式 TLS 的 SMTP，请使用 465 端口并去掉 `-starttls smtp`。检查输出中是否显示 TLS 1.3 握手完成、证书验证成功，且协商的密钥交换组为 `X25519MLKEM768`。限定只提供该组的探测用于验证端点是否具备协商能力；随后请去掉 `-groups` 参数再执行一次，查看 OpenSSL 客户端在默认策略下的协商结果，并在实际客户端或服务端策略不同时按实测环境再次验证。[OpenSSL `s_client`](https://docs.openssl.org/3.5/man1/openssl-s_client/)

## 上游依赖说明

- **外部 HTTPS 端点：** 必须由对端服务器支持该混合密钥交换组。2026-12-03 的实测中，Google OAuth API、Google Admin API 及 GitLab.com 均成功协商该组；GitHub API 与 GHCR 在仅提供混合组时未协商成功。请核实您部署所连接的实际主机名，包括各类代理或自托管 GitLab 实例。
- **OIDC、GitHub App 认证与发布证明：** 混合 TLS 不会改变令牌与制品的签名算法。OIDC 签名取决于身份提供方，GitHub App JWT 使用 RS256，而 GitHub 制品证明（attestation）的算法迁移取决于 GitHub 与 Sigstore 对签名和验签的支持进展。[Keycloak OIDC ML-DSA 进展](https://github.com/keycloak/keycloak/pull/50358) · [GitHub App JWT 说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) · [Sigstore ML-DSA 追踪](https://github.com/sigstore/cosign/issues/5269)
- **SSH 与 VPN 认证：** 请保持签名算法可配置，并通过 `secretExpiresAt` 跟踪并轮换长期 CA 密钥与证书固定（pin）配置。SSH 混合签名需要客户端与目标主机的 OpenSSH 均提供相应支持。VPN 代理的混合 TLS 仅保护传输层，其 P-384 证书双向认证仍属于传统算法；代理认证向 ML-DSA 的迁移取决于 Bun TLS 客户端对 ML-DSA 证书的支持情况。OpenVPN 的后量子支持则取决于通信双方的 TLS 库能力及客户端对新型证书算法的支持。[SSH 设计文档](../adr/0008-ssh-certificate-authority.md) · [VPN 设计文档](../adr/0009-vpn-module.md#8-post-quantum)

[//]: # (dopusk-en-source: d0a5a0a67b171a25cf94067d66a02e35dbe72d163c4e24172d9370fbd26d481f)
