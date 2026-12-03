# 内置依赖副本

## node-gyp 12.4.0

来源：npm `node-gyp@12.4.0`，integrity
`sha512-OMcPNvqTCFUnNaBlmdgq+lfNqY7gTiSmNRDjY3uAXRyudeKZEZxu3CLtjMQrx4zZxCX2b/mpNqTtwuCJgXhHkw==`。
保留 `bin/`、`lib/`、`gyp/`、`addon.gypi`、`LICENSE`、`README.md`，删除测试、开发依赖和
发布配置。

改动仅两处：

- `lib/install.js`：下载 node headers 时改用 tar 8 的 `input` API，并在消费流时计算
  SHA-256 校验和；上游 node-gyp 仍只声明 `tar@^7`（nodejs/node-gyp#3396 未合并），
  而 tar 8 是唯一修复 GHSA-25mm-r35j-6hgm 等公告的版本线。
- `package.json`：`tar` 固定为 `8.1.0`，并移除 `devDependencies` 与 `scripts`。

根 `package.json` 用 `"node-gyp": "file:vendor/node-gyp"` 声明该副本，并通过
`overrides` 的 `"node-gyp": "$node-gyp"` 让 `@electron/rebuild` 等传递依赖也使用它。
必须使用内置副本而不是 patch-package：依赖的 install 脚本先于根 postinstall 执行，
Linux 上 node-pty 会在安装阶段直接调用 node-gyp 下载 headers。

node-gyp 上游发布 tar 8 支持后，删除本目录、根 `devDependencies.node-gyp` 与对应
`overrides` 条目，并重新验证。
