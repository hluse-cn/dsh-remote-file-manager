# Remote File Manager

A [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) plugin that brings local, Git, and remote-server file browsing into one sidebar panel, with two tabs: **Server files** and **Git repositories**.

## Features

- **Server files**: browse, read, and edit files on a remote server over SSH, including mkdir, delete, and save.
- **Remote terminal**: a "Terminal" button next to the server list opens an interactive SSH PTY terminal rendered with xterm.js — the same experience as logging in over ssh: live output, cursor interaction, full-screen programs such as `vim` / `top`, and responsive sizing; closing the terminal disconnects the session.
- **Multiple servers**: configure several servers and switch between them from a dropdown; each has its own root and cache.
- **Git repositories (read-only)**: add accounts (GitHub / Gitee / CNB / Gitea / GitLab), auto-list and pick repositories, switch branches, pull the latest, and browse files online.
- **npm packages (read-only)**: a dedicated "npm packages" tab to search the registry, pick a package, download a version, and browse its files read-only; supports version switching, configurable registry/token (private packages), and an independent cache.
- **Independent caches**: separate, configurable cache directories for server listings and Git repositories; changing a directory migrates the old cache, writes invalidate entries, and one-click refresh/clear is available.
- **Security**: tokens and passwords are marked secret, never echoed to the UI or written into repository URLs; tokens are passed via git `http.extraHeader`.

## Install

In DSH, go to **Plugins → Add plugin** and enter:

```
dsh-remote-file-manager
```

Or install from the GitHub repository:

```
https://github.com/hluse-cn/dsh-remote-file-manager
```

## Configuration

Open **Settings → Remote File Manager**. Two sub-tabs:

### Server files
1. Choose an auth mode: **alias (~/.ssh/config)** / **private key** / **password**.
2. Fill in connection details and the remote root (default `/home/wwwroot`), then click **Test connection**.
3. For multiple servers, click **Add as server**; switch from the sidebar dropdown.
4. Configure and clear the independent server cache directory at the bottom.

### Git repositories
1. Add an account (GitHub / Gitee / CNB / Gitea / GitLab) with a token; self-hosted ones need a server URL.
2. Click **List repositories**, pick the ones to browse.
3. Select a repo in the sidebar Git tab; switch branches or **Pull latest**.
4. Configure the independent Git cache directory at the bottom (changing it migrates the old cache).

> Without a token, the machine's existing git credentials are used.

## Privacy & Security

- Tokens and passwords are written to secret config via the Host; they never overlap or echo into the UI.
- Tokens are passed via `http.extraHeader`, never written into the clone URL.

## License

MIT
