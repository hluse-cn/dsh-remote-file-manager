# 远程文件管理

一个用于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 的插件，把「本地 / Git 仓库 / 远程服务器」三层文件浏览整合到右侧栏，并提供两个标签页：**服务器文件** 和 **Git 仓库**。

## ✨ 功能特性

- **服务器文件**：通过 SSH 浏览、读取、编辑远程服务器上的文件，支持新建目录、删除、编辑保存。
- **远程终端**：服务器列表旁有「终端」按钮，点击即打开基于 SSH PTY 的交互式终端（xterm.js 渲染），与直接 ssh 登录一致：实时输出、光标交互，支持 `vim` / `top` 等全屏程序，窗口大小自适应；关闭终端即断开连接。
- **多服务器**：可配置多台服务器，在侧栏顶部下拉框一键切换；每台服务器各自独立的根目录与缓存。
- **Git 仓库（只读）**：添加 Git 账户（GitHub / Gitee / CNB / Gitea 自建 / GitLab），自动列出仓库并勾选，支持切换分支、拉取最新、在线浏览目录和文件内容。
- **npm 包（只读）**：独立的「npm 包」标签页，按关键词搜索 registry 上的包，选择后下载对应版本并只读浏览其内容；支持切换版本（latest / 历史版本）、配置 registry 与 token（私有包）、独立缓存目录。
- **独立本地缓存**：服务器文件缓存与 Git 缓存各自独立、可自定义目录；换目录时旧缓存自动转移，写操作后缓存自动失效，可一键刷新或清理。
- **安全**：token 与密码均标记为 secret，不在界面回显、不写入仓库地址；clone 时通过 git 的 `http.extraHeader` 传递。

## 📦 安装

在 DSH 的 **插件 → 添加插件** 中输入包名安装：

```
dsh-remote-file-manager
```

也可通过 GitHub 仓库地址安装：

```
https://github.com/hluse-cn/dsh-remote-file-manager
```

安装后打开右侧栏的「远程文件」标签页即可使用。

## ⚙️ 配置

进入 **设置 → 远程文件管理**，顶部有两个子标签：

### 服务器文件

1. 选择认证方式：**别名（~/.ssh/config）** / **私钥** / **账号密码**。
2. 填写连接参数与远程根目录（默认 `/home/wwwroot`），点「测试连接」验证。
3. 需要多台服务器时，填好表单后点「添加为服务器」，之后在侧栏下拉框切换。
4. 底部可设置独立的「服务器文件缓存目录」，支持浏览选择、保存与清理。

别名方式示例（`~/.ssh/config`）：

```
Host myserver
    HostName 你的服务器IP
    User root
    IdentityFile ~/.ssh/你的私钥
```

把公钥追加到服务器 `~/.ssh/authorized_keys` 后即可免密连接。

### Git 仓库

1. 添加账户：选类型（GitHub / Gitee / CNB / Gitea / GitLab）并填 token；Gitea/GitLab/CNB 需填服务器地址。
2. 点「列出仓库」自动拉取账号下的仓库，勾选要浏览的加入列表。
3. 侧栏「Git 仓库」标签页选择仓库即可浏览；支持分支切换和「拉取最新」。
4. 底部可设置独立的 Git 缓存目录（换目录自动转移旧缓存）。

> 若不填 token，则使用本机已配置的 git 凭据。

## 🔒 隐私与安全

- 所有 token / 密码通过 Host 合并写入 secret 配置，不会互相覆盖，也不会回显到界面。
- clone 时 token 通过 `http.extraHeader` 传递，不写入仓库 URL。

## License

MIT
