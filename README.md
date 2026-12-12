# DSH Remote File Manager

A [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) plugin that brings local, Git, and remote-server file browsing into one sidebar panel.

> Plug-and-play: install the bundle into your DSH profile, configure a connection in Settings, and browse files from the right sidebar.

## Features

- **Server files**: browse, read, and edit files on a remote server over SSH (alias / private key / password).
- **Multiple servers**: configure several servers and switch between them from a dropdown.
- **Git repositories (read-only)**: add accounts (GitHub / Gitee / CNB / Gitea / GitLab), auto-list repositories, pick ones to browse, switch branches, and pull the latest into a local cache.
- **Local caches**: independent, configurable cache directories for server listings and Git repositories. Changing a directory automatically migrates the old cache; stale entries are invalidated after write operations.
- **Secrets stay secret**: tokens and passwords are stored via secret config roles and never echoed back to the UI.

## Installation

Install this directory as a local bundle in your DSH profile (e.g. add it to your profile bundles and link it under `node_modules/@local/dsh-remote-file-manager`), then restart DSH.

## Configuration

Open **Settings → Remote File Manager**:

1. **Server files tab**: choose an auth mode and fill in the connection details; optionally add servers to the server list and click "Add as server". Click "Test connection" to verify.
2. **Git tab**: add a Git account with a token, list and pick repositories, set an optional `git.exe` path, and configure the Git cache directory.

Both cache directories can be changed and cleared in their respective tabs; changing a directory migrates the existing cache automatically.

## License

MIT
