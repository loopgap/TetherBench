# Architecture Decision Records

- [0001：Gateway 运行时选型](0001-gateway-runtime.md)：等价实验已完成，倾向 Rust；最终锁定待调试后端接入路径验证。
- [0002：探针管理协议与数据面](0002-device-protocol.md)：本机原型 API 与固件协议分离。
- [0003：多实现等价性的契约与差分验证](0003-conformance-and-differential-testing.md)：契约文档 + 黑盒一致性 + 差分等价三层，支撑 ADR 0001 的等价实验。
