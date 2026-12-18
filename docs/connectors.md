# 业务系统连接器：用户身份透传（ADR 0082）

组织把远程 MCP 服务声明进签名策略、打开 `identity: "user"` 后，每个签入
成员的桌面端在调用该连接器时携带一张由组织控制面签发的短期凭证：
`Authorization: Bearer <JWS>`。连接器用它回答"哪个成员在调用我"，
据此按人审计、按人授权。

## 策略声明

```jsonc
{
  "mcpServers": [
    { "name": "erp", "command": "https://erp.internal.example/mcp", "identity": "user" }
  ]
}
```

- `identity` 唯一合法值是 `"user"`；只对远程（URL）连接器生效，stdio
  连接器不支持（凭证无法刷新）。
- `command` 必须是 `https://`，或指向本机的 `http://localhost` 等——
  凭证绝不以明文跨网络。

## 凭证

标准 JWS compact，`alg: EdDSA`，15 分钟有效，payload：

| 声明        | 含义                                            |
| ----------- | ----------------------------------------------- |
| `iss`       | 组织 id                                         |
| `sub`       | 成员在控制面的用户 id（稳定标识，用作审计主键） |
| `login`     | 成员登录名（展示用）                            |
| `name`      | 成员显示名                                      |
| `aud`       | 策略里声明的连接器 URL——只对这个地址有效        |
| `scope`     | 固定 `"mcp-user"`                               |
| `iat`/`exp` | 签发与过期时间（秒）                            |

## 验证步骤

1. 从控制面取公钥：`GET /v1/policy/key`（无鉴权），返回
   `{ publicKey: "<64位hex>", fingerprint }`。hex 转成 JWK：

   ```js
   const jwk = {
     kty: "OKP", crv: "Ed25519",
     x: Buffer.from(publicKeyHex, "hex").toString("base64url"),
   };
   ```

   公钥按组织固定（与控制面数据目录的 `policy-signing.pem` 对应），可
   在连接器配置里固化，也可定期拉取。
2. 用标准 JWT 库验签：`alg` 必须为 `EdDSA`。
3. 校验 `aud` 等于本连接器在策略里的 `command` 地址、`exp` 未过期、
   `scope` 为 `mcp-user`。
4. 通过后以 `sub` + `login` 作为调用者身份进入连接器自身的审计与
   授权逻辑。

Node.js 参考实现：

```js
import { createPublicKey, verify } from "node:crypto";

function verifyConnectorToken(token, publicKeyHex, expectedAud) {
  const [head, payload, signature] = token.split(".");
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKeyHex, "hex").toString("base64url") },
    format: "jwk",
  });
  if (!verify(null, Buffer.from(`${head}.${payload}`), key, Buffer.from(signature, "base64url")))
    return undefined;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  if (
    claims.aud !== expectedAud ||
    claims.scope !== "mcp-user" ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now()
  ) {
    return undefined;
  }
  return { userId: claims.sub, login: claims.login, name: claims.name };
}
```

## 边界

- 凭证只证明"某组织的控制面担保此调用来自成员 X"；它**不携带**能力
  或授权——连接器自己的权限模型决定该成员能做什么。
- 桌面端对未声明 `identity` 的远程服务器不发任何凭证；成员自己的
  （非组织下发的）MCP 服务器不受影响。
- CLI 与无人值守 Runner 目前不接组织 MCP；它们的连接器身份语义如
  有需要另议。
