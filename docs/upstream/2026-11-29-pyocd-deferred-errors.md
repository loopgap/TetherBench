# pyOCD 0.46.1 deferred 回调错误证据

观察日期：2026-11-29。状态：已验证本机安装包行为；未确认其他版本是否相同，也未向上游提交问题。

来源为本机已安装的 `pyocd==0.46.1`，文件相对路径为 `pyocd/probe/pydapaccess/dap_access_cmsis_dap.py`，SHA-256 为 `e820b41633782f3bc7abe4b030cc2c50159feb2c0e6605f64168249805325200`。本轮只读取该文件，未修改安装包。

在第 153 行 `_Transfer.get_result()` 中，第 156 行先执行 `while self._result is None`。命令队列为空时，第 160 行先断言当前命令非空；保存的 `_error` 到第 163 行才被检查。第 1280 行 `_abort_all_transfers()` 已在第 1287 行保存异常，并在第 1289 行调用 `_init_deferred_buffers()` 清空队列。因此，先显式 flush 失败、再取旧 deferred 回调时，会先命中断言。

复现使用仓库[真实 pyOCD 测试](../../firmware/probe-c5/tools/test_pyocd_installed.py)中的本机 responder，目标是模型寄存器，不访问 GPIO 或实体 MCU。关键步骤为：

```python
probe._link.set_deferred_transfer(True)
callback = probe.read_dp(4, now=False)
server.next_response = b"\x06\x00\x00\x04"  # 模型返回 FAULT
probe.flush()  # TransferFaultError
# 捕获上述异常后，若继续调用 callback()，实际得到 AssertionError。
```

该请求编码为 `06 00 01 00 06`，模型 FAULT 响应为 `06 00 00 04`。最小复现只有一个连接、一个请求，没有重连或重放。该子项不能标为正常异常映射通过。

已纳入正式回归的恢复方式是：在这个 FAULT 场景中，显式 flush 失败后丢弃旧回调，再执行新的独立 `read_dp(0)`。新请求在同一连接上成功，原请求和新请求各出现一次。断线和接收超时会关闭连接，不能由 FAULT 后的成功推导为可在任意错误后复用连接。

完整验收范围见[多后端验收记录](../development/debug-backend-validation-2026-11-29.md)。
