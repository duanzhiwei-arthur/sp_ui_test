# 画板 4.0 实验回归

EXP-TC-01 的 automation_scope 为 `normal-experiment`。前置条件为独立桌面访客、有效的 Statsig 分组、空购物车和已授权的生成账本。依据为前端 b306ff4 的画板 4.0 升级 PRD、商品页分流脚本与 CreatePanel、MediaColumn、PurchasePanel。

核对画板 4.0 入口，上传测试图片并填写描述，提交一次 Create Preview，检查 2D 图、3D 模型、旋转缩放、History 和本轮资产加购，最后打开 Checkout 验证商品和支付入口。禁止支付或删除作品。验证分组失败时停止，不覆盖 Statsig 返回值。
