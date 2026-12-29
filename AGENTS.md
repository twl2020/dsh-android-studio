# 工作约定

## 重启服务必须先说

重启 dsh web（计划任务 `RestartDshWeb-Once`）会打断用户正在用的页面，**动手前必须先告诉用户，等他同意**，不要自己排队重启。

## 常用命令

- `npm test`：node --test，全量回归（当前 150 例）。
- `npm run build`：生成 `client.js`，改 `ui/` 后必须重新构建才生效。
- `ui/` 源码必须存成 **LF**（`.gitattributes` 已钉 `ui/** text eol=lf`）：esbuild 会把源码里的换行原样带进 `client.js`，工作区一旦混入 CRLF，CI 的「构建后无差异」检查就会红。

## 临时脚本

`cap.mjs`（直连 adb 抓流）、`probe*.mjs`（headless Edge 回放解码）、`nal.cjs`（NAL 统计）都是排查投屏时的一次性脚本，问题解决后删掉，不提交。

## 投屏链路要点

- `lib/adb.js` 起的 `screenrecord` 只吐 Annex B，`ui/avc.js` 负责切访问单元并用 WebCodecs 解码；`exit=null` 表示我们主动收摊，不是手机断开。
- 日志在 `%USERPROFILE%\.dsh\dsh-web.out.log`（重启脚本已重定向）；客户端放弃投屏的原因会以 `[dsa] client reported: …` 记录。
