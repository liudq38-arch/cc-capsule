# cc-capsule

在输入框旁边放一个小胶囊，显示这个会话和账号的用量。会话长时间空闲时，它会在提示缓存过期前自动压缩上下文。

## 显示什么

```
⛁ 45% · 5h 1% · 7d 38%
```

- **⛁ 上下文**：当前上下文占模型窗口的比例。
- **5h / 7d**：5 小时和每周额度的已用比例。接近上限时变成警告色，再往上变成错误色。
- **◷ 缓存倒计时**：上下文到 200k 以后才出现，显示提示缓存还剩多久过期。
- 桌面端点一下胶囊会展开详情卡片：缓存命中率、额度重置时间、首字延迟和输出速度、上下文各部分的占比。终端里显示为一行文字。

## 空闲自动压缩

会话同时满足下面几个条件时，cc-capsule 会定一个时间，在缓存过期前 10 分钟自动执行 `/compact`：

- 会话处于空闲状态，没有正在进行的回复；
- 上下文至少 200k；
- 缓存剩余时间超过 10 分钟。

这样，回来继续聊的时候，不用为过期的长上下文重新付一次缓存写入的费用。只要你又开始说话，定时就会取消，等这一轮结束后再重新设定。

在 macOS 上，定时期间会用 `caffeinate -i` 阻止电脑空闲睡眠，压缩完就放开。合上盖子仍然会睡眠。其他系统不做防睡眠，到点时电脑如果醒着，照样会压缩。

### `/idlecompact` 命令

| 命令 | 作用 |
| --- | --- |
| `/idlecompact` | 看本会话的自动压缩状态 |
| `/idlecompact off` / `on` | 关闭或打开本会话的自动压缩 |
| `/idlecompact log` | 看最近的设定、取消、触发记录，以及没压缩的原因（跨会话保留） |
| `/idlecompact test` | 5 秒后用同样的方式压缩一次本会话，用来自检 |

## 说明

- 已经打开的会话不会加载新安装的版本，需要新开会话，或者重启 App。
- 桌面端的会话不能直接调用压缩接口，所以 cc-capsule 会改用 `/compact` 命令完成压缩。

## 安装

这是私有仓库：安装的人要能在 GitHub 上看到它（由仓库主人邀请），而且自己电脑上的 git 已经能访问 github.com（配好 SSH key，或者先运行 `gh auth login` 再运行 `gh auth setup-git`）。安装过程不会弹出登录。

在终端里的 Claude Code 输入框中输入：

```
/plugin install cc-capsule --marketplace liudq38-arch/cc-capsule
```

出现 `Add marketplace?` 时回答 `y`，范围选第一个 user，回车即可，装完马上生效。

也可以在终端里直接运行：

```bash
claude plugin install cc-capsule --marketplace liudq38-arch/cc-capsule
```

桌面 App 里不能用 `/plugin`：点输入框旁边的 **+**，选 **Plugins**，用 **Add marketplace** 添加 `liudq38-arch/cc-capsule`，再点 **Add plugin**。
