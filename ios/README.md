# 云岛 App（iOS，可选）

把云岛网页装进一个 iPhone App：顶栏三颗（菜单、AI 名字、容量圈）和底下的输入框换成系统的**液态玻璃**。网页是网页做不出这种玻璃的，所以要 App。

不装也完全能用：手机浏览器打开你的云岛、加到主屏幕就行。App 只是更好看、更顺手。

作者：White-ting · 许可跟整个仓库一样（自用自改，不许转发、不许商用，见仓库根目录 [LICENSE](../LICENSE)）

## 要什么

- 一台 Mac，装 Xcode（26 以上）
- iPhone 系统 **iOS 26 以上**（液态玻璃是 iOS 26 才有的；更早的系统也能装，只是顶栏和输入框还是网页自己的）
- 一个 Apple 账号（免费的就行）
- 你的云岛已经部署好、手机能打开（App 只是个壳，里面开的是你自己的云岛网页）

## 装到手机上

1. 用 Xcode 打开 `ios/CloudIsland.xcodeproj`。
2. 左边点最上面的 **CloudIsland** → 中间选 **Signing & Capabilities**：
   - **Team**：选你的 Apple 账号（没有就点 Add Account 登录）
   - **Bundle Identifier**：把 `com.example.cloudisland` 改成你自己的，比如 `com.你的名字.cloudisland`（不能跟别人重复）
3. iPhone 用线连上 Mac，Xcode 顶上选你的 iPhone，点 ▶︎ 运行。
4. 第一次装：iPhone 上「设置 → 通用 → VPN 与设备管理」里信任你的开发者账号；iPhone 还要打开「设置 → 隐私与安全性 → 开发者模式」。
5. 打开 App，填你的云岛网址（比如 `https://island.example.com/`）。

免费 Apple 账号签的 App **7 天后会打不开**，到时候插线再点一次 ▶︎ 就好。付费开发者账号是一年。

## 设置

都在 iPhone 的 **设置 → 云岛** 里（往下翻，在第三方 App 那一栏）：

- **云岛网址**：换服务器时改这里。
- **输入框样式**：两种，改完划掉 App 重开生效。
  - **两颗圆钮 + 长条**（默认）：左边一颗抱抱（动作）、中间长条（＋、打字、话筒）、右边一颗实心圆（说话 / 发送 / 停止）
  - **一整条**：一整条玻璃，里面是 ＋、动作、打字、「说话」胶囊

## 有什么、没什么

- ✓ 玻璃顶栏、玻璃输入框（挂图带进度、写动作、录音波形、回话时的停止键）
- ✓ 键盘上那条 ^ ∨ ✓ 去掉了；外面的链接交给 Safari 打开
- ✓ 全屏看图点「保存」，直接存进相册
- ✗ **通话**：`CloudIsland/CallEngine.swift` 只是个空架子。网页一进后台就被 iOS 冻住，想锁屏也能接着打电话，声音那头得在 App 里做——接口和步骤写在那个文件开头，想要的话自己接
- ✗ 推送：App 收不到云岛的网页推送。要推送用主屏网页版，或者 Bark

## 文件

- `CloudIsland/WebViewController.swift`：整页网页、问网址、链接往哪开、存相册
- `CloudIsland/GlassHeader.swift`：玻璃顶栏
- `CloudIsland/GlassComposer.swift`：玻璃输入框（两颗圆钮 + 长条）
- `CloudIsland/GlassComposerClassic.swift`：玻璃输入框（一整条）
- `CloudIsland/CallEngine.swift`：通话的空架子
- `CloudIsland/Settings.bundle`：iPhone「设置 → 云岛」里那一页

原生那层怎么跟网页配合：App 往网页里注入一小段脚本，读页面上按钮的位置和状态（打没打字、在不在回话、开没开菜单），原生那边画玻璃；点了玻璃按钮，就替你按网页里那一颗。网页这边给 App 留的几个口子在 `web/index.html` 里搜 `__yd` 就能找到。改网页时别删掉 `#box`、`#send`、`#plusBtn`、`#micBtn`、`.bar > #menu` 这些，App 靠它们认。
