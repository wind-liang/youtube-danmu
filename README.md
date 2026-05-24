# YouTube Danmu Replay

Chrome / Edge Manifest V3 浏览器插件，把 YouTube 直播回放里的实时聊天按视频时间线渲染成类似哔哩哔哩的滚动弹幕。

## 本地安装

1. 打开 `chrome://extensions`。
2. 开启 **Developer mode / 开发者模式**。
3. 点击 **Load unpacked / 加载已解压的扩展程序**。
4. 选择这个项目目录。
5. 打开一个带有实时聊天回放的 YouTube 视频。

插件会在播放器里注入一个小的 `弹` 开关。鼠标移到播放器上可以看到开关和设置按钮，也可以点浏览器工具栏里的插件 popup 调整字号、透明度、飞行时长、密度等参数。

## 工作方式

- 读取 YouTube 页面里的 InnerTube API key、context 和 live chat replay continuation。
- 调用 `/youtubei/v1/live_chat/get_live_chat_replay` 获取聊天回放批次。
- 按 `videoOffsetTimeMsec` 缓存消息。
- 当 `video.currentTime` 到达对应时间时，把消息作为横向滚动弹幕发射到视频上。

这依赖 YouTube 内部页面数据结构；如果 YouTube 之后改了 live chat replay 的接口或页面字段，可能需要更新 `src/content.js`。
