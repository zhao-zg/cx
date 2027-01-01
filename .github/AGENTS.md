# .github/ — CI/CD 与发布

## OVERVIEW

普通分支推送不发布。开发版仅通过 `dev-build.bat` 或手动运行 `dev-build.yml` 发布（`web` 热更、`apk` 安装包、`both` 两者）。正式版仅通过 `release.bat` 推送版本标签，签名 APK 发布成功后再部署同一提交的站点与热更。
5 个 GitHub Actions workflow + 发布流程文档 + Copilot 指令。

## WORKFLOWS
| 文件 | 触发 | 职责 |
|------|------|------|
| `android-release-offline.yml` | push tag `v*` | 主发布：生成网站 → 加密 app-update.js → 构建签名 APK → GitHub Release |
| `deploy.yml` | 正式 Release 成功后调用 | 部署静态网站到 Cloudflare Pages |
| `auto-download.yml` | 定时/手动 | 自动下载 resource 文件 |
| `test-cloudflare.yml` | PR | 测试 Cloudflare Pages 构建 |

## RELEASE FLOW
```
.\release.bat（按提示选择 1 热更 / 2 包更 / 3 不改版本号，1/2 自动调用 scripts/bump_version.py 递增版本；自动判定热更/包更，两者都 push 分支并创建 tag；热更 tag 同时由 CI 构建同名 APK）
→ android-release-offline.yml:
    python main.py → encrypt_app_update.py → cap sync → gradlew assembleRelease → sign → Release
```

## KEY FILES
- `copilot-instructions.md` — 弹框开发规范 + 前端 JS 职责表，**改前端必读**
- `RELEASE_PROCESS.md` — 发布步骤详解
- `instructions/` — 额外 Copilot 上下文指令
- `skills/` — 自定义 AI 技能

## ANTI-PATTERNS
- **禁止本地运行 `encrypt_app_update.py`**：只在 `android-release-offline.yml` 中执行
- **禁止手动创建 tag**（绕过 `release.bat`）：会跳过版本校验/提交与 changelog 检查
- **禁止修改 workflow 中的签名密钥变量名**：与 repo Secrets 强绑定

> AI生成
